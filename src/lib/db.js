// 以 IndexedDB 在 service worker 與預覽頁之間傳遞截圖（Blob 無法透過訊息傳遞）。

const DB_NAME = 'fullpage-screenshot';
const STORE = 'shots';
const KEEP_LATEST = 5;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'id' });
      store.createIndex('createdAt', 'createdAt');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function saveShot(rec) {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    store.put(rec);

    // 只保留最近幾筆，避免佔用過多本機空間
    let index = 0;
    const cursorReq = store.index('createdAt').openKeyCursor(null, 'prev');
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      if (index >= KEEP_LATEST) store.delete(cursor.primaryKey);
      index++;
      cursor.continue();
    };
    await done(tx);
  } finally {
    db.close();
  }
}

export async function getShot(id) {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(id);
    await done(tx);
    return req.result;
  } finally {
    db.close();
  }
}

export async function listShots() {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).index('createdAt').openCursor(null, 'prev');
    const shots = [];
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const { id, title, createdAt, width, height, mode } = cursor.value;
      shots.push({ id, title, createdAt, width, height, mode });
      cursor.continue();
    };
    await done(tx);
    return shots;
  } finally {
    db.close();
  }
}

export async function deleteShots(id) {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    if (id === undefined) store.clear();
    else store.delete(id);
    await done(tx);
  } finally {
    db.close();
  }
}
