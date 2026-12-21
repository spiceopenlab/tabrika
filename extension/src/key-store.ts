// Where the extension keeps known keys (0.12.0): this profile's key pairs in IndexedDB (database `tabrika-keys`), one for
// each hub (0.20.0, hubs.ts), as CryptoKeys the browser holds and never exports, and the agents the person allowed in
// chrome.storage.local (`knownAgents`). Both are this profile's own, as all extension storage is. The rules are
// known-agents.ts's.
import { keptFor, keyOf, keysPlan, OWN_KEY, OWN_KEY_FOR } from './hubs.js';
import type { AgentStore, KeyStore, KnownAgent } from './known-agents.ts';
import type { Hub } from './protocol.ts';

const DATABASE = 'tabrika-keys';
const KEYS = 'keys';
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

const nameIn = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** This profile's key pair for the links of `hub`: read, and kept once, in one transaction, so two first needs keep one
 * pair. The same transaction says which hub the key made before 0.20.0 is kept for, so it never serves two. */
export function hubKeys(hub: Hub): KeyStore {
  const withPair = (made: CryptoKeyPair | undefined): Promise<CryptoKeyPair | undefined> =>
    withKeys<CryptoKeyPair | undefined>('readwrite', (keys, done) => {
      const named = keys.get(OWN_KEY_FOR);
      named.onsuccess = () => {
        const ownFor = nameIn(named.result);
        const entry = keyOf(hub, ownFor);
        const got = keys.get(entry);
        got.onsuccess = () => {
          const kept = pairIn(got.result);
          const pair = kept ?? made;
          if (kept === undefined && made !== undefined)
            keys.put({ privateKey: made.privateKey, publicKey: made.publicKey }, entry);
          const holder = keptFor(hub);
          if (pair !== undefined && entry === OWN_KEY && ownFor === undefined && holder !== undefined)
            keys.put(holder, OWN_KEY_FOR);
          done(pair);
        };
      };
    });
  return {
    read: () => withPair(undefined),
    keep: async (pair) => (await withPair(pair)) ?? pair,
  };
}

/** Drops the keys of the hubs a connected relay no longer lists (hubs.ts, `keysPlan`). */
export function followKeys(hubs: readonly Hub[]): Promise<void> {
  return withKeys<undefined>('readwrite', (keys, done) => {
    const named = keys.get(OWN_KEY_FOR);
    named.onsuccess = () => {
      const all = keys.getAllKeys();
      all.onsuccess = () => {
        const { drop, ownFor } = keysPlan(all.result.map(String), nameIn(named.result), hubs);
        for (const entry of drop) keys.delete(entry);
        if (ownFor !== undefined) keys.put(ownFor, OWN_KEY_FOR);
        done(undefined);
      };
    };
  });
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
