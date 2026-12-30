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
  hubChangeOf,
  whichOf,
} from '../extension/src/home.ts';
import { LOCAL_HUB } from '../extension/src/hubs.ts';
import { askerId, EVERY_ITEM, HOME_ITEM, menuItems, type PagePrompt } from '../extension/src/pairing.ts';
import { AGENT_TAB, events, HOME, ID, OWN_TAB, PAIR, pass, settled, startWorker, type Worker } from './fake-worker.ts';
import { asking, type Grants, INVOICE, inMinutes, MINUTE, NOW, PAIRINGS, RESEARCH, site, state } from './home-parts.ts';

/** A click on the switch of This computer, the hub of this computer's own agents. */
const turn = (on: boolean) => ({ kind: 'homeHub', hub: LOCAL_HUB, on }) as const;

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

describe('the tools in a folder on the home page (0.28.0)', () => {
  const app = { tool: 'Claude Code', folder: '/w/app' };
  const codex = { tool: 'Codex', folder: '/w/app' };
  const told: Record<string, typeof app> = { 'tabrika-a': app, 'tabrika-b': app, 'codex-a': codex, 'by-name': codex };
  const given = {
    atWork: ['tabrika-a', 'tabrika-b', 'codex-a', 'by-name', 'halted'],
    askers: [app],
    askerOf: (agent: string) => told[agent],
    local: { 'by-name': { all: false }, halted: { all: false } },
    stopped: ['tabrika-b', 'halted'],
  };

  it('an agent at work can be stopped when its name or its tool and folder is allowed, and it is not stopped yet', () => {
    const { working } = state(given);
    assert.deepEqual(
      working.map((each) => each.kind === 'local' && [each.agent, each.kept, each.asker]),
      [
        ['by-name', true, codex],
        ['codex-a', false, codex],
        ['halted', false, undefined],
        ['tabrika-a', true, app],
        ['tabrika-b', false, app],
      ],
    );
  });

  it('are listed with the names allowed before, which say when they were stopped since', () => {
    assert.deepEqual(state(given).known, [
      { kind: 'asker', name: 'Claude Code in app', asker: app },
      { kind: 'local', name: 'by-name', all: false },
      { kind: 'local', name: 'halted', all: false, stopped: true },
    ]);
  });

  it('Stop is for one name, and Forget for the tool in its folder', () => {
    const now = state(given);
    assert.deepEqual(homePlan({ kind: 'homeStopLocal', agent: 'tabrika-a' }, now), [{ stopLocal: 'tabrika-a' }]);
    for (const agent of ['codex-a', 'tabrika-b', 'idle-bot'])
      assert.equal(homePlan({ kind: 'homeStopLocal', agent }, now), 'gone', agent);
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, now), [{ stopLocal: 'by-name' }, { stopLocal: 'tabrika-a' }]);
    const forget = (asker: typeof app) => ({ kind: 'homeForget', what: 'asker', which: askerId(asker) }) as const;
    assert.deepEqual(homePlan(forget(app), now), [{ forgetAsker: askerId(app) }]);
    assert.equal(homePlan(forget(codex), now), 'gone');
    assert.deepEqual(homeMessage(forget(app)), forget(app));
    assert.deepEqual(homeMessage({ kind: 'homeStopLocal', agent: 'a', more: 1 }), {
      kind: 'homeStopLocal',
      agent: 'a',
    });
    assert.equal(homeMessage({ kind: 'homeStopLocal' }), undefined);
    const away = state({ ...given, link: 'down' });
    assert.equal(homePlan({ kind: 'homeStopLocal', agent: 'tabrika-a' }, away), 'down');
    assert.deepEqual(homePlan(forget(app), away), [{ forgetAsker: askerId(app) }], 'the browser keeps it itself');
  });
});

