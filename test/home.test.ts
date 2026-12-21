import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ASK_MS } from '../extension/src/grant-rules.ts';
import {
  atPage,
  BADGE_DOT,
  badgeText,
  type HomeState,
  homeMessage,
  homePlan,
  homeSender,
} from '../extension/src/home.ts';
import { HOME_ITEM, menuItems } from '../extension/src/pairing.ts';
import type { PairingItem } from '../extension/src/protocol.ts';
import { type FakeChrome, FakeEvent, fakeChrome, loadExtensionSource } from './fake-chrome.ts';
import { asking, type Grants, INVOICE, inMinutes, MINUTE, NOW, PAIRINGS, RESEARCH, site, state } from './home-parts.ts';

const ID = 'tabrikaextensiontestid';
const HOME = `chrome-extension://${ID}/page/home.html`;

// ---- the state -----------------------------------------------------------------------------------------------------

describe('what the home page is given', () => {
  it('each live pairing with its sites and its end, and each first change that waits, with when it stops waiting', () => {
    const given = state({ pairings: PAIRINGS, grants: [asking(RESEARCH, 'research-bot', 'crm.example.com')] });
    assert.deepEqual(given.asks, [
      {
        pairing: RESEARCH,
        agent: 'research-bot',
        site: 'crm.example.com',
        until: new Date(NOW + ASK_MS).toISOString(),
        standing: 'open',
      },
    ]);
    assert.deepEqual(
      given.working.map((each) => each.kind === 'paired' && [each.agent, each.until, each.sites]),
      [
        ['research-bot', inMinutes(60), [site('crm.example.com', true), site('docs.example.com', false)]],
        ['invoice-helper', inMinutes(90), [site('bank.example.com', true)]],
      ],
    );
  });

  it('no ask that was answered, waited its time, or whose pairing the relay no longer lists; no pairing past its end', () => {
    const grants: Grants = [
      {
        ...asking(RESEARCH, 'research-bot'),
        writeAsks: [
          { site: 'crm.example.com', at: NOW, answer: 'refused' },
          { site: 'old.example.com', at: NOW - ASK_MS },
        ],
      },
      asking('gone', 'gone-bot', 'crm.example.com'),
    ];
    assert.deepEqual(state({ pairings: PAIRINGS, grants }).asks, []);
    const later = state({ pairings: PAIRINGS }, NOW + 60 * MINUTE);
    assert.deepEqual(
      later.working.map(({ agent }) => agent),
      ['invoice-helper'],
    );
  });

  it('nothing of the last list while the relay is not connected: only the agents allowed before and the name stay', () => {
    const held = {
      pairings: PAIRINGS,
      grants: [asking(RESEARCH, 'research-bot', 'crm.example.com')],
      atWork: ['my-agent'],
      local: { 'my-agent': { all: false } },
    };
    for (const link of ['down', 'starting'] as const) {
      const given = state({ ...held, link });
      assert.deepEqual([given.asks, given.working, given.check], [[], [], undefined], link);
      assert.deepEqual(given.known, [{ kind: 'local', name: 'my-agent', all: false }], link);
    }
  });

  it('a local agent that drives a tab now, once, and never the agent of a pairing', () => {
    const given = state({
      pairings: PAIRINGS,
      atWork: ['my-agent', 'research-bot', 'my-agent', 'other-agent'],
      local: { 'my-agent': { all: true } },
    });
    assert.deepEqual(
      given.working.filter(({ kind }) => kind === 'local'),
      [
        { kind: 'local', agent: 'my-agent', all: true, kept: true },
        { kind: 'local', agent: 'other-agent', all: false, kept: false },
      ],
    );
  });
});

