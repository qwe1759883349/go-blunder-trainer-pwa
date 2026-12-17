// 浏览器本地加密保存智子云凭据：AES-GCM + 不可导出的密钥（保存在 IndexedDB）

const KEY_DB = 'go-blunder-trainer-secure';
const KEY_STORE = 'keys';
const KEY_NAME = 'credentials-key';
const CREDS_KEY = 'gbt-zhizi-creds-v1';

function openKeyDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(KEY_DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打开安全存储失败'));
  });
}

async function idbGetKey() {
  const db = await openKeyDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, 'readonly');
      const req = tx.objectStore(KEY_STORE).get(KEY_NAME);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error || new Error('读取密钥失败'));
    });
  } finally {
    db.close();
  }
}

async function idbPutKey(key) {
  const db = await openKeyDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).put(key, KEY_NAME);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('保存密钥失败'));
    });
  } finally {
    db.close();
  }
}

let keyPromise = null;
async function getKey() {
  if (!crypto?.subtle) throw new Error('当前环境不支持 Web Crypto（请通过 HTTPS 或 localhost 访问）');
  if (!keyPromise) {
    keyPromise = (async () => {
      let key = await idbGetKey();
      if (!key) {
        key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        await idbPutKey(key);
      }
      return key;
    })().catch((e) => {
      keyPromise = null;
      throw e;
    });
  }
  return keyPromise;
}

function bytesToB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function saveEncryptedJson(key, obj) {
  const k = await getKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, data);
  localStorage.setItem(key, bytesToB64(iv) + '.' + bytesToB64(new Uint8Array(cipher)));
}

export async function loadEncryptedJson(key) {
  const raw = localStorage.getItem(key);
  if (!raw) return null;
  const k = await getKey();
  const [ivB64, dataB64] = raw.split('.');
  if (!ivB64 || !dataB64) return null;
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(ivB64) },
    k,
    b64ToBytes(dataB64)
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

export function clearEncryptedJson(key) {
  localStorage.removeItem(key);
}

export { CREDS_KEY };