describe('every agent on this computer, on the home page (0.30.0)', () => {
  const app = { tool: 'Claude Code', folder: '/w/app' };
  const given = { atWork: ['tabrika-a', 'halted'], askerOf: () => app, stopped: ['halted'], every: true };

  it('is said only while it is on, and gives each agent at work a Stop, but one stopped already', () => {
    assert.equal('every' in state({ ...given, every: false }), false);
    const { every, working, known } = state(given);
    assert.deepEqual([every, known], [true, []]);
    assert.deepEqual(
      working.map((each) => each.kind === 'local' && [each.agent, each.kept]),
      [
        ['halted', false],
        ['tabrika-a', true],
      ],
    );
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, state(given)), [{ stopLocal: 'tabrika-a' }]);
  });

  it("says whether the person's own tabs come with it, only while it is on (0.32.0)", () => {
    assert.equal('ownTabs' in state(given), false);
    assert.equal('ownTabs' in state({ ...given, every: false, ownTabs: true }), false);
    assert.equal(state({ ...given, ownTabs: true }).ownTabs, true);
    const tabs = (on: boolean) => ({ kind: 'homeOwnTabs', on }) as const;
    for (const link of ['up', 'down'] as const) {
      const [off, on, all] = [{ link }, { link, every: true }, { link, every: true, ownTabs: true }].map((each) =>
        state(each),
      );
      assert.ok(off && on && all);
      assert.deepEqual([homePlan(tabs(true), off), homePlan(tabs(false), off)], ['gone', 'gone'], link);
      assert.deepEqual([homePlan(tabs(true), on), homePlan(tabs(false), on)], [[{ ownTabs: true }], 'gone'], link);
      assert.deepEqual([homePlan(tabs(true), all), homePlan(tabs(false), all)], ['gone', [{ ownTabs: false }]], link);
    }
    assert.deepEqual(homeMessage({ ...tabs(true), more: 1 }), tabs(true));
    for (const on of ['true', 1, undefined]) assert.equal(homeMessage({ kind: 'homeOwnTabs', on }), undefined);
  });

  it('names each agent that sees every tab, with a tab of its own or none, and says so of no other (0.32.0)', () => {
    const { working } = state({ ...given, ownTabs: true, seeing: ['tabrika-z'] });
    assert.deepEqual(
      working.map((each) => each.kind === 'local' && [each.agent, each.all, each.kept]),
      [
        ['halted', false, false],
        ['tabrika-a', false, true],
        ['tabrika-z', true, true],
      ],
    );
    const alone = state({ every: true, ownTabs: true, seeing: ['tabrika-z'] });
    assert.equal(badgeText(alone), BADGE_DOT);
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, alone), [{ stopLocal: 'tabrika-z' }]);
    assert.deepEqual(state({ seeing: ['tabrika-z'], link: 'down' }).working, []);
  });

  it('is switched once each way, the relay there or not, by a message of the page alone', () => {
    for (const link of ['up', 'down', 'starting'] as const) {
      const [on, off] = [state({ link, every: true }), state({ link })];
      assert.deepEqual(homePlan(turn(true), off), [{ every: true }], link);
      assert.deepEqual(homePlan(turn(false), on), [{ every: false }], link);
      assert.equal(homePlan(turn(true), on), 'gone', link);
      assert.equal(homePlan(turn(false), off), 'gone', link);
    }
    assert.deepEqual(homeMessage({ ...turn(true), more: 1 }), turn(true));
    for (const on of ['true', 1, null, undefined]) assert.equal(homeMessage({ ...turn(true), on }), undefined);
  });

  it('is no hub of the relay: in no list, with no devices, and not to be renamed or removed (0.31.0)', () => {
    const given = state({ every: true });
    assert.deepEqual([given.hubs, given.devices], [[], undefined]);
    for (const each of [
      { kind: 'hubRename', hub: LOCAL_HUB, name: 'Mine' },
      { kind: 'hubRemove', hub: LOCAL_HUB },
    ] as const)
      assert.equal(hubChangeOf(each, given), 'gone', each.kind);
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

  it('Stop ends that pairing alone, Stop all each one and each agent of this computer, which must ask again', () => {
    assert.deepEqual(homePlan({ kind: 'homeStop', pairing: INVOICE }, now), [
      { send: { event: 'pairEnd', id: INVOICE } },
    ]);
    const ended = [{ send: { event: 'pairEnd', id: RESEARCH } }, { send: { event: 'pairEnd', id: INVOICE } }];
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, now), ended, 'a name allowed that is not at work is kept');
    const local = { 'my-agent': { all: false }, 'idle-bot': { all: false } };
    const both = state({ pairings: PAIRINGS, atWork: ['my-agent', 'not-kept'], local });
    assert.deepEqual(homePlan({ kind: 'homeStopAll' }, both), [...ended, { stopLocal: 'my-agent' }]);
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

  it('Keep it read-only refuses as the card does, and Forget drops a local name and an agent with a key', async () => {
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
      const which = whichOf(each);
      assert.equal(await worker.ask({ kind: 'homeForget', what: each.kind, which }), 'done', which);
      assert.equal(await worker.ask({ kind: 'homeForget', what: each.kind, which }), 'gone', which);
    }
    assert.equal(list.length, 2);
    assert.deepEqual(((await worker.ask({ kind: 'home' })) as HomeState).known, []);
  });

  it('an agent of this computer is at work while it drives a tab, and Stop all stops it, as its Stop does', async () => {
    const worker = await startWorker({ local: { localAgents: { 'my-agent': { all: false } } } });
    worker.tabs.push({ id: 8, groupId: 5, windowId: 1, url: 'https://example.com/' });
    worker.stored.local.owners = { 8: { agent: 'my-agent', groupId: 5 } };
    await worker.list([]);
    assert.equal(worker.badge(), '');
    await worker.relay({ op: 'attach', tabId: 8 });
    const working = async () => ((await worker.ask({ kind: 'home' })) as HomeState).working;
    assert.deepEqual(await working(), [{ kind: 'local', agent: 'my-agent', all: false, kept: true }]);
    assert.equal(worker.badge(), BADGE_DOT);
    assert.equal(await worker.ask({ kind: 'homeStopAll' }), 'done');
    assert.deepEqual(events(worker, 'forgetLocal'), [{ event: 'forgetLocal', agent: 'my-agent', stop: true }]);
    assert.deepEqual(worker.stored.local.localStopped, ['my-agent']);
    assert.deepEqual(events(worker, 'pairEnd'), []);
    assert.equal(await worker.ask({ kind: 'homeStopAll' }), 'gone');
    await worker.relay({ op: 'detach', tabId: 8 });
    assert.deepEqual(await working(), []);
    assert.equal(worker.badge(), '');
  });

  it('two agents of one folder: Stop is for the one it is on, Forget for both, here and in the menu', async () => {
    const app = { tool: 'Claude Code', folder: '/w/app' };
    const worker = await startWorker({ local: { localAskers: [app] } });
    for (const [id, agent] of [
      [8, 'tabrika-a'],
      [9, 'tabrika-b'],
    ] as const) {
      worker.tabs.push({ id, groupId: 5, windowId: 1, url: 'https://example.com/' });
      worker.stored.local.owners = { ...(worker.stored.local.owners as object), [id]: { agent, groupId: 5 } };
    }
    await worker.list([]);
    const asks = (agent: string, more = {}) =>
      worker.request({ op: 'localAsk', agent, all: false, asker: app, ...more });
    for (const agent of ['tabrika-a', 'tabrika-b']) assert.equal(await asks(agent), true, 'by their folder');
    for (const tabId of [8, 9]) await worker.relay({ op: 'attach', tabId });
    const home = async () => (await worker.ask({ kind: 'home' })) as HomeState;
    const row = (agent: string, kept: boolean) => ({ kind: 'local', agent, all: false, kept, asker: app });
    assert.deepEqual((await home()).working, [row('tabrika-a', true), row('tabrika-b', true)]);

    assert.equal(await worker.ask({ kind: 'homeStopLocal', agent: 'tabrika-a' }), 'done');
    assert.deepEqual(events(worker, 'forgetLocal'), [{ event: 'forgetLocal', agent: 'tabrika-a', stop: true }]);
    assert.deepEqual((await home()).working, [row('tabrika-a', false), row('tabrika-b', true)]);
    assert.equal(await asks('tabrika-b'), true, 'the other goes on');
    assert.equal(await asks('tabrika-a', { ask: false }), false, 'the stopped one is not served');
    assert.equal(await asks('tabrika-a', { ask: false, ending: true }), true, 'it may still end its session');
    const pages = () => worker.tabs.filter(({ url }) => url === PAIR).map(({ id }) => id);
    assert.deepEqual(pages(), []);
    void worker.relay({ id: 77, op: 'localAsk', agent: 'tabrika-a', all: false, asker: app });
    await settled();
    const [page = 0] = pages();
    const from = { id: ID, url: PAIR, frameId: 0, tab: { id: page } };
    assert.equal(await worker.ask({ kind: 'pairAnswer', allow: false }, from), true, 'it opened a page, refused here');
    await settled();
    assert.equal(worker.sent.find(({ id }) => id === 77)?.result, false);
    assert.equal(await asks('tabrika-b'), true, 'which stops no other');
    assert.equal(await worker.ask({ kind: 'homeStopAll' }), 'done');
    assert.deepEqual(events(worker, 'forgetLocal').at(-1), { event: 'forgetLocal', agent: 'tabrika-b', stop: true });
    assert.deepEqual(
      (await home()).known,
      [{ kind: 'asker', name: 'Claude Code in app', asker: app }],
      'still allowed',
    );

    const forget = { kind: 'homeForget', what: 'asker', which: askerId(app) };
    assert.equal(await worker.ask(forget), 'done');
    assert.deepEqual(events(worker, 'forgetAsker'), [{ event: 'forgetAsker', asker: app }]);
    assert.deepEqual([(await home()).known, await worker.ask(forget)], [[], 'gone']);
    assert.equal(await asks('tabrika-c', { ask: false }), false, 'the next one asks');
  });

  it('turned on for every agent of this computer, answers each open ask it covers, and says so to the relay', async () => {
    const worker = await startWorker({ local: { localStopped: ['halted'] } });
    await worker.list([]);
    const ask = (id: number, agent: string, more = {}) =>
      worker.relay({ id, op: 'localAsk', agent, all: false, ...more });
    await ask(71, 'tabrika-a', { asker: { tool: 'Claude Code', folder: '/w/app' } });
    await ask(72, 'some-script');
    await ask(73, 'halted');
    await ask(74, 'tabrika-b', { all: true });
    const answers = () => [71, 72, 73, 74].map((id) => worker.sent.find((each) => each.id === id)?.result);
    const pages = () => worker.tabs.filter(({ url }) => url === PAIR).length;
    assert.deepEqual([answers(), pages()], [[undefined, undefined, undefined, undefined], 4]);

    const has = async () => ((await worker.ask({ kind: 'home' })) as HomeState).every;
    assert.equal(await has(), undefined);
    assert.equal(await worker.ask(turn(true)), 'done');
    await settled();
    assert.deepEqual(answers(), [true, true, undefined, true], 'every one but the stopped one');
    assert.equal(pages(), 4, 'their pages stay');
    assert.deepEqual([await has(), worker.stored.local.localEvery], [true, true]);
    assert.equal(await worker.ask(turn(true)), 'gone');

    await worker.closeLink(); // with no relay there, the switch works all the same
    assert.equal(await worker.ask(turn(false)), 'done');
    assert.deepEqual([await has(), worker.stored.local.localEvery], [undefined, false]);
    for (const { id, url } of [...worker.tabs]) if (url === PAIR) worker.event('tabs.onRemoved').fire(id, {});
  });

  it('turned on for every agent while the page of an ask still opens, answers that ask too', async () => {
    let opens = () => {};
    const open = new Promise<void>((resolve) => {
      opens = resolve;
    });
    const page = { id: 40, groupId: -1, windowId: 1, url: PAIR };
    const worker: Worker = await startWorker(
      {},
      {
        'tabs.create': async () => {
          await open;
          worker.tabs.push(page);
          return page;
        },
      },
    );
    await worker.list([]);
    await worker.relay({ id: 81, op: 'localAsk', agent: 'tabrika-a', all: false });
    assert.equal(await worker.ask(turn(true)), 'done');
    const answer = () => worker.sent.find(({ id }) => id === 81)?.result;
    assert.equal(answer(), undefined, 'no page is there yet to answer');
    opens();
    await settled();
    assert.equal(answer(), true);
    const from = { id: ID, url: PAIR, frameId: 0, tab: { id: page.id } };
    const { state, every } = (await worker.ask({ kind: 'pairPrompt' }, from)) as PagePrompt;
    assert.deepEqual([state, every], ['allowed', 'given-tabs']);
    worker.event('tabs.onRemoved').fire(page.id, {});
  });

  it('offers it no more on the open page of an agent the person stops, whose Allow and Refuse still answer', async () => {
    const [app, other] = [
      { tool: 'Claude Code', folder: '/w/app' },
      { tool: 'Claude Code', folder: '/w/other' },
    ];
    for (const allow of [false, true]) {
      const owners = { [AGENT_TAB.id]: { agent: 'tabrika-a', groupId: AGENT_TAB.groupId } };
      const worker = await startWorker({ local: { owners, localAskers: [app] } });
      await worker.list([]);
      await worker.relay({ op: 'attach', tabId: AGENT_TAB.id });
      await worker.relay({ id: 85, op: 'localAsk', agent: 'tabrika-a', all: false, asker: other });
      const page = worker.tabs.find(({ url }) => url === PAIR)?.id ?? 0;
      const from = { id: ID, url: PAIR, frameId: 0, tab: { id: page } };
      const shows = async () => (await worker.ask({ kind: 'pairPrompt' }, from)) as PagePrompt;
      assert.equal((await shows()).every, 'offered');
      // it goes back to the folder that is allowed, where it has a Stop
      const back = { op: 'localAsk', agent: 'tabrika-a', all: false, ask: false, asker: app };
      assert.equal(await worker.request(back), true);
      assert.equal(await worker.ask({ kind: 'homeStopLocal', agent: 'tabrika-a' }), 'done');
      await settled();
      const { state, every } = await shows();
      assert.deepEqual([state, every], ['local', undefined]);
      const told = worker.calls.findLast(({ name, args }) => name === 'tabs.sendMessage' && args[0] === page);
      const sent = told?.args[1] as { prompt: PagePrompt } | undefined;
      assert.deepEqual([sent?.prompt.state, sent?.prompt.every], ['local', undefined], 'the page is told');
      assert.equal(await worker.ask({ kind: 'pairEvery' }, from), false, 'and its message counts for nothing');
      assert.equal(worker.stored.local.localEvery, false);
      assert.equal(worker.sent.find(({ id }) => id === 85)?.result, undefined);
      assert.equal(await worker.ask({ kind: 'pairAnswer', allow }, from), true);
      await settled();
      assert.equal(worker.sent.find(({ id }) => id === 85)?.result, allow);
      assert.equal((await shows()).state, allow ? 'allowed' : 'refused');
      assert.deepEqual(worker.stored.local.localAskers, allow ? [app, other] : [app]);
    }
  });

  it('allows nobody while whom the person stopped cannot be read, and never every agent by what is kept then', async () => {
    const app = { tool: 'Claude Code', folder: '/w/app' };
    const worker = await startWorker({
      local: {
        localStopped: 'halted',
        localEvery: true,
        localAskers: [app],
        localAgents: { 'by-name': { all: true } },
      },
    });
    const asks = (agent: string) => worker.request({ op: 'localAsk', agent, all: false, ask: false, asker: app });
    const kept = () => [worker.stored.local.localStopped, worker.stored.local.localEvery];
    await worker.list([]);
    for (const agent of ['by-name', 'tabrika-a', 'halted']) assert.equal(await asks(agent), false, agent);
    assert.equal(((await worker.ask({ kind: 'home' })) as HomeState).every, undefined);
    assert.equal(await worker.ask(turn(true)), 'gone', 'it cannot be turned on');
    assert.deepEqual([kept(), events(worker, 'localEvery')], [['halted', true], []], 'and nothing is written or told');

    await worker.relay({ id: 91, op: 'localAsk', agent: 'tabrika-a', all: false });
    const page = worker.tabs.find(({ url }) => url === PAIR)?.id ?? 0;
    const from = { id: ID, url: PAIR, frameId: 0, tab: { id: page } };
    const { state, every } = (await worker.ask({ kind: 'pairPrompt' }, from)) as PagePrompt;
    assert.deepEqual([state, every], ['local', undefined], 'its page does not offer it');
    assert.equal(await worker.ask({ kind: 'pairEvery' }, from), false);
    assert.deepEqual(kept(), ['halted', true]);
    // an Allow starts a new list, with everyone else to be asked
    assert.equal(await worker.ask({ kind: 'pairAnswer', allow: true }, from), true);
    await settled();
    assert.deepEqual(kept(), [[], false]);
    assert.deepEqual([await asks('tabrika-a'), await asks('by-name'), await asks('halted')], [true, false, false]);
    assert.equal(await worker.ask(turn(true)), 'done', 'and then it can be turned on');
  });

  it('offers it no more on a page that was open when that list broke, and its message changes nothing', async () => {
    const worker = await startWorker();
    await worker.list([]);
    await worker.relay({ id: 92, op: 'localAsk', agent: 'tabrika-a', all: false });
    const page = worker.tabs.find(({ url }) => url === PAIR)?.id ?? 0;
    const from = { id: ID, url: PAIR, frameId: 0, tab: { id: page } };
    assert.equal(((await worker.ask({ kind: 'pairPrompt' }, from)) as PagePrompt).every, 'offered');
    worker.stored.local.localStopped = 'halted';
    assert.equal(await worker.ask({ kind: 'pairEvery' }, from), false);
    assert.deepEqual([worker.stored.local.localEvery, worker.stored.local.localStopped], [undefined, 'halted']);
    assert.equal(worker.sent.find(({ id }) => id === 92)?.result, undefined, 'and the ask still waits');
    await settled();
    const { state, every } = (await worker.ask({ kind: 'pairPrompt' }, from)) as PagePrompt;
    assert.deepEqual([state, every], ['local', undefined]);
    worker.event('tabs.onRemoved').fire(page, {});
  });

  it('tells the relay each time the switch for every agent of this computer moves, once that is kept', async () => {
    const worker = await startWorker();
    await worker.list([]);
    for (const on of [true, false]) assert.equal(await worker.ask(turn(on)), 'done');
    assert.deepEqual(events(worker, 'localEvery'), [
      { event: 'localEvery', on: true, tabs: true },
      { event: 'localEvery', on: false },
    ]);
  });

  it("tells it of the person's own tabs apart, and keeps that choice when This computer goes off and on (0.32.0)", async () => {
    const worker = await startWorker({ local: { localEvery: true } });
    await worker.list([]);
    const tabs = (on: boolean) => worker.ask({ kind: 'homeOwnTabs', on });
    const kept = () => [worker.stored.local.localEvery, worker.stored.local.localOwnTabs];
    const page = async () => (await worker.ask({ kind: 'home' })) as HomeState;
    assert.deepEqual([(await page()).every, (await page()).ownTabs], [true, undefined], 'an update gives nothing more');
    assert.equal(await tabs(true), 'done');
    assert.deepEqual([kept(), (await page()).ownTabs], [[true, true], true]);
    assert.equal(await tabs(false), 'done');
    assert.equal(await worker.ask(turn(false)), 'done');
    assert.equal(await tabs(true), 'gone', 'a part of This computer, which is off');
    assert.equal(await worker.ask(turn(true)), 'done');
    assert.deepEqual([kept(), (await page()).ownTabs], [[true, false], undefined]);
    assert.deepEqual(events(worker, 'localEvery'), [
      { event: 'localEvery', on: true, tabs: true },
      { event: 'localEvery', on: false, tabs: true },
      { event: 'localEvery', on: false },
      { event: 'localEvery', on: true },
    ]);
  });

  describe('a new install (0.31.0)', () => {
    const installed = (worker: Worker, reason = 'install'): Promise<void> => {
      worker.event('runtime.onInstalled').fire({ reason });
      return settled();
    };
    const asks = (worker: Worker, all = false) =>
      worker.request({ op: 'localAsk', agent: 'tabrika-a', all, ask: false });
    const every = async (worker: Worker) => ((await worker.ask({ kind: 'home' })) as HomeState).every;
    const item = (worker: Worker) =>
      worker.calls.findLast(
        ({ name, args }) => name === 'contextMenus.create' && (args[0] as { id: string }).id === EVERY_ITEM,
      );

    it('allows every agent of this computer, with no page, shows it, and switches off as ever', async () => {
      const worker = await startWorker();
      await worker.list([]);
      assert.deepEqual([await every(worker), await asks(worker), item(worker)], [undefined, false, undefined]);
      await installed(worker);
      assert.deepEqual([worker.stored.local.localEvery, worker.stored.local.localOwnTabs], [true, true]);
      assert.deepEqual([await every(worker), await asks(worker), await asks(worker, true)], [true, true, true]);
      assert.ok(item(worker), 'the menu can switch it off');
      assert.deepEqual(events(worker, 'localEvery'), [], 'the relay refused nobody there yet');
      assert.equal(await worker.ask(turn(false)), 'done');
      assert.deepEqual([worker.stored.local.localEvery, await asks(worker)], [false, false]);
      await installed(worker);
      assert.equal(worker.stored.local.localEvery, false, 'and a choice made comes before any later word of it');
    });

    it('an update, a new version of the browser or no word at all leaves what is there: off for who never chose', async () => {
      for (const kept of [{}, { localEvery: false }, { localEvery: true }]) {
        const worker = await startWorker({ local: kept });
        await worker.list([]);
        for (const reason of ['update', 'chrome_update', 'shared_module_update']) await installed(worker, reason);
        const { localEvery } = worker.stored.local;
        assert.deepEqual([localEvery, await every(worker)], [kept.localEvery, kept.localEvery || undefined]);
        assert.equal(await asks(worker), kept.localEvery === true);
        assert.deepEqual([await asks(worker, true), worker.stored.local.localOwnTabs], [false, undefined]);
      }
    });

    it('changes nothing where anything of these agents is kept already, whatever it is', async () => {
      const app = { tool: 'Codex', folder: '/w/app' };
      for (const kept of [
        { localEvery: false },
        { localEvery: 'true' },
        { localAgents: {} },
        { localAskers: [app] },
        { localStopped: [] },
        { localStopped: 'halted' },
      ]) {
        const worker = await startWorker({ local: kept });
        await worker.list([]);
        await installed(worker);
        const now = Object.entries(worker.stored.local).filter(([key]) => key.startsWith('local'));
        assert.deepEqual(Object.fromEntries(now), kept);
        assert.deepEqual([await every(worker), await asks(worker)], [undefined, false], JSON.stringify(kept));
      }
    });

    it('loses and refuses no agent that asks before it is kept', async () => {
      const worker = await startWorker();
      await worker.list([]);
      const pages = () => worker.tabs.filter(({ url }) => url === PAIR).length;
      const answer = (id: number) => worker.sent.find((each) => each.id === id)?.result;
      // its page is open when the browser says that this is a new install
      await worker.relay({ id: 61, op: 'localAsk', agent: 'tabrika-a', all: false });
      assert.deepEqual([answer(61), pages()], [undefined, 1]);
      // and this one asks at that very moment
      worker.event('runtime.onInstalled').fire({ reason: 'install' });
      await worker.relay({ id: 62, op: 'localAsk', agent: 'tabrika-b', all: false });
      assert.deepEqual([answer(61), answer(62), pages()], [true, true, 1]);
    });

    it('goes on asking when it cannot be kept', async () => {
      const warned = mock.method(console, 'warn', () => {});
      const worker = await startWorker();
      await worker.list([]);
      const { local } = (
        globalThis as unknown as { chrome: { storage: { local: { set(items: object): Promise<void> } } } }
      ).chrome.storage;
      const failing = mock.method(local, 'set', async () => Promise.reject(new Error('no room')));
      await installed(worker);
      failing.mock.restore();
      assert.ok(warned.mock.calls.some(({ arguments: said }) => /new install/.test(String(said[0]))));
      assert.deepEqual([await every(worker), await asks(worker)], [undefined, false]);
    });
  });

  it('tells the relay which names are stopped when it connects, and nothing when none is', async () => {
    const stopped = await startWorker({ local: { localStopped: ['tabrika-a', 'not a name', 3] } });
    assert.deepEqual(events(stopped, 'hello')[0]?.stopped, ['tabrika-a']);
    assert.ok(!('stopped' in (events(await startWorker(), 'hello')[0] ?? {})));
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
