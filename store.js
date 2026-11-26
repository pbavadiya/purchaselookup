// Saves receipts in this phone's browser storage (IndexedDB). Nothing leaves the phone.
const DB_NAME = 'purchase-lookup';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('receipts');  // barcode -> raw receipt exactly as the store sent it
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let dbPromise;
const db = () => (dbPromise ||= open());

async function readAll(storeName) {
  const tx = (await db()).transaction(storeName, 'readonly');
  const store = tx.objectStore(storeName);
  const [keys, values] = await Promise.all([req(store.getAllKeys()), req(store.getAll())]);
  return keys.map((k, i) => [k, values[i]]);
}

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

async function write(storeName, fn) {
  const tx = (await db()).transaction(storeName, 'readwrite');
  fn(tx.objectStore(storeName));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('Could not save'));
  });
}

/** Map barcode -> raw receipt */
export async function loadAll() {
  return { receipts: new Map(await readAll('receipts')) };
}

export const saveReceipts = (pairs) => write('receipts', (s) => { for (const [bc, raw] of pairs) s.put(raw, bc); });

/** Ask the browser not to clear this data when the phone runs low on space. */
export async function askToPersist() {
  try {
    if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
    return navigator.storage ? await navigator.storage.persisted() : false;
  } catch { return false; }
}
