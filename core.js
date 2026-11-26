// Purchase Lookup core: turn receipt JSON into purchase lines, and search them.
// Pure functions, no browser APIs, so the same file runs in the app and in Node tests.
// Port of app/importer.py and app/search.py (the PC version); keep the rules in sync.

/* ---------------- import ---------------- */

// Instant-savings lines start with "/" and come right after the item they apply to. The text after the
// slash is usually the target item number ("/1234567", "/ 1234567") but is sometimes a short description
// ("/LACROIX"). A short prefix is tolerated ("CPN/ E/RETUN" = coupon clawed back on a return); longer ones
// like "APRCTS/APRMS" are real items. Negative under a purchase, positive under a returned item.
const DISCOUNT_RE = /^\s*(?:[A-Z]{0,4})?\/\s*(\S.*)?$/;
const SKIP_RECEIPT_WORDS = ['gas', 'car wash', 'carwash', 'fuel'];

export const round2 = (n) => Math.round((n + Math.sign(n) * 1e-9) * 100) / 100;

function num(v, def = 0) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/** Accept the bookmarklet export, a backup file, a raw GraphQL response, or a plain list. */
export function receiptsFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.receipts)) return payload.receipts;
    const rwc = (payload.data || {}).receiptsWithCounts || {};
    if (Array.isArray(rwc.receipts)) return rwc.receipts;
  }
  throw new Error("Couldn't find receipts in this. Is it the export from the bookmark?");
}

export function receiptDate(r) {
  const raw = String(r.transactionDate || r.transactionDateTime || '');
  let m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  throw new Error('Unrecognized receipt date: ' + JSON.stringify(raw));
}

export function isSkipped(r) {
  const kind = `${r.receiptType || ''} ${r.documentType || ''}`.toLowerCase();
  return SKIP_RECEIPT_WORDS.some((w) => kind.includes(w));
}

function hash(s) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ c, 2246822507);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export function barcodeOf(r) {
  const bc = r.transactionBarcode || r.barcode;
  return bc ? String(bc) : 'h' + hash(JSON.stringify(r));
}

function couponTarget(coupon, lines) {
  const wantReturn = coupon.amount > 0;
  const ref = coupon.ref;
  let candidates;
  if (/^\d+$/.test(ref)) {
    const sameItem = lines.filter((ln) => ln.item_number === ref).reverse();
    // Fall back to any line of that item: voided coupons (+10 then -10 under one return) must cancel out.
    candidates = sameItem.filter((ln) => ln.is_return === wantReturn);
    if (!candidates.length) candidates = sameItem;
  } else {
    // A description-style coupon ("/LACROIX", "CPN/ E/RETUN") follows its item.
    candidates = lines.filter((ln) => ln.is_return === wantReturn).reverse();
  }
  // Prefer the nearest line that hasn't absorbed a coupon yet (two returns followed by two clawbacks).
  return candidates.find((ln) => !ln.coupon_amount) || candidates[0] || null;
}

/**
 * Returns {receipt, lines, unmatched}. Coupons are folded into their line as `coupon_amount`, exactly as
 * printed: negative on a purchase, positive when taken back on a return. amount + coupon_amount = paid.
 */
export function parseReceipt(r) {
  const lines = [], coupons = [];
  (r.itemArray || []).forEach((it, i) => {
    const itemNumber = String(it.itemNumber ?? '').trim();
    const desc = [it.itemDescription01, it.itemDescription02]
      .filter((s) => s !== null && s !== undefined && String(s).trim()).map((s) => String(s).trim()).join(' ');
    const amount = num(it.amount);
    const m = desc.match(DISCOUNT_RE);
    if (m) {
      coupons.push({ ref: (m[1] || '').trim(), amount, linesBefore: lines.length });
      return;
    }
    if (!itemNumber) return;
    const qty = num(it.unit, 1) || 1;
    // Use the money actually charged/refunded. The export's itemUnitPriceAmount isn't printed on the receipt and
    // on returns is often a later (clearance) price. Only used when the line has no amount (a voided scan).
    const unitPrice = amount ? round2(Math.abs(amount) / Math.abs(qty)) : num(it.itemUnitPriceAmount, 0);
    lines.push({
      line_no: i, item_number: itemNumber, receipt_name: desc, qty, unit_price: unitPrice,
      amount, coupon_amount: 0, is_return: amount < 0,
    });
  });

  let unmatched = 0;
  for (const c of coupons) {
    if (!c.amount) continue;
    const target = couponTarget(c, lines.slice(0, c.linesBefore)) || couponTarget(c, lines);
    if (!target) { unmatched++; continue; }  // e.g. a price adjustment for an item bought on another day
    target.coupon_amount = round2(target.coupon_amount + c.amount);
  }
  for (const ln of lines) ln.paid = round2(ln.amount + ln.coupon_amount);

  const timeMatch = String(r.transactionDateTime || '').match(/T(\d{2}:\d{2})/);
  const receipt = {
    barcode: barcodeOf(r),
    date: receiptDate(r),
    time: timeMatch ? timeMatch[1] : null,
    warehouse: r.warehouseName || r.warehouseShortName || null,
    warehouse_number: r.warehouseNumber !== null && r.warehouseNumber !== undefined ? String(r.warehouseNumber) : null,
    receipt_type: r.receiptType || r.documentType || null,
    transaction_type: r.transactionType || null,
    subtotal: num(r.subTotal, null),
    taxes: num(r.taxes, null),
    total: num(r.total, null),
  };
  return { receipt, lines, unmatched };
}