describe("the icon's badge", () => {
  it('says how many asks wait, else a dot while an agent works, else nothing', () => {
    const grants = [
      asking(RESEARCH, 'research-bot', 'crm.example.com'),
      asking(INVOICE, 'invoice-helper', 'bank.example.com'),
    ];
    assert.equal(badgeText(state({ pairings: PAIRINGS, grants })), '2');
    assert.equal(badgeText(state({ pairings: PAIRINGS })), BADGE_DOT);
    assert.equal(badgeText(state({ atWork: ['my-agent'] })), BADGE_DOT);
    assert.equal(badgeText(state()), '');
  });

  it('counts an ask while its Allow waits for the computer, and no more once it was not confirmed', () => {
    const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
    for (const standing of ['confirming', 'holding', 'unavailable'] as const)
      assert.equal(badgeText(state({ pairings: PAIRINGS, grants, standing: () => standing })), '1', standing);
    assert.equal(badgeText(state({ pairings: PAIRINGS, grants, standing: () => 'failed' })), BADGE_DOT);
  });

  it('says nothing once the relay is away, and stays as it was while the worker waits for the first list', () => {
    const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
    assert.equal(badgeText(state({ pairings: PAIRINGS, grants, link: 'down' })), '');
    assert.equal(badgeText(state({ pairings: PAIRINGS, grants, link: 'starting' })), undefined);
  });
});

// ---- who may ask, and what a click does ----------------------------------------------------------------------------

