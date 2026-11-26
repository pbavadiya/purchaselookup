import { planImport, buildIndex, search, getReceipt } from './core.js';
import { loadAll, saveReceipts, askToPersist } from './store.js';

const $ = (s) => document.querySelector(s);
const money = (n) => (n < 0 ? '−' : '') + '$' + Math.abs(n).toFixed(2);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function daysAgo(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const now = new Date(); now.setHours(0, 0, 0, 0);
  const n = Math.round((now - new Date(y, m - 1, d)) / 86400000);
  return n === 0 ? 'today' : n === 1 ? '1 day ago' : n + ' days ago';
}
function niceDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/* ---------- data ---------- */
const state = { receipts: new Map(), index: buildIndex([]) };
const rebuild = () => { state.index = buildIndex(state.receipts.values()); };

async function importPayload(payload) {
  const { save, stats } = planImport(payload, state.receipts);
  await saveReceipts(save);
  for (const [bc, raw] of save) state.receipts.set(bc, raw);
  rebuild();
  askToPersist();
  return stats;
}

function parseText(text) {
  text = (text || '').trim();
  if (!text) throw new Error('Nothing to import. On the store\'s website tap the bookmark, then tap Copy receipts first.');
  try { return JSON.parse(text); } catch {
    throw new Error("That isn't receipt data. On the store's website tap the bookmark, then tap Copy receipts.");
  }
}

const doneMsg = (s) => s.receipts_new
  ? `Added ${s.receipts_new} new receipt${s.receipts_new === 1 ? '' : 's'} and ${s.products_new} new item${s.products_new === 1 ? '' : 's'}.`
  : `No new receipts. You already have all ${s.receipts_found - s.receipts_skipped} of these.`;

async function runImport(getPayload, msgEl) {
  msgEl.textContent = 'Importing…';
  try {
    const s = await importPayload(await getPayload());
    msgEl.textContent = doneMsg(s);
  } catch (err) {
    msgEl.innerHTML = `<span class="err">${esc(err.message)}</span>`;
  }
  loadStatus();
  if ($('#q').value.trim()) runSearch();
}

/* ---------- tabs ---------- */
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + t.dataset.view));
  if (t.dataset.view === 'import') loadStatus();
}));
const showTab = (name) => document.querySelector(`.tab[data-view="${name}"]`).click();

