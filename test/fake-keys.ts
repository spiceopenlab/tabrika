// A stand-in for the one part of IndexedDB the extension uses (extension/src/key-store.ts), for the tests: a database of
// one store, whose transactions run one after another. Values stay the very objects they were, as a browser keeps a
// CryptoKey that nothing can export.

interface FakeRequest {
  result: unknown;
  onsuccess: (() => void) | null;
}

export interface FakeKeys {
  /** The object to put on `globalThis.indexedDB`. */
  indexedDB: unknown;
  /** What the store holds now, by key. */
  kept: Map<string, unknown>;
}

/** A profile's database, with what an earlier worker of the profile left in it (`kept`). */
export function fakeKeys(kept: Map<string, unknown> = new Map()): FakeKeys {
  let turn: Promise<unknown> = Promise.resolve();
  const transaction = () => {
    const asked: { run: () => unknown; request: FakeRequest }[] = [];
    const ask = (run: () => unknown): FakeRequest => {
      const request: FakeRequest = { result: undefined, onsuccess: null };
      asked.push({ run, request });
      return request;
    };
    const store = {
      get: (key: string) => ask(() => kept.get(key)),
      getAllKeys: () => ask(() => [...kept.keys()].sort()),
      put: (value: unknown, key: string) => ask(() => kept.set(key, value) && key),
      delete: (key: string) => ask(() => void kept.delete(key)),
    };
    const made = { objectStore: () => store, oncomplete: null as (() => void) | null };
    turn = turn.then(async () => {
      for (let next = asked.shift(); next !== undefined; next = asked.shift()) {
        next.request.result = next.run();
        next.request.onsuccess?.();
        await null;
      }
      made.oncomplete?.();
    });
    return made;
  };
  const open = (): FakeRequest => {
    const request: FakeRequest = { result: { transaction, close: () => {} }, onsuccess: null };
    void Promise.resolve().then(() => request.onsuccess?.());
    return request;
  };
  return { indexedDB: { open }, kept };
}