describe('who may talk to the background as the home page', () => {
  const own = { extension: ID, page: HOME, driven: new Set([7]) };

  it('the page itself, at the top of a tab or in the side panel, whose sender has no tab', () => {
    assert.equal(homeSender({ id: ID, url: HOME, frameId: 0, tab: { id: 3 } }, own), 3);
    assert.equal(homeSender({ id: ID, url: `${HOME}#settings`, frameId: 0, tab: { id: 3 } }, own), 3);
    assert.equal(homeSender({ id: ID, url: HOME }, own), 'panel');
    assert.equal(homeSender({ id: ID, url: HOME, frameId: 0 }, own), 'panel');
  });

  it('nobody else', () => {
    const refused = {
      'a web page': { id: ID, url: 'https://crm.example.com/', frameId: 0, tab: { id: 3 } },
      'a web page that names ours': { id: ID, url: `https://evil.example/?${HOME}`, frameId: 0, tab: { id: 3 } },
      'a page beside ours': { id: ID, url: `${HOME}.evil`, frameId: 0, tab: { id: 3 } },
      'another page of ours': { id: ID, url: HOME.replace('home', 'pair'), frameId: 0, tab: { id: 3 } },
      'another page of ours in the panel': { id: ID, url: HOME.replace('home', 'pair') },
      'a frame': { id: ID, url: HOME, frameId: 4, tab: { id: 3 } },
      'a frame in the panel': { id: ID, url: HOME, frameId: 4 },
      'another extension': { id: 'another', url: HOME, frameId: 0, tab: { id: 3 } },
      'a sender with no name': { url: HOME, frameId: 0, tab: { id: 3 } },
      'a sender with no address': { id: ID, frameId: 0, tab: { id: 3 } },
      'a tab with no id': { id: ID, url: HOME, frameId: 0, tab: {} },
      'a tab a debugger drives': { id: ID, url: HOME, frameId: 0, tab: { id: 7 } },
    };
    for (const [who, sender] of Object.entries(refused)) assert.equal(homeSender(sender, own), undefined, who);
    assert.equal(atPage(undefined, HOME), false);
  });

  it('only with a message of the page, each part of its own kind', () => {
    assert.deepEqual(homeMessage({ kind: 'homeStop', pairing: INVOICE, more: 1 }), {
      kind: 'homeStop',
      pairing: INVOICE,
    });
    const others = [
      undefined,
      'home',
      null,
      {},
      { kind: 'pairAnswer', allow: true },
      { kind: 'homeStop' },
      { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until: inMinutes(5) },
      { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', allow: true },
      { kind: 'homeAnswer', pairing: RESEARCH, site: ['crm.example.com'], until: inMinutes(5), allow: true },
      { kind: 'homeForget', what: 'all', which: 'my-agent' },
      { kind: 'homeCheck', on: 'false' },
      { kind: 'homeName', name: 1 },
    ];
    for (const other of others) assert.equal(homeMessage(other), undefined, JSON.stringify(other));
  });
});

describe('what a click on the home page does', () => {
  const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
  const saved = [{ fingerprint: 'print', name: 'research-bot', since: inMinutes(-9000) }];
  const now = state({ pairings: PAIRINGS, grants, saved, local: { 'my-agent': { all: false } } });

  it('Stop ends that pairing alone, Stop all each one, by the message End sends', () => {
    assert.deepEqual(homePlan({ kind: 'homeStop', pairing: INVOICE }, now), [
      { send: { event: 'pairEnd', id: INVOICE } },
    ]);
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, now), [
      { send: { event: 'pairEnd', id: RESEARCH } },
      { send: { event: 'pairEnd', id: INVOICE } },
    ]);
  });

  it('an ask answered elsewhere, a pairing that ended, an agent forgotten already: nothing to do', () => {
    const until = now.asks[0]?.until ?? '';
    const answer = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: true } as const;
    assert.deepEqual(homePlan(answer, now), [
      { answer: { pairing: RESEARCH, site: 'crm.example.com', until, allow: true } },
    ]);
    assert.equal(homePlan({ ...answer, until: inMinutes(-1) }, now), 'gone', 'an earlier ask of the same site');
    assert.equal(homePlan(answer, state({ pairings: PAIRINGS })), 'gone');
    assert.equal(homePlan(answer, state({ pairings: PAIRINGS, grants, standing: () => 'confirming' })), 'gone');
    assert.equal(homePlan({ ...answer, site: 'bank.example.com' }, now), 'gone', 'a site nobody asked about');
    assert.equal(homePlan({ ...answer, pairing: INVOICE }, now), 'gone', "another agent's pairing");
    assert.equal(homePlan({ kind: 'homeStop', pairing: 'ended' }, now), 'gone');
    assert.equal(homePlan({ kind: 'homeStopAll' }, state()), 'gone');
    assert.equal(homePlan({ kind: 'homeForget', what: 'key', which: 'my-agent' }, now), 'gone', 'a name is no key');
    assert.equal(homePlan({ kind: 'homeForget', what: 'local', which: 'other' }, now), 'gone');
    assert.deepEqual(homePlan({ kind: 'homeForget', what: 'local', which: 'my-agent' }, now), [
      { forgetLocal: 'my-agent' },
    ]);
  });

  it('while the relay is away, only Forget and the name, which the browser keeps itself', () => {
    const away = state({ link: 'down', saved });
    for (const action of [
      { kind: 'homeStopAll' },
      { kind: 'homeStop', pairing: INVOICE },
      { kind: 'homeCheck', on: true },
      { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until: inMinutes(5), allow: false },
    ] as const)
      assert.equal(homePlan(action, away), 'down', action.kind);
    assert.deepEqual(homePlan({ kind: 'homeForget', what: 'key', which: 'print' }, away), [{ forgetKey: 'print' }]);
    assert.deepEqual(homePlan({ kind: 'homeName', name: 'Work' }, away), [{ name: 'Work' }]);
  });

  it('the switch asks for a change of the check once, and never while the computer is asked', () => {
    assert.deepEqual(homePlan({ kind: 'homeCheck', on: true }, now), [{ check: true }]);
    assert.equal(homePlan({ kind: 'homeCheck', on: false }, now), 'gone', 'it is off already');
    assert.equal(homePlan({ kind: 'homeCheck', on: true }, state({ osAsking: true })), 'gone');
    assert.equal(
      homePlan({ kind: 'homeCheck', on: true }, state({ osCheck: undefined })),
      'gone',
      'no check to turn on',
    );
  });
});

describe("the icon's menu", () => {
  it('has Open Tabrika on top and stays as it was below, within the 6 items the browser shows', () => {
    const local = { 'my-agent': { all: false }, 'other-agent': { all: true } };
    const rest = {
      noAccess: true,
      known: [{ fingerprint: 'print', name: 'bot' }],
      osCheck: { on: true, available: true },
    };
    const before = menuItems(PAIRINGS.slice(0, 1), {}, new Date(NOW), {});
    const after = menuItems(PAIRINGS.slice(0, 1), {}, new Date(NOW), { home: true });
    assert.deepEqual(after[0], { id: HOME_ITEM, title: 'Open Tabrika' });
    assert.deepEqual(after.slice(1), before);
    const full = menuItems(PAIRINGS, local, new Date(NOW), { ...rest, home: true });
    assert.equal(full[0]?.id, HOME_ITEM);
    assert.ok(full.filter(({ parentId }) => parentId === undefined).length <= 6);
  });
});

