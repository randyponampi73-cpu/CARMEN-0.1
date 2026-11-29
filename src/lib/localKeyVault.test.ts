import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decryptVaultJson,
  encryptVaultJson,
  generateNonExtractableVaultKey,
  LEGACY_LOCAL_KEYS_STORAGE,
} from './localKeyVault';
import {
  hydrateLocalOnlyKeys,
  loadLocalOnlyKeys,
  removeLocalOnlyKey,
  resetLocalOnlyKeyCacheForTest,
  saveLocalOnlyKey,
  updateLocalOnlyKey,
  type LocalOnlyKey,
} from './api';

type StoreMap = Map<string, Map<string, unknown>>;

/**
 * Minimal in-memory IndexedDB harness for deterministic Node unit tests
 * of async commit timing, write ordering, and failure rollback.
 */
function createFakeIndexedDb(options: {
  writeDelayMs?: number;
  failNextPut?: Error | null;
} = {}) {
  const stores: StoreMap = new Map();
  let failNextPut: Error | null = options.failNextPut ?? null;
  let putCount = 0;

  const idb: Partial<IDBFactory> = {
    open(_name: string, _version?: number) {
      const req: Record<string, unknown> = {};
      const db = {
        objectStoreNames: {
          contains: (storeName: string) => stores.has(storeName),
        },
        createObjectStore: (storeName: string) => {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          return {};
        },
        transaction: (storeName: string, mode: string) => {
          const tx: Record<string, unknown> = { error: null };
          const map = stores.get(storeName) ?? new Map<string, unknown>();
          stores.set(storeName, map);
          tx.objectStore = () => ({
            get: (key: string) => {
              const getReq: Record<string, unknown> = {};
              setTimeout(() => {
                getReq.result = map.get(key);
                (getReq.onsuccess as (() => void) | undefined)?.();
              }, 2);
              return getReq;
            },
            put: (value: unknown, key: string) => {
              const putReq: Record<string, unknown> = {};
              const delay = mode === 'readwrite' ? (options.writeDelayMs ?? 10) : 2;
              setTimeout(() => {
                if (storeName === 'encrypted_payloads' && failNextPut) {
                  const err = failNextPut;
                  failNextPut = null;
                  tx.error = err;
                  putReq.error = err;
                  (tx.onerror as (() => void) | undefined)?.();
                  return;
                }
                map.set(key, value);
                if (storeName === 'encrypted_payloads') putCount += 1;
                (putReq.onsuccess as (() => void) | undefined)?.();
                (tx.oncomplete as (() => void) | undefined)?.();
              }, delay);
              return putReq;
            },
          });
          return tx;
        },
        close: () => {},
      };

      setTimeout(() => {
        req.result = db;
        (req.onupgradeneeded as (() => void) | undefined)?.();
        (req.onsuccess as (() => void) | undefined)?.();
      }, 2);
      return req as unknown as IDBOpenDBRequest;
    },
  };

  return {
    idb: idb as IDBFactory,
    stores,
    getPutCount: () => putCount,
    setFailNextPut: (err: Error | null) => {
      failNextPut = err;
    },
  };
}

function makeSampleKey(id: string, apiKey: string, label = 'Test Provider'): LocalOnlyKey {
  return {
    id,
    provider: 'custom',
    label,
    apiKey,
    keyLast4: apiKey.slice(-4),
    tierDeclared: 'unknown',
    baseUrl: 'https://api.example.com/v1',
    createdAt: '2026-11-29T00:00:00.000Z',
  };
}

test('WebCrypto AES-256-GCM vault generates non-extractable key, encrypts/decrypts, and rejects tampering', async () => {
  const subtle = globalThis.crypto.subtle;
  const key = await generateNonExtractableVaultKey(subtle);
  assert.equal(key.extractable, false, 'Vault CryptoKey MUST be non-extractable');

  const secretPayload = [makeSampleKey('k1', 'sk-super-secret-value-9999')];
  const encrypted = await encryptVaultJson(subtle, key, secretPayload);
  assert.equal(encrypted.v, 1);
  assert.equal(encrypted.ctB64.includes('sk-super-secret-value-9999'), false, 'Ciphertext must not expose plaintext');

  const decrypted = await decryptVaultJson<LocalOnlyKey[]>(subtle, key, encrypted);
  assert.deepEqual(decrypted, secretPayload);

  // Tamper ciphertext and verify AES-GCM authentication tag rejects it
  const tampered = { ...encrypted, ctB64: `AAAA${encrypted.ctB64.slice(4)}` };
  await assert.rejects(() => decryptVaultJson(subtle, key, tampered));
});

