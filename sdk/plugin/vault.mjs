// A single encrypted snapshot keeps the pending proof or the binding and its
// pause/revocation flag atomic across service worker restarts.
const codec = new TextEncoder();

export async function seal(snapshot) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, codec.encode(JSON.stringify(snapshot)));
  return { key, iv, ciphertext };
}

export async function unseal({ key, iv, ciphertext }) {
  if (key.extractable !== false) throw Error();
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(data));
}

function transaction(mode, start) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ops-platform-plugin-device', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('vault');
    open.onblocked = () => reject(Error());
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('vault', mode, { durability: 'strict' });
        const operation = start(tx.objectStore('vault'));
        tx.oncomplete = () => resolve(operation.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

export const vault = {
  async load() {
    const item = await transaction('readonly', store => store.get('current'));
    return item === undefined ? null : unseal(item);
  },
  async save(snapshot) {
    const item = await seal(snapshot);
    await transaction('readwrite', store => store.put(item, 'current'));
  },
  async clear() {
    await transaction('readwrite', store => store.delete('current'));
  }
};