// ---- the background itself -----------------------------------------------------------------------------------------

loadExtensionSource();

interface Tab {
  id: number;
  groupId: number;
  windowId: number;
  url: string;
}
const OWN_TAB = { id: 3, groupId: -1, windowId: 1, url: HOME };
const AGENT_TAB = { id: 7, groupId: 5, windowId: 1, url: 'https://crm.example.com/' };

/** The extension's worker, running in a browser of the test's own, with the relay's side of its link. */
interface Worker extends FakeChrome {
  tabs: Tab[];
  /** What the extension sent the relay on its last link. */
  sent: Record<string, unknown>[];
  /** The relay sends a request. */
  relay(request: Record<string, unknown>): Promise<void>;
  list(pairings: readonly PairingItem[]): Promise<void>;
  /** A message from `sender`, and the answer it gets; `dropped` when nobody took it. */
  ask(message: unknown, sender?: object): Promise<unknown>;
  badge(): unknown;
  /** The browser's debugger is attached to these tabs. */
  debugged: Set<number>;
  closeLink(): Promise<void>;
}

/** Lets what was started run to its end: nothing here waits for a clock but the timers, which the test moves. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await new Promise((done) => setImmediate(done));
}
async function pass(ms: number): Promise<void> {
  mock.timers.tick(ms);
  await settled();
}

let workers = 0;
/** Starts the worker: `kept`, what the browser had stored before; `values`, what it has or lacks. */
async function startWorker(kept: Partial<FakeChrome['stored']> = {}, more: Record<string, unknown> = {}) {
  const tabs: Tab[] = [OWN_TAB, AGENT_TAB];
  const debugged = new Set<number>();
  const rules = new Map<number, unknown>();
  let port = { sent: [] as Record<string, unknown>[], onMessage: new FakeEvent(), onDisconnect: new FakeEvent() };
  const fake = fakeChrome(
    {
      'runtime.getURL': (path) => `chrome-extension://${ID}/${String(path)}`,
      'runtime.getManifest': () => ({ version: '0.19.0' }),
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
      'declarativeNetRequest.getSessionRules': async () => [...rules.values()],
      'declarativeNetRequest.updateSessionRules': async (change) => {
        const { removeRuleIds = [], addRules = [] } = change as {
          removeRuleIds?: number[];
          addRules?: { id: number }[];
        };
        for (const id of removeRuleIds) rules.delete(id);
        for (const rule of addRules) rules.set(rule.id, rule);
      },
      ...(more as Record<string, () => unknown>),
    },
    { 'runtime.id': ID, ...('sidePanel' in more ? { sidePanel: more.sidePanel } : {}) },
  );
  fake.stored.local = { owners: { [AGENT_TAB.id]: { agent: 'research-bot', groupId: 5 } }, ...kept.local };
  fake.stored.session = { ...kept.session };
  Object.assign(globalThis, { chrome: fake.chrome });
  workers += 1;
  await import(new URL(`../extension/src/background.ts?worker=${workers}`, import.meta.url).href);
  await settled();
  const worker: Worker = {
    ...fake,
    tabs,
    debugged,
    get sent() {
      return port.sent;
    },
    async relay(request) {
      port.onMessage.fire({ id: 1, ...request });
      await settled();
      await pass(100);
    },
    list: (pairings) =>
      worker.relay({ op: 'pairings', port: 9333, list: pairings, osCheck: { on: false, available: true } }),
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

/** The agent's page tries its first change on crm.example.com: the browser blocks it, and the person is asked. */
async function firstChange(worker: Worker): Promise<void> {
  worker.event('webRequest.onErrorOccurred').fire({
    tabId: AGENT_TAB.id,
    method: 'POST',
    url: 'https://crm.example.com/contacts',
    initiator: 'https://crm.example.com',
    error: 'net::ERR_BLOCKED_BY_CLIENT',
  });
  await settled();
  await pass(100);
}

/** The end of the one ask the page shows, which its answer names. */
const endOfAsk = async (worker: Worker): Promise<string> =>
  ((await worker.ask({ kind: 'home' })) as HomeState).asks[0]?.until ?? '';

const events = (worker: Worker, name: string) => worker.sent.filter(({ event }) => event === name);

describe('the background with its home page', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('two live pairings and a first-change ask: the state, the badge, Stop, Allow changes, and who is dropped', async () => {
    const worker = await startWorker();
    await worker.list(PAIRINGS);
    assert.equal(worker.badge(), BADGE_DOT);
    await firstChange(worker);

    const given = (await worker.ask({ kind: 'home' })) as HomeState;
    assert.deepEqual(
      given.working.map(
        (each) => each.kind === 'paired' && [each.agent, each.until, each.sites.map(({ host }) => host)],
      ),
      [
        ['research-bot', inMinutes(60), ['crm.example.com', 'docs.example.com']],
        ['invoice-helper', inMinutes(90), ['bank.example.com']],
      ],
    );
    assert.deepEqual(
      given.asks.map(({ agent, site: host, standing }) => [agent, host, standing]),
      [['research-bot', 'crm.example.com', 'open']],
    );
    assert.equal(worker.badge(), '1');

    // the same messages from anyone else do nothing
    const until = given.asks[0]?.until ?? '';
    const allow = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: true };
    const before = worker.sent.length;
    for (const [who, sender] of Object.entries({
      'a web page': { id: ID, url: 'https://crm.example.com/', frameId: 0, tab: AGENT_TAB },
      'a frame': { id: ID, url: HOME, frameId: 2, tab: OWN_TAB },
      "an agent's tab": { id: ID, url: HOME, frameId: 0, tab: AGENT_TAB },
      'another page of ours': { id: ID, url: HOME.replace('home', 'pair'), frameId: 0, tab: OWN_TAB },
      'another extension': { id: 'another', url: HOME, frameId: 0, tab: OWN_TAB },
    }))
      for (const message of [{ kind: 'home' }, allow, { kind: 'homeStop', pairing: INVOICE }, { kind: 'homeStopAll' }])
        assert.ok(['dropped', null].includes((await worker.ask(message, sender)) as string | null), who);
    worker.debugged.add(OWN_TAB.id);
    assert.equal(await worker.ask(allow, { id: ID, url: HOME, frameId: 0, tab: OWN_TAB }), null, 'a debugged tab');
    worker.debugged.clear();
    assert.equal(worker.sent.length, before);

    // Stop on one ends it alone
    assert.equal(await worker.ask({ kind: 'homeStop', pairing: INVOICE }), 'done');
    assert.deepEqual(events(worker, 'pairEnd'), [{ event: 'pairEnd', id: INVOICE }]);

    // Allow changes asks the relay, as the card does, and lifts that site alone once it answers
    assert.equal(await worker.ask(allow, { id: ID, url: HOME, frameId: 0, tab: OWN_TAB }), 'done');
    assert.deepEqual(events(worker, 'firstWriteConfirm'), [
      { event: 'firstWriteConfirm', pairing: RESEARCH, site: 'crm.example.com' },
    ]);
    const lifted = () =>
      Object.fromEntries(
        (worker.stored.local.grants as { id: string; writeAllowed: string[] }[]).map((each) => [
          each.id,
          each.writeAllowed,
        ]),
      );
    assert.deepEqual(lifted(), { [RESEARCH]: [], [INVOICE]: [] }, 'nothing before the relay answers');
    await worker.relay({ op: 'firstWriteConfirmed', pairing: RESEARCH, site: 'crm.example.com', result: 'confirmed' });
    assert.deepEqual(lifted(), { [RESEARCH]: ['crm.example.com'], [INVOICE]: [] });
    assert.equal(worker.badge(), BADGE_DOT);
    assert.equal(await worker.ask(allow), 'gone', 'a second answer finds nothing to do');
  });

  it('with the check on, an Allow waits for the computer, and a no leaves the site at Read', async () => {
    const worker = await startWorker();
    const list = { op: 'pairings', port: 9333, list: PAIRINGS, osCheck: { on: true, available: true } };
    await worker.relay(list);
    await firstChange(worker);
    const until = await endOfAsk(worker);
    const allow = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: true };
    assert.equal(await worker.ask({ ...allow, until: inMinutes(-1) }), 'gone', 'an ask that is not the one waiting');
    assert.equal(await worker.ask(allow), 'done');
    const standing = async () => ((await worker.ask({ kind: 'home' })) as HomeState).asks.map((ask) => ask.standing);
    assert.deepEqual(await standing(), ['confirming']);
    assert.equal(await worker.ask(allow), 'gone', 'one answer at a time');
    await worker.relay({ op: 'firstWriteConfirmed', pairing: RESEARCH, site: 'crm.example.com', result: 'failed' });
    assert.deepEqual(await standing(), ['failed']);
    assert.equal(worker.badge(), BADGE_DOT);
    assert.equal(await worker.ask({ ...allow, allow: false }), 'gone');
    // the switch asks the relay, and shows what the relay holds until it answers with its list
    assert.equal(await worker.ask({ kind: 'homeCheck', on: false }), 'done');
    assert.deepEqual(events(worker, 'osCheck'), [{ event: 'osCheck', on: false }]);
    const check = async () => ((await worker.ask({ kind: 'home' })) as HomeState).check;
    assert.deepEqual(await check(), { on: true, available: true, asking: true });
    await worker.relay(list);
    assert.deepEqual(await check(), { on: true, available: true, asking: false });
  });

  it('Keep it at Read refuses as the card does, and Forget drops a local name and an agent with a key', async () => {
    const times = { since: inMinutes(-9), lastSeen: inMinutes(-9) };
    const known = { fingerprint: 'P'.repeat(43), key: 'AAAA', name: 'saved-bot', ...times };
    const worker = await startWorker({ local: { knownAgents: [known], localAgents: { 'my-agent': { all: false } } } });
    await worker.list(PAIRINGS);
    await firstChange(worker);
    const until = await endOfAsk(worker);
    const refuse = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: false };
    assert.equal(await worker.ask(refuse), 'done');
    assert.deepEqual(events(worker, 'firstWriteAnswer'), [
      { event: 'firstWriteAnswer', pairing: RESEARCH, site: 'crm.example.com', allow: false, reason: 'refused' },
    ]);
    const { known: list } = (await worker.ask({ kind: 'home' })) as HomeState;
    for (const each of list) {
      const which = each.kind === 'key' ? each.fingerprint : each.name;
      assert.equal(await worker.ask({ kind: 'homeForget', what: each.kind, which }), 'done', which);
      assert.equal(await worker.ask({ kind: 'homeForget', what: each.kind, which }), 'gone', which);
    }
    assert.equal(list.length, 2);
    assert.deepEqual(((await worker.ask({ kind: 'home' })) as HomeState).known, []);
  });

  it('a local agent is at work while it drives a tab, with no pairing to stop', async () => {
    const worker = await startWorker({ local: { localAgents: { 'my-agent': { all: false } } } });
    worker.tabs.push({ id: 8, groupId: 5, windowId: 1, url: 'https://example.com/' });
    worker.stored.local.owners = { 8: { agent: 'my-agent', groupId: 5 } };
    await worker.list([]);
    assert.equal(worker.badge(), '');
    await worker.relay({ op: 'attach', tabId: 8 });
    const working = async () => ((await worker.ask({ kind: 'home' })) as HomeState).working;
    assert.deepEqual(await working(), [{ kind: 'local', agent: 'my-agent', all: false, kept: true }]);
    assert.equal(worker.badge(), BADGE_DOT);
    assert.equal(await worker.ask({ kind: 'homeStopAll' }), 'gone');
    await worker.relay({ op: 'detach', tabId: 8 });
    assert.deepEqual(await working(), []);
    assert.equal(worker.badge(), '');
  });

  it('tells an open page when something changed, and only then', async () => {
    const worker = await startWorker();
    await worker.list(PAIRINGS);
    const at = worker.stored.session.homeAt;
    assert.ok(at !== undefined);
    await worker.list(PAIRINGS);
    assert.equal(worker.stored.session.homeAt, at, 'the same list again is no change');
    await worker.list(PAIRINGS.slice(0, 1));
    assert.notEqual(worker.stored.session.homeAt, at);
  });

  it('the badge is right again after the relay goes away, and after the worker or the browser starts again', async () => {
    const worker = await startWorker();
    await worker.list(PAIRINGS);
    await firstChange(worker);
    assert.equal(worker.badge(), '1');
    // the worker stopped and started: the badge stays until the first list, which finds the ask still open
    const again = await startWorker(structuredClone(worker.stored));
    await pass(100);
    assert.equal(again.badge(), undefined, 'not touched yet');
    await again.list(PAIRINGS);
    assert.equal(again.badge(), '1');
    await again.closeLink();
    assert.equal(again.badge(), '');
    assert.equal(((await again.ask({ kind: 'home' })) as HomeState).link, 'down');
    // the browser started again with no relay: after a wait it says it is not connected, and the badge is empty
    const restarted = await startWorker({ local: structuredClone(worker.stored.local) });
    assert.equal(((await restarted.ask({ kind: 'home' })) as HomeState).link, 'starting');
    await pass(5_000);
    await pass(100);
    assert.equal(((await restarted.ask({ kind: 'home' })) as HomeState).link, 'down');
    assert.equal(restarted.badge(), '');
  });

  it("keeps the browser's name cleaned, gives it to its page alone, and drops it when it is empty", async () => {
    const worker = await startWorker();
    await worker.list([]);
    assert.equal(await worker.ask({ kind: 'homeName', name: ` Work‮ laptop${'!'.repeat(60)}` }), 'done');
    const { browser } = (await worker.ask({ kind: 'home' })) as HomeState;
    assert.equal(browser.typed, `Work laptop${'!'.repeat(29)}`);
    assert.ok(!JSON.stringify(worker.sent).includes('Work laptop'), 'nothing of it goes to the relay');
    assert.equal(await worker.ask({ kind: 'homeName', name: '  ' }), 'done');
    assert.equal(((await worker.ask({ kind: 'home' })) as HomeState).browser.typed, undefined);
  });

  it('a click on the icon opens the side panel, else the tab, which comes to the front when it is open', async () => {
    const opened: unknown[] = [];
    const panel = await startWorker({}, { 'sidePanel.open': async (where: unknown) => opened.push(where) });
    panel.event('action.onClicked').fire({ id: 1, windowId: 4 });
    assert.deepEqual(opened, [{ windowId: 4 }], "in the click's own turn: the browser refuses it later");
    await settled();
    assert.ok(!panel.calls.some(({ name }) => name === 'tabs.create' || name === 'tabs.update'));

    const refusing = await startWorker({}, { 'sidePanel.open': () => Promise.reject(new Error('not here')) });
    const lacking = await startWorker({}, { sidePanel: undefined });
    for (const worker of [refusing, lacking]) {
      Object.assign(globalThis, { chrome: worker.chrome });
      worker.event('action.onClicked').fire({ id: 1, windowId: 4 });
      await settled();
      const front = worker.calls.filter(({ name }) => name === 'tabs.update').map(({ args }) => args);
      assert.deepEqual(front, [[OWN_TAB.id, { active: true }]]);
      // an agent's tab at the page's address is not the person's: a new one opens
      worker.tabs.splice(0, worker.tabs.length, { ...AGENT_TAB, url: HOME });
      worker.event('contextMenus.onClicked').fire({ menuItemId: HOME_ITEM });
      await settled();
      const made = worker.calls.filter(({ name }) => name === 'tabs.create').map(({ args }) => args[0]);
      assert.deepEqual(made, [{ url: HOME, active: true }]);
    }
  });
});