test('Async persistence awaits encrypted IndexedDB commit, serializes concurrent writes, and rolls back on write error', async () => {
  const prevIdbDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const prevLsDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  const lsBacking = new Map<string, string>();
  const fakeLs = {
    getItem: (k: string) => lsBacking.get(k) ?? null,
    setItem: (k: string, v: string) => {
      lsBacking.set(k, v);
    },
    removeItem: (k: string) => {
      lsBacking.delete(k);
    },
  };

  const fakeIdb = createFakeIndexedDb({ writeDelayMs: 25 });
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIdb.idb, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: fakeLs, configurable: true, writable: true });

  try {
    // 1) Legacy localStorage migration & purge
    resetLocalOnlyKeyCacheForTest();
    lsBacking.set(LEGACY_LOCAL_KEYS_STORAGE, JSON.stringify([makeSampleKey('legacy_1', 'sk-legacy-1234', 'Legacy Key')]));
    const hydrated = await hydrateLocalOnlyKeys();
    assert.equal(hydrated.length, 1);
    assert.equal(hydrated[0].id, 'legacy_1');
    assert.equal(lsBacking.get(LEGACY_LOCAL_KEYS_STORAGE), undefined, 'Legacy plaintext localStorage must be purged');
    assert.equal(fakeIdb.getPutCount(), 1, 'Migrated legacy key must be written encrypted to IndexedDB');

    // 2) saveLocalOnlyKey awaits actual IndexedDB completion before resolving
    const putsBefore = fakeIdb.getPutCount();
    const saveRes = await saveLocalOnlyKey(makeSampleKey('k_new', 'sk-new-secret-5678', 'New Key'));
    assert.deepEqual(saveRes, { persisted: true, ephemeralOnly: false });
    assert.equal(fakeIdb.getPutCount(), putsBefore + 1, 'IndexedDB put must complete before saveLocalOnlyKey resolves');

    // Verify encrypted payload stored in IndexedDB contains NO plaintext secret
    const payloadStore = fakeIdb.stores.get('encrypted_payloads');
    const serializedStore = JSON.stringify(Array.from(payloadStore?.entries() ?? []));
    assert.equal(serializedStore.includes('sk-new-secret-5678'), false);
    assert.equal(lsBacking.get(LEGACY_LOCAL_KEYS_STORAGE), undefined);

    // 3) Concurrent overlapping updates serialize deterministically
    await Promise.all([
      updateLocalOnlyKey('k_new', { label: 'Step 1' }),
      updateLocalOnlyKey('k_new', { label: 'Step 2 Final', tierDeclared: 'paid' }),
    ]);
    const afterConcurrent = loadLocalOnlyKeys().find((k) => k.id === 'k_new');
    assert.equal(afterConcurrent?.label, 'Step 2 Final');
    assert.equal(afterConcurrent?.tierDeclared, 'paid');

    // 4) Persistence failure MUST reject AND roll back in-memory cache (never report false success)
    fakeIdb.setFailNextPut(new Error('QuotaExceededError: disk full'));
    await assert.rejects(
      () => saveLocalOnlyKey(makeSampleKey('k_fail', 'sk-fail-0000', 'Will Fail')),
      /QuotaExceededError/
    );
    assert.equal(
      loadLocalOnlyKeys().some((k) => k.id === 'k_fail'),
      false,
      'Failed IndexedDB write must roll back memory cache'
    );

    // 5) Subsequent operations succeed cleanly after a rejected write (queue not poisoned)
    const removeRes = await removeLocalOnlyKey('legacy_1');
    assert.deepEqual(removeRes, { persisted: true, ephemeralOnly: false });
    assert.equal(loadLocalOnlyKeys().some((k) => k.id === 'legacy_1'), false);
  } finally {
    resetLocalOnlyKeyCacheForTest();
    if (prevIdbDescriptor) Object.defineProperty(globalThis, 'indexedDB', prevIdbDescriptor);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
    if (prevLsDescriptor) Object.defineProperty(globalThis, 'localStorage', prevLsDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('Unsupported browser without IndexedDB falls back to ephemeral memory and never writes plaintext localStorage', async () => {
  const prevIdbDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const prevLsDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  const lsBacking = new Map<string, string>();
  const fakeLs = {
    getItem: (k: string) => lsBacking.get(k) ?? null,
    setItem: (k: string, v: string) => {
      lsBacking.set(k, v);
    },
    removeItem: (k: string) => {
      lsBacking.delete(k);
    },
  };

  Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: fakeLs, configurable: true, writable: true });

  try {
    resetLocalOnlyKeyCacheForTest();
    const res = await saveLocalOnlyKey(makeSampleKey('k_eph', 'sk-ephemeral-7777', 'Ephemeral Only'));
    assert.deepEqual(res, { persisted: false, ephemeralOnly: true });
    assert.equal(loadLocalOnlyKeys().length, 1);
    assert.equal(lsBacking.size, 0, 'Must NEVER write plaintext keys to localStorage when IndexedDB is unavailable');
  } finally {
    resetLocalOnlyKeyCacheForTest();
    if (prevIdbDescriptor) Object.defineProperty(globalThis, 'indexedDB', prevIdbDescriptor);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
    if (prevLsDescriptor) Object.defineProperty(globalThis, 'localStorage', prevLsDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});
