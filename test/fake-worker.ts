// The extension's worker (extension/src/background.ts) running in Node, in a browser profile of a test's own, with the
// relay's side of its link: what test/home.test.ts and test/hubs-extension.test.ts drive.
import { mock } from 'node:test';
import type { Hub, PairingItem } from '../extension/src/protocol.ts';
import { type FakeChrome, FakeEvent, fakeChrome, loadExtensionSource } from './fake-chrome.ts';
import { fakeKeys } from './fake-keys.ts';

export const ID = 'tabrikaextensiontestid';
export const HOME = `chrome-extension://${ID}/page/home.html`;
export const PAIR = `chrome-extension://${ID}/page/pair.html`;

loadExtensionSource();

export interface Tab {
  id: number;
  groupId: number;
  windowId: number;
  url: string;
}
/** A tab group of the browser's, as `chrome.tabGroups` gives one. */
export interface Group {
  id: number;
  windowId: number;
  title: string;
  color: string;
  collapsed: boolean;
}

/** A tab of the person's own, at the home page, and one an agent drives. */
export const OWN_TAB = { id: 3, groupId: -1, windowId: 1, url: HOME };
export const AGENT_TAB = { id: 7, groupId: 5, windowId: 1, url: 'https://crm.example.com/' };

/** The extension's worker, running in a browser of the test's own, with the relay's side of its link. */
export interface Worker extends FakeChrome {
  tabs: Tab[];
  /** The browser's tab groups, when the test gave some to start with: else none, and grouping does nothing. */
  groups: Group[];
  /** What the extension sent the relay on its last link. */
  sent: Record<string, unknown>[];
  /** The relay sends a request. */
  relay(request: Record<string, unknown>): Promise<void>;
  /** The relay sends a request, and this is what the extension answered: its result, or `{ error }`. */
  request(request: Record<string, unknown>): Promise<unknown>;
  /** The relay's list: with the hubs of a relay of 0.20.0, or without, as an older one sends it. */
  list(pairings: readonly PairingItem[], hubs?: readonly Hub[], meetingPoint?: string): Promise<void>;
  /** A message from `sender`, and the answer it gets; `dropped` when nobody took it. */
  ask(message: unknown, sender?: object): Promise<unknown>;
  badge(): unknown;
  /** The browser's debugger is attached to these tabs. */
  debugged: Set<number>;
  closeLink(): Promise<void>;
  /** The browser profile's key store, which another start of its worker may be given. */
  keys: Map<string, unknown>;
}

/** Lets what was started run to its end: nothing here waits for a clock but the timers, which the test moves. */
export async function settled(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((done) => setImmediate(done));
}
export async function pass(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settled();
}

/** The port the relay says it listens on. */
const RELAY_PORT = 9333;
/** The ids of the requests, past the 1 of those whose answer no test reads. */
let asked = 1_000;
let workers = 0;
/** What `chrome.tabs.group` is given. */
interface Grouping {
  tabIds: number | number[];
  groupId?: number;
  createProperties?: { windowId?: number };
}

/** The tab group calls of a browser that keeps `groups`: a query by window, an update, and a group that tabs join or
 * that they make, in the window `createProperties` names. */
function groupCalls(groups: Group[], tabs: Tab[]): Record<string, (...args: unknown[]) => unknown> {
  return {
    'tabGroups.query': async (query) =>
      structuredClone(groups.filter(({ windowId }) => windowId === (query as { windowId?: number }).windowId)),
    'tabGroups.get': async (id) => {
      const group = groups.find((each) => each.id === id);
      if (group === undefined) throw new Error('no such group');
      return structuredClone(group);
    },
    'tabGroups.update': async (id, change) => {
      const group = groups.find((each) => each.id === id);
      if (group === undefined) throw new Error('no such group');
      Object.assign(group, change);
      return structuredClone(group);
    },
    'tabs.group': async (options) => {
      const { tabIds, groupId, createProperties } = options as Grouping;
      let id = groupId;
      if (id === undefined) {
        id = 100 + groups.length;
        groups.push({ id, windowId: createProperties?.windowId ?? 1, title: '', color: 'grey', collapsed: false });
      } else if (!groups.some((each) => each.id === id)) throw new Error('no such group');
      for (const tabId of [tabIds].flat()) {
        const at = tabs.findIndex((each) => each.id === tabId);
        // a copy: the tabs every worker starts with are shared
        if (at !== -1) tabs[at] = { ...(tabs[at] as Tab), groupId: id };
      }
      return id;
    },
  };
}

/** Starts the worker: `kept`, what the browser had stored before; `more`, what it has or lacks; `groups`, the tab groups
 * it has, which its group calls then keep (without them, a query finds none and the other calls do nothing). */