/**
 * Work out what an import adds. `stored` is a Map barcode -> raw receipt already saved.
 * Returns {save: [[barcode, raw], ...], stats}. Receipts already saved are refreshed with the store's latest copy.
 */
export function planImport(payload, stored) {
  const receipts = receiptsFromPayload(payload);
  const stats = { receipts_found: receipts.length, receipts_new: 0, receipts_skipped: 0,
                  products_new: 0, coupons_unmatched: 0 };
  const known = new Set();
  for (const raw of stored.values()) for (const ln of parseReceipt(raw).lines) known.add(ln.item_number);
  const save = [];
  for (const r of receipts) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.itemArray) && !r.transactionBarcode) {
      throw new Error("This doesn't look like receipts.");
    }
    if (isSkipped(r)) { stats.receipts_skipped++; continue; }
    const { receipt, lines, unmatched } = parseReceipt(r);  // throws on a bad date, before anything is saved
    save.push([receipt.barcode, r]);
    if (stored.has(receipt.barcode)) continue;
    stats.receipts_new++;
    stats.coupons_unmatched += unmatched;
    for (const ln of lines) {
      if (!known.has(ln.item_number)) { known.add(ln.item_number); stats.products_new++; }
    }
  }
  return { save, stats };
}

/* ---------------- search ---------------- */

// Common receipt abbreviations, also used as extra search words.
const ABBREVIATIONS = {
  ks: 'kirkland signature', kirk: 'kirkland', org: 'organic', chkn: 'chicken', chk: 'chicken',
  brst: 'breast', bf: 'beef', grnd: 'ground', evoo: 'extra virgin olive oil', oo: 'olive oil',
  veg: 'vegetable', veggie: 'vegetable', pb: 'peanut butter', choc: 'chocolate', van: 'vanilla',
  strwb: 'strawberry', strw: 'strawberry', blueb: 'blueberry', bluebry: 'blueberry',
  rspb: 'raspberry', pnut: 'peanut', alm: 'almond', almd: 'almond', cashw: 'cashew',
  tp: 'toilet paper', bt: 'bath tissue', pt: 'paper towel', ptowel: 'paper towel',
  dtrgnt: 'detergent', det: 'detergent', lndry: 'laundry', shmp: 'shampoo', cond: 'conditioner',
  vit: 'vitamin', vitd: 'vitamin d', multi: 'multivitamin', prot: 'protein', pwdr: 'powder',
  bev: 'beverage', wtr: 'water', sprk: 'sparkling', jce: 'juice', cof: 'coffee', cofe: 'coffee',
  grk: 'greek', ygrt: 'yogurt', yog: 'yogurt', chs: 'cheese', mozz: 'mozzarella',
  parm: 'parmesan', chdr: 'cheddar', bkd: 'baked', frz: 'frozen', frzn: 'frozen',
  crm: 'cream', bttr: 'butter', unsltd: 'unsalted', sltd: 'salted', grn: 'green',
  pk: 'pack', ct: 'count', lb: 'pound', oz: 'ounce', gal: 'gallon', rl: 'roll', rls: 'rolls',
};

export const tokens = (text) => (String(text || '').toLowerCase().match(/[a-z0-9]+/g) || []);

function expand(words) {
  const out = [];
  for (const w of words) {
    out.push(w);
    if (Object.prototype.hasOwnProperty.call(ABBREVIATIONS, w)) out.push(...ABBREVIATIONS[w].split(' '));
  }
  return out;
}

/** Same as rapidfuzz fuzz.ratio: 100 * 2 * LCS / (len1 + len2). */
export function ratio(a, b) {
  if (!a.length && !b.length) return 100;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = [0];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return (200 * prev[b.length]) / (a.length + b.length);
}

/**
 * Build the in-memory model from saved raw receipts and the user's name edits
 * ({item_number: {full_name, keywords}}). Returns {receipts: Map, products: [], lineCount}.
 */
