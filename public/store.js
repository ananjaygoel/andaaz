// Dishes, videos and pictures, kept in this browser and nowhere else.

const open = new Promise((resolve, reject) => {
  const request = indexedDB.open('andaaz', 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('dishes', { keyPath: 'id' });
    request.result.createObjectStore('chunks'); // [dish id, number] -> Blob
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(new Error('This browser won’t let the app save recordings. Private windows often block it.'));
});
open.catch(() => {});

async function run(store, mode, work) {
  const db = await open;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = work(tx.objectStore(store));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = tx.onerror = () => reject(tx.error?.name === 'QuotaExceededError' ? new Error('This browser is out of storage space.') : tx.error);
  });
}

const chunksOf = (id) => IDBKeyRange.bound([id, 0], [id, Infinity]);
let sample;

/** The dish that ships with the app, so there is something to try straight away. */
const getSample = () => (sample ??= fetch('/sample/dish.json').then((r) => (r.ok ? r.json() : null)).catch(() => null));

export const store = {
  async list() {
    const [mine, theSample] = await Promise.all([run('dishes', 'readonly', (s) => s.getAll()), getSample()]);
    return [...mine.sort((a, b) => b.created - a.created), theSample].filter(Boolean);
  },

  async get(id) {
    const dish = id === 'sample' ? await getSample() : await run('dishes', 'readonly', (s) => s.get(id));
    if (!dish) throw new Error('This dish isn’t in this browser. Recordings stay on the device that made them.');
    return dish;
  },

  async create(details) {
    const dish = { id: crypto.randomUUID(), created: Date.now(), status: 'recorded', notes: [], transcript: [], ...details };
    await store.save(dish);
    navigator.storage?.persist?.(); // ask the browser not to clear it when space is short
    return dish;
  },

  save: (dish) => run('dishes', 'readwrite', (s) => s.put(dish)),
  addChunk: (id, n, blob) => run('chunks', 'readwrite', (s) => s.put(blob, [id, n])),

  async video(dish) {
    const parts = await run('chunks', 'readonly', (s) => s.getAll(chunksOf(dish.id)));
    if (!parts.length) throw new Error('Nothing was recorded.');
    return new Blob(parts, { type: dish.type });
  },

  async remove(id) {
    await run('chunks', 'readwrite', (s) => s.delete(chunksOf(id)));
    await run('dishes', 'readwrite', (s) => s.delete(id));
  },
};
