// Where the extension keeps known keys (0.12.0): this profile's key pair in IndexedDB (database `tabrika-keys`), as a
// CryptoKey the browser holds and never exports, and the agents the person allowed in chrome.storage.local
// (`knownAgents`). Both are this profile's own, as all extension storage is. The rules are known-agents.ts's.
import type { AgentStore, KeyStore, KnownAgent } from './known-agents.ts';

const DATABASE = 'tabrika-keys';
const KEYS = 'keys';
/** The one entry of the database: this profile's key pair. */
const OWN = 'browser';
/** chrome.storage.local key: the known agents (known-agents.ts, `KnownAgent`). */
export const AGENTS_KEY = 'knownAgents';

function openKeys(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(KEYS)) request.result.createObjectStore(KEYS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('tabrika: the key store did not open'));
    request.onblocked = () => reject(new Error('tabrika: the key store is held by an older worker'));
  });
}

/** A kept key pair, read back; anything else is none. */
function pairIn(value: unknown): CryptoKeyPair | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { privateKey, publicKey } = value as { privateKey?: unknown; publicKey?: unknown };
  return privateKey instanceof CryptoKey && publicKey instanceof CryptoKey ? { privateKey, publicKey } : undefined;
}

/** Runs one transaction on the keys, and gives what `run` set once it completed. */
async function withKeys<T>(
  mode: IDBTransactionMode,
  run: (keys: IDBObjectStore, done: (value: T) => void) => void,
): Promise<T> {
  const database = await openKeys();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(KEYS, mode);
      let result: { value: T } | undefined;
      run(transaction.objectStore(KEYS), (value) => {
        result = { value };
      });
      transaction.oncomplete = () =>
        result === undefined ? reject(new Error('tabrika: the key store gave nothing')) : resolve(result.value);
      transaction.onerror = () => reject(transaction.error ?? new Error('tabrika: the key store failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('tabrika: the key store gave up'));
    });
  } finally {
    database.close();
  }
}

/** This profile's key pair in IndexedDB: read, and kept once, in one transaction, so two first needs keep one pair. */
export function indexedDbKeys(): KeyStore {
  return {
    read: () =>
      withKeys<CryptoKeyPair | undefined>('readonly', (keys, done) => {
        const got = keys.get(OWN);
        got.onsuccess = () => done(pairIn(got.result));
      }),
    keep: (pair) =>
      withKeys<CryptoKeyPair>('readwrite', (keys, done) => {
        const got = keys.get(OWN);
        got.onsuccess = () => {
          const kept = pairIn(got.result);
          if (kept !== undefined) {
            done(kept);
            return;
          }
          keys.put({ privateKey: pair.privateKey, publicKey: pair.publicKey }, OWN);
          done(pair);
        };
      }),
  };
}

/** The known agents in chrome.storage.local. */
export function storedAgents(): AgentStore {
  return {
    read: async () => ((await chrome.storage.local.get(AGENTS_KEY)) as Record<string, unknown>)[AGENTS_KEY],
    write: async (agents: KnownAgent[]) => {
      await chrome.storage.local.set({ [AGENTS_KEY]: agents });
    },
  };
}