export function buildIndex(rawReceipts, names = {}) {
  const receipts = new Map();
  const byItem = new Map();
  let lineCount = 0;
  for (const raw of rawReceipts) {
    if (isSkipped(raw)) continue;
    let parsed;
    try { parsed = parseReceipt(raw); } catch { continue; }
    const rec = { ...parsed.receipt, lines: parsed.lines };
    receipts.set(rec.barcode, rec);
    for (const ln of parsed.lines) {
      lineCount++;
      if (!byItem.has(ln.item_number)) byItem.set(ln.item_number, []);
      byItem.get(ln.item_number).push({ ...ln, date: rec.date, warehouse: rec.warehouse, barcode: rec.barcode });
    }
  }
  const products = [];
  for (const [itemNumber, hist] of byItem) {
    hist.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));  // newest first
    const edit = names[itemNumber] || {};
    const receiptName = (hist.find((h) => h.receipt_name) || {}).receipt_name || null;
    const nameWords = new Set(expand(hist.flatMap((h) => tokens(h.receipt_name))));
    for (const w of tokens(edit.full_name)) nameWords.add(w);
    const kwWords = new Set(tokens(edit.keywords).filter((w) => !nameWords.has(w)));
    products.push({
      item_number: itemNumber, receipt_name: receiptName, full_name: edit.full_name || null,
      keywords: edit.keywords || null, name_words: nameWords, kw_words: kwWords,
      purchases: hist, last_date: hist[0].date,
    });
  }
  return { receipts, products, lineCount };
}

function wordScore(q, words) {
  if (words.has(q)) return 1;
  let best = 0;
  for (const w of words) {
    if (w.startsWith(q)) best = Math.max(best, 0.85);                     // "jojo" -> "jojoba"
    else if (q.length >= 4 && w.includes(q)) best = Math.max(best, 0.8);  // "beach" -> "tbbeachchair"
    else if (q.length >= 4 && Math.abs(w.length - q.length) <= 2) {
      const r = ratio(q, w);
      if (r >= 80) best = Math.max(best, (0.7 * r) / 100);                 // "jojba" -> "jojoba"
    }
  }
  return best;
}

const newestFirst = (a, b) => (a < b ? 1 : a > b ? -1 : 0);

export function search(index, query, limit = 50) {
  const products = index.products;
  const q = String(query || '').trim();
  if (!q) return [];

  // Item number search: digits only.
  const digits = q.replace(/\D/g, '');
  if (digits && digits === q.replace(/ /g, '') && digits.length >= 3) {
    const hits = products.filter((p) => p.item_number.includes(digits));
    hits.sort((a, b) => (a.item_number !== digits) - (b.item_number !== digits)
      || !a.item_number.startsWith(digits) - !b.item_number.startsWith(digits)
      || newestFirst(a.last_date, b.last_date));
    return hits.slice(0, limit);
  }

  const qwords = tokens(q);
  let scored = [];
  for (const p of products) {
    let matched = 0, score = 0;
    for (const qw of qwords) {
      let s = Math.max(wordScore(qw, p.name_words), 0.8 * wordScore(qw, p.kw_words));
      if (qw === p.item_number) s = 1;
      if (s > 0) { matched++; score += s; }
    }
    if (matched) scored.push({ matched, score, p });
  }
  if (!scored.length) return [];
  // If some items match every word, show only those.
  const full = scored.filter((s) => s.matched === qwords.length);
  if (full.length) scored = full;
  // Typo matches are a fallback: if anything matches without typos, hide typo-only results.
  const exact = scored.filter((s) => s.score >= 0.8 * qwords.length - 1e-9 && s.matched === qwords.length);
  if (exact.length) scored = exact;
  scored.sort((a, b) => b.matched - a.matched || round2(b.score) - round2(a.score)
    || newestFirst(a.p.last_date, b.p.last_date));
  return scored.slice(0, limit).map((s) => s.p);
}

/** A whole receipt: header, every item line (coupons folded in), and money not tied to an item. */
export function getReceipt(index, barcode) {
  const r = index.receipts.get(barcode);
  if (!r) return null;
  const fullNames = new Map(index.products.map((p) => [p.item_number, p.full_name]));
  const lines = r.lines.map((ln) => ({ ...ln, full_name: fullNames.get(ln.item_number) || null }));
  let other = null;
  if (r.subtotal !== null) {
    const diff = round2(r.subtotal - lines.reduce((s, ln) => s + ln.paid, 0));
    other = diff || null;  // e.g. a price-adjustment credit whose item isn't on this receipt
  }
  return { ...r, lines, other };
}