export async function startWorker(
  kept: Partial<FakeChrome['stored']> & { keys?: Map<string, unknown> } = {},
  more: Record<string, unknown> = {},
  groups?: Group[],
) {
  const tabs: Tab[] = [OWN_TAB, AGENT_TAB];
  const debugged = new Set<number>();
  const rules = new Map<number, unknown>();
  let port = { sent: [] as Record<string, unknown>[], onMessage: new FakeEvent(), onDisconnect: new FakeEvent() };
  const fake = fakeChrome(
    {
      'runtime.getURL': (path) => `chrome-extension://${ID}/${String(path)}`,
      'runtime.getManifest': () => ({ version: '0.20.0' }),
      'runtime.connectNative': () => {
        port = { sent: [], onMessage: new FakeEvent(), onDisconnect: new FakeEvent() };
        const { sent } = port;
        return { ...port, postMessage: (message: Record<string, unknown>) => sent.push(message) };
      },
      'identity.getProfileUserInfo': async () => ({ email: 'ana@example.com' }),
      'permissions.contains': async () => true,
      'tabs.query': async () => structuredClone(tabs),
      'tabs.get': async (id) => {
        const tab = tabs.find((each) => each.id === id);
        if (tab === undefined) throw new Error('no such tab');
        return structuredClone(tab);
      },
      'tabs.create': async (tab) => {
        const made = { id: 20 + tabs.length, groupId: -1, windowId: 1, url: '', ...(tab as object) };
        tabs.push(made);
        return made;
      },
      'tabGroups.query': async () => [],
      'windows.getAll': async () => [],
      'debugger.getTargets': async () => [...debugged].map((tabId) => ({ tabId, attached: true })),
      // a page of a site, as the extension asks of every page before a command runs there (blank.ts)
      'debugger.sendCommand': async (_target, method) =>
        method === 'Page.getFrameTree'
          ? {
              frameTree: {
                frame: { id: 'F', loaderId: 'L', url: AGENT_TAB.url, securityOrigin: 'https://crm.example.com' },
              },
            }
          : undefined,
      'declarativeNetRequest.getSessionRules': async () => [...rules.values()],
      'declarativeNetRequest.updateSessionRules': async (change) => {
        const { removeRuleIds = [], addRules = [] } = change as {
          removeRuleIds?: number[];
          addRules?: { id: number }[];
        };
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
      ...(groups === undefined ? {} : groupCalls(groups, tabs)),
      ...(more as Record<string, () => unknown>),
    },
    { 'runtime.id': ID, ...('sidePanel' in more ? { sidePanel: more.sidePanel } : {}) },
  );
  fake.stored.local = { owners: { [AGENT_TAB.id]: { agent: 'research-bot', groupId: 5 } }, ...kept.local };
  fake.stored.session = { ...kept.session };
  const { indexedDB, kept: keys } = fakeKeys(kept.keys);
  Object.assign(globalThis, { chrome: fake.chrome, indexedDB });
  workers += 1;
  await import(new URL(`../extension/src/background.ts?worker=${workers}`, import.meta.url).href);
  await settled();
  const worker: Worker = {
    ...fake,
    tabs,
    groups: groups ?? [],
    debugged,
    keys,
    get sent() {
      return port.sent;
    },
    async relay(request) {
      port.onMessage.fire({ id: 1, ...request });
      await settled();
      await pass(100);
    },
    async request(request) {
      const { sent } = port;
      asked += 1;
      const id = asked;
      port.onMessage.fire({ id, ...request });
      // a key is made and used on other threads: this waits for the answer by the real clock, which a test's mocked
      // timers leave alone, not for a number of turns, which a busy computer runs through before the key is there
      const until = performance.now() + 10_000;
      while (performance.now() < until) {
        const answer = sent.find((message) => message.id === id);
        if (answer !== undefined) return 'error' in answer ? { error: answer.error } : answer.result;
        await new Promise((done) => setImmediate(done));
      }
      throw new Error('the extension did not answer');
    },
    list: (pairings, hubs, meetingPoint) =>
      worker.relay({
        op: 'pairings',
        port: RELAY_PORT,
        list: pairings,
        osCheck: { on: false, available: true },
        ...(hubs === undefined ? {} : { hubs }),
        ...(meetingPoint === undefined ? {} : { meetingPoint }),
      }),
    ask: (message, sender = { id: ID, url: HOME, frameId: 0 }) =>
      new Promise((answer) => {
        const taken = fake.event('runtime.onMessage').fire(message, sender, answer);
        if (!taken.includes(true)) answer('dropped');
      }),
    badge: () => {
      const said = fake.calls.filter(({ name }) => name === 'action.setBadgeText').at(-1);
      return (said?.args[0] as { text: string } | undefined)?.text;
    },
    async closeLink() {
      port.onDisconnect.fire();
      await settled();
      await pass(100);
    },
  };
  return worker;
}

/** What a worker sent the relay of one event. */
export const events = (worker: Worker, name: string) => worker.sent.filter(({ event }) => event === name);
