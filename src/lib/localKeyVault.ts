/**
 * S7: Encrypted browser-local BYOK key vault using WebCrypto AES-256-GCM
 * with a non-extractable CryptoKey persisted in IndexedDB.
 *
 * Security notes:
 * - API keys are never persisted in plaintext inside localStorage.
 * - Any legacy plaintext entries found in `carmen_local_only_keys_v1` are
 *   automatically migrated into the encrypted IndexedDB vault and removed from localStorage.
 * - If IndexedDB/WebCrypto is unavailable (e.g., restricted private context),
 *   keys are kept strictly in ephemeral JS memory for the active tab and NEVER written
 *   as plaintext to localStorage.
 */

const VAULT_DB_NAME = 'carmen_local_key_vault_v1';
const VAULT_DB_VERSION = 1;
const STORE_KEYS = 'crypto_keys';
const STORE_PAYLOADS = 'encrypted_payloads';
const MASTER_KEY_ID = 'device_aes_gcm_key';
const PAYLOAD_ID = 'local_only_provider_keys';
export const LEGACY_LOCAL_KEYS_STORAGE = 'carmen_local_only_keys_v1';

export interface EncryptedBlobRecord {
  v: 1;
  ivB64: string;
  ctB64: string;
  updatedAt: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function generateNonExtractableVaultKey(subtle: SubtleCrypto): Promise<CryptoKey> {
  return subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function encryptVaultJson(
  subtle: SubtleCrypto,
  key: CryptoKey,
  value: unknown,
  randomBytesFn: (len: number) => Uint8Array = (len) => globalThis.crypto.getRandomValues(new Uint8Array(len))
): Promise<EncryptedBlobRecord> {
  const iv = randomBytesFn(12);
  const ivCopy = new Uint8Array(iv.length);
  ivCopy.set(iv);
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv: ivCopy }, key, encoded);
  return {
    v: 1,
    ivB64: bytesToBase64(ivCopy),
    ctB64: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: new Date().toISOString(),
  };
}

export async function decryptVaultJson<T>(
  subtle: SubtleCrypto,
  key: CryptoKey,
  record: EncryptedBlobRecord
): Promise<T> {
  const ivRaw = base64ToBytes(record.ivB64);
  const ctRaw = base64ToBytes(record.ctB64);
  const iv = new Uint8Array(ivRaw.length);
  iv.set(ivRaw);
  const ct = new Uint8Array(ctRaw.length);
  ct.set(ctRaw);
  const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  const text = new TextDecoder().decode(plainBuf);
  return JSON.parse(text) as T;
}

export function isEncryptedIndexedDbVaultSupported(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    typeof globalThis.indexedDB !== 'undefined' &&
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.subtle !== 'undefined'
  );
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(VAULT_DB_NAME, VAULT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_KEYS)) {
        db.createObjectStore(STORE_KEYS);
      }
      if (!db.objectStoreNames.contains(STORE_PAYLOADS)) {
        db.createObjectStore(STORE_PAYLOADS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

function idbGet<T>(db: IDBDatabase, storeName: string, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error || new Error('IndexedDB get failed'));
  });
}

function idbPut<T>(db: IDBDatabase, storeName: string, key: string, value: T): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || req.error || new Error('IndexedDB put failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function idbAdd<T>(db: IDBDatabase, storeName: string, key: string, value: T): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).add(value, key);
    let added = false;
    req.onsuccess = () => {
      added = true;
    };
    req.onerror = () => {
      if (req.error?.name === 'ConstraintError') {
        tx.abort();
        resolve(false);
        return;
      }
      reject(req.error || new Error('IndexedDB add failed'));
    };
    tx.oncomplete = () => resolve(added);
    tx.onerror = () => {
      if (tx.error?.name === 'ConstraintError') {
        resolve(false);
        return;
      }
      reject(tx.error || req.error || new Error('IndexedDB add transaction failed'));
    };
  });
}

function idbDelete(db: IDBDatabase, storeName: string, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || req.error || new Error('IndexedDB delete failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB delete aborted'));
  });
}

function resolvePayloadKey(scopeId?: string | null): string {
  const clean = typeof scopeId === 'string' ? scopeId.trim() : '';
  return clean ? `${PAYLOAD_ID}:${clean}` : PAYLOAD_ID;
}

async function getOrCreateVaultCryptoKey(db: IDBDatabase): Promise<CryptoKey> {
  const existing = await idbGet<CryptoKey>(db, STORE_KEYS, MASTER_KEY_ID);
  if (existing) return existing;
  const created = await generateNonExtractableVaultKey(globalThis.crypto.subtle);
  const added = await idbAdd(db, STORE_KEYS, MASTER_KEY_ID, created).catch(() => false);
  if (added) return created;
  const concurrent = await idbGet<CryptoKey>(db, STORE_KEYS, MASTER_KEY_ID);
  if (concurrent) return concurrent;
  await idbPut(db, STORE_KEYS, MASTER_KEY_ID, created);
  return created;
}

export async function readEncryptedVaultItems<T>(
  scopeId?: string | null
): Promise<{ items: T[] | null; supported: boolean }> {
  if (!isEncryptedIndexedDbVaultSupported()) {
    return { items: null, supported: false };
  }
  const db = await openVaultDb();
  try {
    const key = await getOrCreateVaultCryptoKey(db);
    const record = await idbGet<EncryptedBlobRecord>(db, STORE_PAYLOADS, resolvePayloadKey(scopeId));
    if (!record) return { items: [], supported: true };
    const decoded = await decryptVaultJson<T[]>(globalThis.crypto.subtle, key, record);
    return { items: Array.isArray(decoded) ? decoded : [], supported: true };
  } finally {
    db.close();
  }
}

export async function writeEncryptedVaultItems<T>(
  items: T[],
  scopeId?: string | null
): Promise<{ persisted: boolean }> {
  if (!isEncryptedIndexedDbVaultSupported()) {
    return { persisted: false };
  }
  const db = await openVaultDb();
  try {
    const key = await getOrCreateVaultCryptoKey(db);
    const record = await encryptVaultJson(globalThis.crypto.subtle, key, items);
    await idbPut(db, STORE_PAYLOADS, resolvePayloadKey(scopeId), record);
    return { persisted: true };
  } finally {
    db.close();
  }
}

export async function deleteEncryptedVaultItems(scopeId?: string | null): Promise<void> {
  if (!isEncryptedIndexedDbVaultSupported()) return;
  const db = await openVaultDb();
  try {
    await idbDelete(db, STORE_PAYLOADS, resolvePayloadKey(scopeId));
  } finally {
    db.close();
  }
}