/* ---------- search ---------- */
let timer, lastResults = [];
$('#q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 80); });

function runSearch() {
  const q = $('#q').value.trim();
  if (!q) { $('#results').innerHTML = ''; $('#hint').textContent = state.receipts.size ? '' : emptyHint; return; }
  const results = search(state.index, q);
  lastResults = results;
  $('#hint').textContent = results.length
    ? results.length + (results.length === 50 ? '+' : '') + ' item' + (results.length === 1 ? '' : 's')
    : 'No matches in your purchases.';
  $('#results').innerHTML = results.map(renderItem).join('');
}
const emptyHint = 'No receipts yet. Open the Import tab to add them.';

function renderBuy(b, itemNumber) {
  let sub = '';
  if (b.qty && Math.abs(b.qty) > 1) sub = Math.abs(b.qty) + ' × ' + money(b.unit_price);
  if (b.coupon_amount) sub += (sub ? ' · ' : '') + '<span class="was">' + money(b.amount) + '</span> <span class="save">' + (b.coupon_amount > 0 ? '+' : '') + money(b.coupon_amount) + ' coupon</span>';
  return `<div class="buy" role="button" tabindex="0" data-receipt="${esc(b.barcode)}" data-item="${esc(itemNumber)}">
    <div><span class="date">${niceDate(b.date)}</span>${b.is_return ? ' <span class="ret">Return</span>' : ''}${b.coupon_amount ? ' <span class="coupon-tag">COUPON</span>' : ''}
      <div class="ago">${daysAgo(b.date)}${b.warehouse ? ' · ' + esc(b.warehouse) : ''}</div></div>
    <div><div class="price">${money(b.paid)}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>
  </div>`;
}

function renderItem(p, idx) {
  const title = p.full_name || p.receipt_name || '(no name)';
  const showReceipt = p.full_name && p.receipt_name;
  const buy = (b) => renderBuy(b, p.item_number);
  const first = p.purchases.slice(0, 3).map(buy).join('');
  const rest = p.purchases.length > 3
    ? `<div class="rest" hidden>${p.purchases.slice(3).map(buy).join('')}</div>
       <button class="more" data-more>Show ${p.purchases.length - 3} more</button>`
    : '';
  return `<div class="item">
    <div class="item-head">
      <div>
        <div class="name">${esc(title)}</div>
        ${showReceipt ? `<div class="receipt-name">${esc(p.receipt_name)}</div>` : ''}
      </div>
      ${p.purchases.length === 1
        ? `<button class="num num-link" data-receipt="${esc(p.purchases[0].barcode)}" data-item="${esc(p.item_number)}">#${esc(p.item_number)}</button>`
        : `<div class="num">#${esc(p.item_number)}</div>`}
    </div>
    <div class="buys">${first}${rest}</div>
  </div>`;
}

$('#results').addEventListener('click', (e) => {
  const more = e.target.closest('[data-more]');
  if (more) { more.previousElementSibling.hidden = false; more.remove(); return; }
  const r = e.target.closest('[data-receipt]');
  if (r) openReceipt(r.dataset.receipt, r.dataset.item);
});

/* ---------- whole receipt ---------- */
function openReceipt(barcode, highlight) {
  const r = getReceipt(state.index, barcode);
  if (!r) return;
  const time = r.time ? ' · ' + new Date('2000-01-01T' + r.time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const store = esc(r.warehouse || '') + (r.warehouse_number ? ' #' + esc(r.warehouse_number) : '');
  const kind = r.transaction_type === 'Refund' ? ' <span class="ret">Refund</span>' : '';
  const lines = r.lines.map((ln) => {
    const name = ln.full_name || ln.receipt_name || '';
    const qty = ln.qty && Math.abs(ln.qty) !== 1 ? `${ln.qty} × ${money(ln.unit_price)}` : (ln.qty < 0 ? 'Return' : '');
    const coupon = ln.coupon_amount
      ? `<div class="rl-coupon"><span>Coupon</span><span class="save">${ln.coupon_amount > 0 ? '+' : ''}${money(ln.coupon_amount)}</span></div>` : '';
    return `<div class="rl${ln.item_number === highlight ? ' rl-hit' : ''}${ln.is_return ? ' rl-ret' : ''}"
        role="button" tabindex="0" data-search="${esc(ln.item_number)}">
      <div class="rl-main"><span class="rl-name">${esc(name)}</span><span class="rl-amt">${money(ln.amount)}</span></div>
      <div class="rl-meta"><span>#${esc(ln.item_number)}${ln.full_name ? ' · ' + esc(ln.receipt_name) : ''}</span><span>${qty}</span></div>
      ${coupon}</div>`;
  }).join('') || '<p class="muted">No items on this receipt.</p>';
  const row = (label, v, cls = '') => v === null || v === undefined ? '' :
    `<div class="rt-row ${cls}"><span>${label}</span><span>${money(v)}</span></div>`;
  $('#receipt-body').innerHTML = `
    <h3>${store}${kind}</h3>
    <p class="muted">${niceDate(r.date)}${time}</p>
    <div class="rlines">${lines}</div>
    <div class="rtotals">
      ${row('Coupon / credit not tied to an item', r.other, 'save')}
      ${row('Subtotal', r.subtotal)}${row('Tax', r.taxes)}${row('Total', r.total, 'rt-total')}
    </div>
    <p class="muted rbarcode">Receipt ${esc(r.barcode)}</p>`;
  $('#receipt').showModal();
}
$('#receipt-body').addEventListener('click', (e) => {
  const ln = e.target.closest('[data-search]');
  if (!ln) return;
  $('#receipt').close();
  $('#q').value = ln.dataset.search;
  runSearch();
});

/* ---------- import tab ---------- */
function loadStatus() {
  const dates = [...state.index.receipts.values()].map((r) => r.date).sort();
  const stat = (n, l) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`;
  $('#stats').innerHTML = stat(state.index.receipts.size, 'receipts') + stat(state.index.products.length, 'different items') +
    stat(state.index.lineCount, 'purchase lines') + stat(dates.length ? niceDate(dates[dates.length - 1]) : '—', 'latest receipt');
}

$('#paste').addEventListener('click', () => runImport(async () => {
  if (!navigator.clipboard || !navigator.clipboard.readText) {
    throw new Error('This browser won\'t let the app read the clipboard. Use "Paste didn\'t work?" below.');
  }
  let text;
  try { text = await navigator.clipboard.readText(); } catch {
    throw new Error('The app wasn\'t allowed to paste. Tap Paste again and choose "Paste" in the bubble, or use "Paste didn\'t work?" below.');
  }
  return parseText(text);
}, $('#paste-msg')));

$('#paste-manual-go').addEventListener('click', () => runImport(async () => {
  const p = parseText($('#paste-manual').value);
  $('#paste-manual').value = '';
  return p;
}, $('#paste-msg')));

$('#file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  await runImport(async () => parseText(await f.text()), $('#upload-msg'));
  e.target.value = '';
});

$('#backup').addEventListener('click', async () => {
  const data = { source: 'purchase-lookup-backup', exportedAt: new Date().toISOString(),
                 receipts: [...state.receipts.values()] };
  const name = 'purchase_lookup_backup_' + new Date().toISOString().slice(0, 10) + '.json';
  const file = new File([JSON.stringify(data)], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
});

/* ---------- start ---------- */
(async () => {
  try {
    const saved = await loadAll();
    state.receipts = saved.receipts;
    rebuild();
  } catch (err) {
    $('#hint').innerHTML = `<span class="err">Couldn't open saved data: ${esc(err.message)}</span>`;
    return;
  }
  if (!state.receipts.size) { $('#hint').textContent = emptyHint; showTab('import'); }
  else loadStatus();
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
