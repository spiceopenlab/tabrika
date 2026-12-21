// A stand-in for the browser an extension's worker runs in, so that a test can load extension/src/background.ts itself in
// Node: storage that keeps and tells its changes, events a test fires, and every other call noted and answered by the
// test, or with nothing. Only what the tests need: it is no browser.
import { registerHooks } from 'node:module';

/** The worker's own files name each other as built (`./x.js`), and one of them (`build.js`) is made at build time. */
const SOURCE = '/extension/src/';
const BUILD = 'tabrika-test:build';

/** From here on, a file of the extension's source loads in Node as it is, with a build of the test's own. A worker
 * loaded under a query of its own (`background.ts?worker=2`) has its own copy of each file it is made of: two browser
 * profiles share nothing. */
export function loadExtensionSource(): void {
  registerHooks({
    resolve(name, context, next) {
      if (context.parentURL?.includes(SOURCE) !== true || !name.endsWith('.js')) return next(name, context);
      if (name === './build.js') return { url: BUILD, format: 'module', shortCircuit: true };
      const own = /\?.*$/.exec(context.parentURL)?.[0] ?? '';
      return next(name.replace(/\.js$/, `.ts${own}`), context);
    },
    load(url, context, next) {
      if (url !== BUILD) return next(url, context);
      return { format: 'module', source: "export const BUILD = 'test';", shortCircuit: true };
    },
  });
}

type Listener = (...args: unknown[]) => unknown;

export class FakeEvent {
  readonly #listeners = new Set<Listener>();

  addListener(listener: Listener): void {
    this.#listeners.add(listener);
  }

  removeListener(listener: Listener): void {
    this.#listeners.delete(listener);
  }

  /** Each listener's answer, in the order they were added. */
  fire(...args: unknown[]): unknown[] {
    return [...this.#listeners].map((listener) => listener(...args));
  }
}

type Area = 'local' | 'session';

export interface FakeChrome {
  /** The object to put on `globalThis.chrome`. */
  chrome: unknown;
  /** What a storage area holds now. */
  stored: Record<Area, Record<string, unknown>>;
  /** Every call but storage's, by its name without `chrome.`, with what it was given. */
  calls: { name: string; args: unknown[] }[];
  /** The event of that name, for a test to fire. */
  event(name: string): FakeEvent;
}

/** A browser: `answers` holds what a call returns, by its name without `chrome.` (a promise of nothing when it is not
 * there), and `values` what is no call; a value of `undefined` is an API this browser lacks. */
export function fakeChrome(answers: Record<string, Listener>, values: Record<string, unknown> = {}): FakeChrome {
  const stored: FakeChrome['stored'] = { local: {}, session: {} };
  const calls: FakeChrome['calls'] = [];
  const events = new Map<string, FakeEvent>();
  const event = (name: string): FakeEvent => {
    const found = events.get(name) ?? new FakeEvent();
    events.set(name, found);
    return found;
  };

  const storage = (area: Area) => {
    const change = (next: Record<string, unknown>, keys: string[]): void => {
      const told = keys
        .filter((key) => JSON.stringify(stored[area][key]) !== JSON.stringify(next[key]))
        .map((key) => [key, { oldValue: stored[area][key], newValue: next[key] }]);
      stored[area] = next;
      if (told.length === 0) return;
      const changes = structuredClone(Object.fromEntries(told));
      event('storage.onChanged').fire(changes, area);
      event(`storage.${area}.onChanged`).fire(changes, area);
    };
    return {
      get: async (keys: string | string[]) =>
        structuredClone(
          Object.fromEntries(Object.entries(stored[area]).filter(([key]) => [keys].flat().includes(key))),
        ),
      set: async (items: Record<string, unknown>) =>
        change({ ...stored[area], ...structuredClone(items) }, Object.keys(items)),
      remove: async (keys: string | string[]) => {
        const gone = [keys].flat();
        change(Object.fromEntries(Object.entries(stored[area]).filter(([key]) => !gone.includes(key))), gone);
      },
      onChanged: event(`storage.${area}.onChanged`),
    };
  };
  const given: Record<string, unknown> = {
    'runtime.lastError': undefined,
    'storage.local': storage('local'),
    'storage.session': storage('session'),
    ...values,
  };

  /** `chrome` and everything under it: a name gives more names, an event for `onSomething`, and answers when called. */
  const at = (path: string): unknown =>
    new Proxy(() => {}, {
      get(_target, key) {
        if (typeof key === 'symbol' || key === 'then') return undefined;
        const name = path === '' ? key : `${path}.${key}`;
        if (Object.hasOwn(given, name)) return given[name];
        return /^on[A-Z]/.test(key) ? event(name) : at(name);
      },
      apply(_target, _this, args: unknown[]) {
        calls.push({ name: path, args });
        const answer = Object.hasOwn(answers, path) ? answers[path] : undefined;
        return answer === undefined ? Promise.resolve(undefined) : answer(...args);
      },
    });
  return { chrome: at(''), stored, calls, event };
}
