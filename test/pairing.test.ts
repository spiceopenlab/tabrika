import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Keys, Logic, Shown } from '../extension/page/logic.d.ts';
import { LOCAL_ADDRESSES } from '../extension/src/grant-rules.ts';
import * as keysCode from '../extension/src/known-agents.ts';
import { type AgentStore, type KnownAgent, lookAlike, lookup, nameFree, save } from '../extension/src/known-agents.ts';
import * as pageCode from '../extension/src/pairing.ts';
import {
  ACCESS_ITEM,
  ARM_MS,
  askerId,
  askersIn,
  askText,
  CONSENT_PAGE,
  cardAllowed,
  cardFor,
  changeText,
  choose,
  defaultName,
  EMPTY_ITEM,
  EVERY_ITEM,
  endedBy,
  endItems,
  firstChoice,
  forgotAsker,
  forgotBy,
  forgotKey,
  fromConsentPage,
  type GrantAsk,
  type GrantChoice,
  grantFrom,
  keepsSending,
  lengthMenu,
  localAgentsIn,
  localAllowed,
  meetingPointSwap,
  menuItems,
  narrow,
  newInstallId,
  offersDifferent,
  onAllow,
  onCancel,
  onCode,
  onDifferent,
  onEvery,
  onOwnNetwork,
  onRefuse,
  ownPageTab,
  PAGE_FINAL,
  type PageModel,
  type PagePrompt,
  type PageShown,
  pageState,
  pageView,
  pairingLinkIn,
  remoteFragment,
  remoteLinkText,
  sinceText,
  swappedLink,
  TOO_MANY,
  takesCode,
  typedCode,
  type Vouched,
  vouchedPrompt,
  whenText,
} from '../extension/src/pairing.ts';
import type { PairCard, PairPrompt } from '../extension/src/protocol.ts';
import { type PairIo, pair, parsePairArgs, readTokenFile, tokenFileProblem } from '../src/cli/pair.ts';
import {
  CLAIM_MS,
  CODE_MS,
  MAX_WAITING,
  type Pairing,
  PairingError,
  Pairings,
  parseDuration,
} from '../src/relay/pairing.ts';
import { startRelay } from './helpers.ts';

const INSTALL = 'A'.repeat(22);
const OTHER = 'B'.repeat(22);
const HOUR = 3_600_000;
/** The page before the extension said anything. */
const PAGE_START_MODEL: PageModel = pageCode.PAGE_START;

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-pairing-'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** The sites a stored pairing names: a pairing without any ends at load since 0.11.0. */
const SITES = [{ host: 'example.com', write: false }];

/** A store on a clock the test moves. */
function store(file = join(folder, 'pairings.json')) {
  const clock = { now: Date.parse('2026-12-17T12:00:00Z') };
  return { clock, pairings: new Pairings(file, () => clock.now), file };
}

describe('the pairing store', () => {
  it('answers a link once: the first answer wins and later ones show used', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    assert.equal(pairings.prompt(pairing.id, code).state, 'ask');
    assert.equal(pairings.prompt(pairing.id, 'x'.repeat(43)).state, 'unknown');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Chrome').state, 'allowed');
    assert.equal(pairings.answer(pairing.id, code, true, OTHER, 'Edge').state, 'used');
    assert.equal(pairings.answer(pairing.id, code, false, INSTALL, 'Chrome').state, 'used');
    assert.equal(pairings.claimView(pairing.id, claim)?.browser, 'Chrome');
    assert.equal(pairings.allowed(OTHER).length, 0);
  });

  it('gives the token to the claim alone, until its ack', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined, 'no token before Allow');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    assert.equal(pairings.claimView(pairing.id, 'y'.repeat(43)), undefined);
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(pairings.claimView(pairing.id, claim)?.token, token, 'a lost reply loses nothing');
    assert.equal(pairings.byToken(token)?.id, pairing.id);
    assert.ok(pairings.ack(pairing.id, claim));
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined);
    assert.equal(pairings.byToken(token)?.id, pairing.id, 'the token keeps working');
  });

  it('expires a link nobody answered in 10 minutes, without a token', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    clock.now += CODE_MS;
    assert.deepEqual(
      pairings.sweep().map(({ id }) => id),
      [pairing.id],
    );
    assert.equal(pairings.prompt(pairing.id, code).state, 'expired');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Chrome').state, 'expired');
    assert.equal(pairings.claimView(pairing.id, claim)?.state, 'expired');
    assert.equal(pairings.claimView(pairing.id, claim)?.token, undefined);
  });

  it('ends an allowed pairing whose asker never took its token, 10 minutes after Allow', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent');
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    clock.now += CLAIM_MS;
    pairings.sweep();
    assert.equal(pairings.claimView(pairing.id, claim)?.state, 'ended');
    assert.equal(pairings.byToken(token), undefined);
  });

  it('lapses a pairing at its time, and refuses lengths past 7 days', () => {
    const { pairings, clock } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', 2 * HOUR);
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    clock.now += 2 * HOUR - 1;
    assert.equal(pairings.sweep().length, 0);
    clock.now += 1;
    assert.equal(pairings.sweep()[0]?.why, 'its time ran out');
    assert.equal(pairings.byToken(token), undefined);
    assert.throws(() => pairings.ask('other', 8 * 24 * HOUR), PairingError);
    assert.throws(() => pairings.ask('other', 1000), PairingError);
  });

  it('reports a lapse to the relay whichever read notices it first', () => {
    const clock = { now: Date.parse('2026-12-17T12:00:00Z') };
    const ended: Pairing[] = [];
    const pairings = new Pairings(
      join(folder, 'pairings.json'),
      () => clock.now,
      (pairing) => ended.push(pairing),
    );
    const { pairing, code, claim } = pairings.ask('my-agent', HOUR);
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome');
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    clock.now += HOUR;
    assert.equal(pairings.byToken(token), undefined);
    assert.deepEqual(
      ended.map(({ id, why }) => [id, why]),
      [[pairing.id, 'its time ran out']],
    );
    assert.equal(pairings.sweep().length, 0, 'told once');
    assert.equal(ended.length, 1);
  });

  it('holds one pairing per name and at most 5 waiting', () => {
    const { pairings } = store();
    pairings.ask('my-agent');
    assert.throws(() => pairings.ask('my-agent'), { status: 409 });
    for (let at = 1; at < MAX_WAITING; at++) pairings.ask(`agent${at}`);
    assert.throws(() => pairings.ask('one-more'), { status: 409 });
  });

  it('keeps pairings across a restart with their times, and no code, claim or token in clear', () => {
    const { pairings, file } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', undefined, undefined, SITES); // a stored pairing names its sites since 0.11.0
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome', { sites: SITES, forMs: pairing.forMs });
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    pairings.ack(pairing.id, claim);
    const kept = readFileSync(file, 'utf8');
    for (const secret of [code, claim, token]) assert.ok(!kept.includes(secret));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const again = new Pairings(file, () => Date.parse('2026-12-17T12:30:00Z'));
    const live = again.byToken(token);
    assert.equal(live?.install, INSTALL);
    assert.equal(live?.until, pairing.until);
  });

  it('ends at a restart an allowed pairing whose token was never taken: it lived in memory only', () => {
    const { pairings, file } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', undefined, undefined, SITES);
    pairings.answer(pairing.id, code, true, INSTALL, 'Chrome', { sites: SITES, forMs: pairing.forMs });
    const token = pairings.claimView(pairing.id, claim)?.token ?? '';
    const again = new Pairings(file, () => Date.parse('2026-12-17T12:30:00Z'));
    assert.equal(again.byToken(token), undefined);
    assert.equal(again.claimView(pairing.id, claim)?.state, 'ended');
  });

  it('ends a pairing allowed in another browser than the asker expected', () => {
    const { pairings } = store();
    const { pairing, code, claim } = pairings.ask('my-agent', undefined, 'edge');
    assert.equal(pairings.answer(pairing.id, code, true, INSTALL, 'Google Chrome (someone)').state, 'refused');
    const view = pairings.claimView(pairing.id, claim);
    assert.equal(view?.state, 'ended');
    assert.equal(view?.token, undefined);
    assert.match(view?.why ?? '', /Google Chrome \(someone\), not in the expected edge/);
  });

  it('reads durations', () => {
    assert.equal(parseDuration('8h'), 8 * HOUR);
    assert.equal(parseDuration('90m'), 90 * 60_000);
    assert.equal(parseDuration('2d'), 48 * HOUR);
    assert.equal(parseDuration('8 hours'), undefined);
  });
});

describe("the extension's link check and menu", () => {
  const id = 'I'.repeat(22);
  const code = 'c'.repeat(43);
  const link = `http://127.0.0.1:9340/pair/${id}#${code}`;
  const check = { url: link, port: 9340, agentTab: false, attached: false };

  it('raises a pairing link only in a tab of the person that no debugger drives', () => {
    assert.deepEqual(pairingLinkIn(check), { id, code });
    assert.deepEqual(pairingLinkIn({ ...check, url: `http://localhost:9340/pair/${id}#${code}` }), { id, code });
    assert.equal(pairingLinkIn({ ...check, agentTab: true }), undefined);
    assert.equal(pairingLinkIn({ ...check, attached: true }), undefined);
    assert.equal(pairingLinkIn({ ...check, port: 9339 }), undefined, 'another relay');
    assert.equal(pairingLinkIn({ ...check, port: undefined }), undefined, 'before the relay said its port');
    assert.equal(pairingLinkIn({ ...check, url: `http://127.0.0.1:9340/pair/${id}` }), undefined, 'no code');
    assert.equal(pairingLinkIn({ ...check, url: `https://evil.example/pair/${id}#${code}` }), undefined);
    assert.equal(pairingLinkIn({ ...check, url: `http://127.0.0.1:9340/pair/${id}?x=1#${code}` }), undefined);
  });

  it('gives one End item per pairing, soonest first, naming its sites, its end and the tabs it closes (J2-menu)', () => {
    const now = new Date(2026, 11, 17, 9, 0);
    const today = new Date(2026, 11, 17, 18, 30).toISOString();
    const friday = new Date(2026, 11, 18, 8, 0).toISOString();
    const sites = [
      { host: 'mail.example.com', write: false },
      { host: 'crm.example.com', write: true },
    ];
    const items = endItems(
      [
        { id: 'F'.repeat(22), agent: 'my-agent', until: friday, sites },
        { id: 'T'.repeat(22), agent: 'helper', until: today, sites: [{ host: 'wiki.example.com', write: false }] },
        { id: 'O'.repeat(22), agent: 'older', until: friday },
      ],
      now,
      { ['F'.repeat(22)]: 2, ['T'.repeat(22)]: 1 },
    );
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        `End helper: wiki.example.com (read) · until ${whenText(today, now)} · closes 1 tab`,
        `End my-agent: crm.example.com (change), mail.example.com (read) · until ${whenText(friday, now)} · closes 2 tabs`,
        `End older · until ${whenText(friday, now)} · closes 0 tabs`,
      ],
    );
    assert.equal(whenText(today, now), '18:30');
    assert.match(whenText(friday, now), /^\S+ 08:00$/);
    assert.equal(endedBy(items[1]?.id ?? ''), 'F'.repeat(22));
    assert.equal(endedBy('something-else'), undefined);
    assert.deepEqual(endItems([], now), []);
  });

  it("puts End items under one parent past Chrome's limit of 6", () => {
    const list = Array.from({ length: 7 }, (_, at) => ({
      id: String(at).repeat(22),
      agent: `a${at}`,
      until: new Date().toISOString(),
    }));
    const items = endItems(list);
    assert.equal(items.length, 8);
    assert.equal(items.filter((item) => item.parentId === undefined).length, 1);
    assert.equal(endedBy(items[0]?.id ?? ''), undefined, 'the parent ends nothing');
  });

  it('makes 128-bit install ids', () => {
    const made = newInstallId((bytes) => bytes.fill(255));
    assert.match(made, /^[A-Za-z0-9_-]{22}$/);
  });

  it('writes the ask with no product name, whatever the agent and the length', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const ends = [undefined, new Date(2026, 11, 19, 17, 0).toISOString(), new Date(2026, 11, 26, 8, 0).toISOString()];
    for (const agent of ['my-agent', 'claude-1', 'A']) {
      for (const until of ends) {
        const text = askText(agent, until, now);
        const end = until === undefined ? 'its end' : whenText(until, now);
        assert.ok(text.startsWith(`If you allow it, ${agent} can do in this profile what you can`));
        assert.ok(text.includes(`until ${end}`));
        // a name would be a capitalised word: past the agent's name and the time, only the sentences' first words
        const names =
          text
            .split(agent)
            .join('')
            .split(end)
            .join('')
            .match(/\b[A-Z][A-Za-z]*\b/g) ?? [];
        assert.deepEqual([...new Set(names)].sort(), ['If', 'It', 'What'], 'it names nothing but the agent');
      }
    }
  });

  it('lists a Forget item per local agent the person allowed, after the End items, and reads a click on one', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const until = new Date(2026, 11, 19, 17, 0).toISOString();
    const items = menuItems(
      [{ id: 'P'.repeat(22), agent: 'helper', until }],
      { 'claude-1': { all: true }, 'b-agent': { all: false } },
      now,
    );
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        `End helper · until ${whenText(until, now)} · closes 0 tabs`,
        'Forget b-agent: it asks again before it uses this browser',
        'Forget claude-1 (all tabs): it asks again before it uses this browser',
      ],
    );
    assert.equal(forgotBy(items[1]?.id ?? ''), 'b-agent');
    assert.equal(forgotBy(items[0]?.id ?? ''), undefined, 'an End item forgets nothing');
    assert.equal(endedBy(items[1]?.id ?? ''), undefined, 'a Forget item ends nothing');
  });

  it('says no agent is paired, greyed, when none is (J2-menu-empty)', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    assert.deepEqual(menuItems([], {}, now), [{ id: EMPTY_ITEM, title: 'No agent is paired', enabled: false }]);
    const withLocal = menuItems([], { 'claude-1': { all: false } }, now);
    assert.deepEqual(
      withLocal.map(({ title }) => title),
      ['No agent is paired', 'Forget claude-1: it asks again before it uses this browser'],
    );
    const item = withLocal[0];
    assert.equal(endedBy(item?.id ?? ''), undefined);
    assert.equal(forgotBy(item?.id ?? ''), undefined);
  });

  it('puts the site access item first while Tabrika lacks site access On all sites (J1-no-access)', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const until = new Date(2026, 11, 19, 17, 0).toISOString();
    const items = menuItems([{ id: 'P'.repeat(22), agent: 'helper', until }], {}, now, { noAccess: true });
    assert.deepEqual(items[0], { id: ACCESS_ITEM, title: 'Tabrika needs site access On all sites: open its settings' });
    // what the consent page tells the person to choose is the item's start
    const page = pageView({ shown: 'no-access' }, now);
    assert.ok(page.lead?.includes('"Tabrika needs site access On all sites"'));
    assert.ok(items[0]?.title.startsWith('Tabrika needs site access On all sites'));
    assert.equal(menuItems([], {}, now, { noAccess: false })[0]?.id, EMPTY_ITEM);
  });

  it('shows each host of a pairing whole in the End menu, never cut (J2)', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const until = new Date(2026, 11, 19, 12, 15).toISOString();
    const host = 'team-dashboards.reports.analytics.example.co.uk';
    const [item] = endItems(
      [
        {
          id: 'R'.repeat(22),
          agent: 'reporter',
          until,
          sites: [
            { host, write: false },
            { host: 'crm.example.com', write: true },
          ],
        },
      ],
      now,
      { ['R'.repeat(22)]: 3 },
    );
    assert.equal(
      item?.title,
      `End reporter: crm.example.com (change), ${host} (read) · until ${whenText(until, now)} · closes 3 tabs`,
    );
    assert.ok(!item?.title.includes('…'), 'no host is cut');
  });

  it("keeps the menu within Chrome's limit of 6 at the top, each kind under a parent of its own when it must", () => {
    const pairings = (count: number) =>
      Array.from({ length: count }, (_, at) => ({ id: String(at).repeat(22), agent: `a${at}`, until: '' }));
    const local = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`l${at}`, { all: false }]));
    for (const [ends, forgets, noAccess] of [
      [3, 3, false],
      [5, 4, false],
      [2, 8, false],
      [7, 0, false],
      [8, 9, false],
      [0, 6, false],
      [5, 0, true],
      [3, 3, true],
      [0, 5, true],
    ] as const) {
      const items = menuItems(pairings(ends), local(forgets), new Date(), { noAccess });
      const top = items.filter((item) => item.parentId === undefined);
      assert.ok(top.length <= 6, `${ends} End and ${forgets} Forget items${noAccess ? ', no site access' : ''}`);
      assert.equal(items.filter((item) => endedBy(item.id) !== undefined).length, ends);
      assert.equal(items.filter((item) => forgotBy(item.id) !== undefined).length, forgets);
      for (const parent of top.filter((item) => items.some((each) => each.parentId === item.id))) {
        assert.equal(endedBy(parent.id) ?? forgotBy(parent.id), undefined, 'a parent ends and forgets nothing');
      }
    }
  });

  it('shows the next step after a click on the consent page, and ignores only the state the click was sent from', () => {
    // The page runs this rule through pageState, which keeps `sending` only while it holds.
    const page = { keepsSending };
    assert.equal(page.keepsSending('ask', 'ask'), true, 'the ask again: the Allow is still on its way');
    assert.equal(page.keepsSending('ask', 'allowed'), false, 'how it ended shows');
    assert.equal(page.keepsSending('known', 'known'), true, "a card's Allow on its way");
    assert.equal(page.keepsSending('known', 'answer-refused'), false);
    assert.equal(page.keepsSending('name-clash', 'new'), false, 'the new card after "This is a different agent"');
    assert.equal(page.keepsSending('local', 'allowed'), false);
    assert.equal(page.keepsSending(undefined, 'ask'), false, 'nothing was sent');
  });

  it('reads the local agents kept in storage, and whether a name is allowed, with every tab or not', () => {
    const kept = localAgentsIn({
      'claude-1': { all: true },
      helper: { all: 'yes' },
      'not a name': { all: true },
      constructor: { all: true },
      other: 3,
    });
    assert.deepEqual(kept, { 'claude-1': { all: true }, helper: { all: false } });
    assert.deepEqual(localAgentsIn(undefined), {});
    assert.equal(localAllowed(kept, 'claude-1', true), true);
    assert.equal(localAllowed(kept, 'helper', false), true);
    assert.equal(localAllowed(kept, 'helper', true), false, 'all tabs asks once more');
    assert.equal(localAllowed(kept, 'toString', false), false);
    assert.equal(localAllowed(kept, 'new-one', false), false);
  });

  it('reads the tools and folders kept in storage, each once, and nothing that is neither (0.28.0)', () => {
    const app = { tool: 'Claude Code', folder: '/w/app' };
    const codex = { tool: 'Codex', folder: '/w/app' };
    const stored = [
      app,
      { ...codex, more: 1 },
      null,
      'x',
      { tool: 'Other', folder: '/w' },
      { ...app },
      { folder: '/w' },
    ];
    assert.deepEqual(askersIn(stored), [app, codex]);
    for (const other of [undefined, null, {}, 'x']) assert.deepEqual(askersIn(other), []);
  });

  it('gives each tool in a folder a Forget in the menu, with its path when two folders have one name', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const askers = [
      { tool: 'Codex', folder: '/w/app' },
      { tool: 'Claude Code', folder: '/w/two/app' },
      { tool: 'Claude Code', folder: '/w/one/app' },
      { tool: 'Claude Code', folder: '/w/a\u202eb' },
    ];
    const items = menuItems([], { 'claude-1': { all: false } }, now, { askers }).slice(1);
    assert.deepEqual(
      items.map(({ title }) => title.replace(': it asks again before it uses this browser', '')),
      [
        'Forget Claude Code in app (/w/one/app)',
        'Forget Claude Code in app (/w/two/app)',
        'Forget Claude Code in a[U+202E]b',
        'Forget Codex in app',
        'Forget claude-1',
      ].sort((a, b) => (a === 'Forget claude-1' ? 1 : b === 'Forget claude-1' ? -1 : a < b ? -1 : 1)),
    );
    const ids = items.map(({ id }) => forgotAsker(id));
    assert.deepEqual(new Set(ids), new Set([...askers.map(askerId), undefined]));
    assert.deepEqual([forgotBy(items[0]?.id ?? ''), forgotKey(items[0]?.id ?? '')], [undefined, undefined]);
    assert.equal(forgotBy(items.at(-1)?.id ?? ''), 'claude-1');
    const many = Array.from({ length: 12 }, (_, n) => ({ tool: 'Codex', folder: `/w/${n}` }));
    const crowded = menuItems([], {}, now, { askers: many });
    assert.ok(crowded.filter(({ parentId }) => parentId === undefined).length <= 6);
    assert.equal(crowded.filter(({ id }) => forgotAsker(id) !== undefined).length, 12);
  });
});

describe('the grant page', () => {
  const MINUTE = 60_000;
  const link = 'L'.repeat(22);
  /** AT5's ask: crm.example.com Write, mail.example.com Read, 1 hour; and docs.example.com Read for J1-lowered. */
  const ask: GrantAsk = {
    sites: [
      { host: 'crm.example.com', write: true },
      { host: 'docs.example.com', write: false },
      { host: 'mail.example.com', write: false },
    ],
    askedForMs: HOUR,
  };
  /** The page's prompt for that ask; a field given as undefined is left out. */
  const prompt = (more: { [K in keyof PairPrompt]?: PairPrompt[K] | undefined } = {}): PairPrompt => {
    const made = {
      tabId: 7,
      link,
      state: 'ask',
      agent: 'my-agent',
      browser: 'Chrome (someone@example.com)',
      sites: [...ask.sites],
      askedForMs: HOUR,
      ...more,
    };
    return Object.fromEntries(Object.entries(made).filter(([, value]) => value !== undefined)) as unknown as PairPrompt;
  };
  const asking = (): PageModel => pageState(prompt());

  it('reads a remote link with its sites part as it stands, and one of the older form without it (AT3)', () => {
    const host = 'tabrika.example.com';
    const code = 'c'.repeat(43);
    const sites = 'w:crm.example.com,r:mail.example.com';
    const url = remoteLinkText({ id: link, code, agent: 'my-agent', forMs: HOUR, sites }, host);
    assert.equal(url, `https://${host}/pair/${link}#${code}.my-agent.3600.w:crm.example.com,r:mail.example.com`);
    assert.deepEqual(remoteFragment(url.split('#')[1] ?? ''), { code, agent: 'my-agent', forMs: HOUR, sites });
    const check = { url, port: 9340, agentTab: false, attached: false, hubs: [host] };
    assert.deepEqual(pairingLinkIn(check)?.remote, { agent: 'my-agent', forMs: HOUR, host, sites });
    const older = remoteLinkText({ id: link, code, agent: 'my-agent', forMs: HOUR }, host);
    assert.equal(older, `https://${host}/pair/${link}#${code}.my-agent.3600`);
    assert.deepEqual(pairingLinkIn({ ...check, url: older })?.remote, { agent: 'my-agent', forMs: HOUR, host });
    const local = 'r:192.168.1.10,w:[fd00::1],r:nas';
    const localUrl = remoteLinkText({ id: link, code, agent: 'my-agent', forMs: HOUR, sites: local }, host);
    // as the browser gives the tab's address back
    assert.equal(pairingLinkIn({ ...check, url: new URL(localUrl).href })?.remote?.sites, local, 'an IPv6 address too');
    assert.equal(remoteFragment(`${code}.my-agent.3600.`), undefined, 'an empty sites part');
    assert.equal(remoteFragment(`${code}.my-agent.3600.w:a b.example`), undefined, 'a space');
    assert.equal(remoteFragment(`${code}.my-agent.3600.${'r:a.example,'.repeat(200)}`), undefined, 'too long');
  });

  it('shows a link that names no sites as no-sites, with nothing to allow (AT3)', () => {
    const model = pageState(prompt({ state: 'no-sites', sites: undefined }));
    assert.equal(model.shown, 'no-sites');
    const view = pageView(model);
    assert.equal(view.title, 'This link does not say which sites the agent needs. Ask the agent for a new link.');
    assert.equal(view.allow, undefined);
    assert.equal(view.choice, undefined);
    assert.equal(onAllow(model).send, undefined, 'nothing is paired');
    assert.equal(onRefuse(model).send, undefined);
  });

  it('gives nothing to send when every site is off, so Allow is off (AT6)', () => {
    let model = asking();
    for (const { host } of ask.sites) model = choose(model, { kind: 'access', host, access: 'off' });
    assert.equal(narrow(ask, model.choice as GrantChoice), undefined);
    const view = pageView(model);
    assert.equal(view.allowOff, true);
    assert.equal(view.hint, 'Turn on at least one site, or Refuse');
    assert.equal(view.choice?.changed, "You changed the agent's ask: 3 sites off");
    assert.equal(view.choice?.summary, undefined, 'nothing to say beside Allow');
    const step = onAllow(model);
    assert.equal(step.send, undefined);
    assert.equal(step.model.shown, 'ask');
  });

  it('never gives Write on a site asked Read, nor a site not asked, whatever the picks (AT6)', () => {
    const hosts = [...ask.sites.map(({ host }) => host), 'evil.example.com', 'app.crm.example.com'];
    const lengths = [...lengthMenu(HOUR).map(({ ms }) => ms), 1_234_567];
    let given = 0;
    for (let picks = 0; picks < 4 ** hosts.length; picks += 1) {
      const sites = hosts.map((host, at) => {
        const pick = Math.floor(picks / 4 ** at) % 4;
        return { host, kept: pick % 2 === 1, write: pick >= 2 };
      });
      for (const forMs of lengths) {
        const grant = narrow(ask, { sites, forMs });
        if (grant === undefined) continue;
        given += 1;
        for (const site of grant.sites) {
          const asked = ask.sites.find(({ host }) => host === site.host);
          assert.ok(asked !== undefined, `${site.host} was not asked`);
          assert.ok(asked.write || !site.write, `Write on ${site.host}, asked Read`);
        }
        assert.ok(lengths.slice(0, -1).includes(grant.forMs), 'a length on the menu');
      }
    }
    assert.ok(given > 0);
    // the page's own changes: a Read site has no Change to pick, a host not asked and a length off the menu do nothing
    let model = asking();
    model = choose(model, { kind: 'access', host: 'mail.example.com', access: 'change' });
    model = choose(model, { kind: 'access', host: 'evil.example.com', access: 'read' });
    model = choose(model, { kind: 'length', forMs: 1_234_567 });
    assert.deepEqual(model, asking());
    assert.deepEqual(onAllow(model).send, {
      kind: 'pairAnswer',
      allow: true,
      grant: { sites: ask.sites, forMs: HOUR },
    });
  });

  it("keeps any length on the menu, longer than asked included, and adds the agent's own (AT6)", () => {
    assert.deepEqual(
      lengthMenu(HOUR).map(({ text }) => text),
      ['15 minutes', '1 hour (asked)', '8 hours', '1 day', '7 days'],
    );
    assert.deepEqual(
      lengthMenu(90 * MINUTE).map(({ text }) => text),
      ['15 minutes', '1 hour', '90 minutes (asked)', '8 hours', '1 day', '7 days'],
    );
    assert.equal(lengthMenu(2 * 86_400_000).find(({ asked }) => asked)?.text, '2 days (asked)');
    assert.equal(firstChoice({ ...ask, askedForMs: 90 * MINUTE }).forMs, 90 * MINUTE, 'preselected');
    for (const forMs of [15 * MINUTE, HOUR, 8 * HOUR, 24 * HOUR, 7 * 24 * HOUR]) {
      let model = asking();
      model = choose(model, { kind: 'length', forMs });
      assert.equal(narrow(ask, model.choice as GrantChoice)?.forMs, forMs);
    }
    assert.equal(firstChoice({ sites: ask.sites }).forMs, HOUR, 'an ask of an older relay names no length');
  });

  it("says what changed from the agent's ask, and Allow sends the sites and length kept (J1-lowered, AT5)", () => {
    let model = asking();
    const first = pageView(model);
    assert.equal(first.title, 'my-agent wants to use your browser');
    assert.equal(first.choice?.changed, undefined, 'nothing changed yet');
    assert.deepEqual(first.choice?.summary, {
      does: 'Changes',
      text:
        'crm.example.com, reads docs.example.com and mail.example.com. You are asked once more at its first change. ' +
        'In Chrome (someone@example.com), for 1 hour.',
    });
    model = choose(model, { kind: 'access', host: 'crm.example.com', access: 'read' });
    model = choose(model, { kind: 'access', host: 'docs.example.com', access: 'off' });
    model = choose(model, { kind: 'length', forMs: 15 * MINUTE });
    const view = pageView(model);
    assert.equal(
      view.choice?.changed,
      "You changed the agent's ask: 1 site off, 1 lowered to Read, 15 minutes instead of 1 hour",
    );
    assert.deepEqual(view.choice?.summary, {
      does: 'Reads',
      text: 'crm.example.com and mail.example.com. In Chrome (someone@example.com), for 15 minutes.',
    });
    assert.equal(view.choice?.length, '15 minutes');
    assert.deepEqual(
      view.choice?.sites.map(({ host, access, askedChange }) => [host, access, askedChange]),
      [
        ['crm.example.com', 'read', true],
        ['docs.example.com', 'off', false],
        ['mail.example.com', 'read', false],
      ],
    );
    assert.deepEqual(onAllow(model).send, {
      kind: 'pairAnswer',
      allow: true,
      grant: {
        sites: [
          { host: 'crm.example.com', write: false },
          { host: 'mail.example.com', write: false },
        ],
        forMs: 900_000,
      },
    });
    assert.equal(changeText(ask, firstChoice(ask)), undefined);
    model = choose(model, { kind: 'access', host: 'crm.example.com', access: 'change' });
    assert.equal(pageView(model).choice?.sites[0]?.access, 'change', 'raised back');
    assert.equal(
      pageView(model).choice?.words,
      "With Change, it can act as you there and read the site's sign-in cookies. With Read, it opens and reads " +
        'pages: forms and saves are blocked.',
    );
    const reads = pageView(pageState(prompt({ sites: [{ host: 'mail.example.com', write: false }] })));
    assert.ok(!reads.choice?.words.includes('Change'), 'an ask with Read alone says nothing of Change');
  });

  it('counts the sites its sentence has no room to name, and shows the end of a long one', () => {
    const long = `${'a'.repeat(60)}.reports.example.org`;
    const sites = [...'bcde'].map((name) => ({ host: `${name}.example.com`, write: false }));
    const text = pageView(pageState(prompt({ sites: [...sites, { host: long, write: true }] }))).choice?.summary;
    assert.equal(text?.does, 'Changes');
    assert.match(text?.text ?? '', /^…a+\.reports\.example\.org, reads b\.example\.com, c\.example\.com and 2 more\./);
  });

  it("shows a local address as any other site, with a note that it is on the person's own network (AT20)", () => {
    const sites = [
      { host: '192.168.1.10', write: false },
      { host: 'crm.example.com', write: false },
      { host: 'nas', write: true },
    ];
    const view = pageView(pageState(prompt({ sites })));
    assert.deepEqual(
      view.choice?.sites.map(({ host, access, note }) => [host, access, note]),
      [
        ['192.168.1.10', 'read', 'It is on this computer or your own network.'],
        ['crm.example.com', 'read', undefined],
        ['nas', 'change', 'It is on this computer or your own network.'],
      ],
    );
    // the note follows the browser's rules
    const local = (host: string) => LOCAL_ADDRESSES.some((pattern) => new RegExp(pattern).test(`http://${host}/`));
    for (const [host, own] of [
      ['localhost', true],
      ['app.localhost', true],
      ['nas.local', true],
      ['router.home.arpa', true],
      ['db.internal', true],
      ['10.0.0.1', true],
      ['172.16.0.1', true],
      ['100.64.0.1', true],
      ['169.254.1.1', true],
      ['[fd00::1]', true],
      ['[::1]', true],
      ['8.8.8.8', false],
      ['172.32.0.1', false],
      ['[2001:db8::1]', false],
      ['10.example.com', false],
      ['local.example.com', false],
      ['notlocal.example', false],
    ] as const) {
      assert.equal(onOwnNetwork(host), own, host);
      assert.equal(local(host), own, `the rules on ${host}`);
    }
  });

  it('sends one answer when Allow is pressed twice, and the page is sending, every choice locked (AT6)', () => {
    const first = onAllow(asking());
    assert.equal(first.send?.kind, 'pairAnswer');
    assert.equal(first.model.shown, 'sending');
    const second = onAllow(first.model);
    assert.equal(second.send, undefined);
    assert.equal(onRefuse(first.model).send, undefined, 'Refuse locks too');
    const view = pageView(first.model);
    assert.equal(view.locked, true);
    assert.equal(view.status, 'Sending your answer…');
    assert.equal(view.choice?.sites.length, 3, 'the list stays in view');
  });

  it('shows answer-refused with its reason when the relay refuses the answer (AT6)', () => {
    const sent = onAllow(asking()).model;
    const why = 'Change on a site asked Read: mail.example.com';
    const model = pageState(prompt({ state: 'answer-refused', why }), sent);
    assert.equal(model.shown, 'answer-refused');
    const view = pageView(model);
    assert.equal(view.why, why);
    assert.equal(view.detail, 'Nothing was paired. Ask the agent for a new link.');
    assert.equal(view.allow, undefined, 'nothing more to answer here');
  });

  it('stays sending until the relay moves past the state it answered, and after a Refuse until the link ended', () => {
    const remote = { host: 'tabrika.example.com' };
    const sent = onAllow(pageState(prompt(remote))).model;
    assert.equal(pageState(prompt(remote), sent).shown, 'sending', 'the ask, read again');
    assert.equal(pageState(prompt({ state: 'allowed' }), sent).shown, 'allowed');
    const waiting = pageState(prompt({ ...remote, state: 'waiting-agent', card: { calls: 'my-agent' } }));
    const refused = onRefuse(waiting);
    assert.deepEqual(refused.send, { kind: 'pairAnswer', allow: false }, 'Refuse while it waits for the agent');
    const known = prompt({ ...remote, state: 'known', card: { calls: 'my-agent', name: 'Helper', since: '' } });
    assert.equal(pageState(known, refused.model).shown, 'sending', 'a card that moved on meanwhile never shows');
    assert.equal(pageState(prompt({ state: 'refused' }), refused.model).shown, 'refused');
    const down = pageState(prompt({ ...remote, state: 'meeting-point-down' }));
    assert.equal(pageView(down).cancel, true);
    assert.deepEqual(onCancel(down).send, { kind: 'pairCancel' });
    assert.equal(onCancel(waiting).send, undefined, 'a card has Refuse, not Cancel');
    assert.equal(pageState(null, waiting).shown, 'restarted', 'the link lost while it still moves');
    const allowed = pageState(prompt({ state: 'allowed' }), waiting);
    assert.equal(pageState(null, allowed).shown, 'allowed', 'an ended page stays');
    assert.equal(pageState(null).shown, 'loading', 'nothing said yet');
  });

  it("draws no number check: a relay before 0.12.0 that sends one gets a link that can't be used", () => {
    for (const state of ['connecting', 'check', 'mismatch'] as const) {
      // an older relay's prompt, which this contract no longer types
      const model = pageState({ ...prompt(), state, check: '482 913' } as unknown as PairPrompt);
      assert.equal(model.shown, 'unknown', state);
      const view = pageView(model);
      assert.equal(view.why, 'This link was made by an older Tabrika. Ask the agent for a new link.');
      assert.equal(view.allow, undefined);
      assert.equal(onAllow(model).send, undefined);
    }
    const ask = pageView(pageState(prompt({ host: 'tabrika.example.com' })));
    assert.ok(!/compare a number/.test(ask.detail), 'no line about a number after Allow');
  });

  it("keeps the person's picks while the page reads the same ask again, and starts over on another", () => {
    let model = asking();
    model = choose(model, { kind: 'access', host: 'docs.example.com', access: 'off' });
    const again = pageState(prompt(), model);
    assert.deepEqual(again.choice, model.choice);
    const other = pageState(prompt({ link: 'M'.repeat(22) }), model);
    assert.deepEqual(other.choice, firstChoice(ask));
  });

  it('writes the allowed page with the sites kept and the end, and an older ask with its own words', () => {
    const now = new Date(2026, 11, 18, 9, 0);
    const until = new Date(2026, 11, 18, 10, 45).toISOString();
    const allowed = pageView(
      pageState(
        prompt({
          state: 'allowed',
          until,
          sites: [
            { host: 'mail.example.com', write: false },
            { host: 'crm.example.com', write: false },
          ],
        }),
      ),
      now,
    );
    assert.equal(allowed.title, 'my-agent can start');
    assert.equal(allowed.lead, 'In Chrome (someone@example.com), until 10:45.');
    assert.equal(
      allowed.notice?.text,
      'Reads crm.example.com and mail.example.com. It works in background tabs.',
      'nothing to ask again on Read sites',
    );
    assert.match(allowed.detail, /right-click/);
    assert.equal(pageView(pageState(prompt({ state: 'refused' }))).title, 'Refused: my-agent got nothing.');
    // while the relay still takes a link that names no sites, its ask says what Allow gives
    const older = pageState(prompt({ sites: undefined, askedForMs: undefined, until }));
    const view = pageView(older, now);
    assert.equal(view.choice, undefined);
    assert.equal(view.lead, askText('my-agent', until, now));
    assert.deepEqual(onAllow(older).send, { kind: 'pairAnswer', allow: true });
    assert.deepEqual(onAllow(pageState(prompt({ state: 'local', local: true }))).send, {
      kind: 'pairAnswer',
      allow: true,
    });
    assert.equal(onAllow(pageState(null)).send, undefined, 'nothing to answer while loading');
  });

  it('asks about a tool in a folder in its own words, with the whole path, and says how it ended (0.28.0)', () => {
    const shows = (state: PairPrompt['state'], folder = '/Users/someone/my-shop') => {
      const asker = { tool: 'Claude Code', folder };
      const local = { tabId: 7, link: '', agent: 'tabrika-1a2b', browser: 'Chrome', local: true };
      return pageView(pageState({ ...local, state, asker }), new Date(Date.now() + ARM_MS));
    };
    const first = shows('local');
    assert.equal(first.title, 'Claude Code wants to use your browser, in my-shop');
    assert.equal(first.path, '/Users/someone/my-shop');
    assert.equal(
      first.detail,
      'Allow covers every Claude Code session in this folder until you forget it. It never covers your own tabs.',
    );
    assert.deepEqual([first.allow, first.refuse, first.allowOff], ['Allow', 'Refuse', false]);
    const codex = { tool: 'Codex', folder: '/w/app' };
    const at = pageState({ tabId: 7, link: '', agent: 'a', state: 'local', local: true, asker: codex });
    assert.equal(pageView(at, new Date()).allowOff, true, 'not at once, as on every page of its kind');
    for (const [state, title] of [
      ['allowed', /^Claude Code can now use Chrome, in my-shop$/],
      ['refused', /^Refused: Claude Code in my-shop got nothing\.$/],
      ['expired', /^Not allowed$/],
      ['restarted', /^Tabrika restarted$/],
    ] as const) {
      const { title: said, detail, allow, path } = shows(state);
      assert.match(said, title);
      assert.doesNotMatch(`${said} ${detail}`, /tabrika-1a2b/, state);
      assert.deepEqual([allow, path], [undefined, '/Users/someone/my-shop'], state);
    }
    assert.match(shows('allowed').detail, /choose Forget Claude Code in my-shop\./, "the menu's own words");
    // whatever a folder is called, the page is given it as text, whole, with nothing that would turn or hide its words
    assert.equal(shows('local', '/w/<img src=x>').path, '/w/<img src=x>');
    const long = `/w/${'y'.repeat(397)}`;
    assert.equal(shows('local', long).path, long);
    const turned = shows('local', '/w/a\u202egpj.app');
    assert.deepEqual([turned.path, /in a\[U\+202E\]gpj\.app$/.test(turned.title)], ['/w/a[U+202E]gpj.app', true]);
    const every = pageView(
      pageState({ tabId: 7, link: '', agent: 'tabrika-1a2b', state: 'local-all', local: true, browser: 'Chrome' }),
    );
    assert.match(every.title, /as tabrika-1a2b, and to see all your tabs/, 'every tab is asked by name, as before');
    assert.equal(every.path, undefined);
  });

  it('offers every agent of this computer where the background says so, in words that name all it gives (0.30.0)', () => {
    const local = { tabId: 7, link: '', agent: 'tabrika-1a2b', browser: 'Chrome', local: true };
    const asker = { tool: 'Claude Code', folder: '/w/my-shop' };
    const later = () => new Date(Date.now() + ARM_MS);
    for (const by of [{ asker }, {}]) {
      const asked = pageState({ ...local, ...by, state: 'local', every: 'offered' });
      const view = pageView(asked, later());
      assert.deepEqual([view.allow, view.refuse, view.allowOff], ['Allow', 'Refuse', false]);
      assert.equal(view.every?.press, 'Allow every agent on this computer');
      const text = view.every?.text ?? '';
      for (const said of [
        /switches on This computer on Tabrika's page/,
        /every program on this computer/,
        /in any folder and in the tabs you opened too/,
        /without asking/,
        /An agent you stopped still asks/,
      ])
        assert.match(text, said);
      assert.equal(pageView(asked, new Date()).allowOff, true, 'not at once, as Allow, with which it turns on');
      const { model, send } = onEvery(asked);
      assert.deepEqual(send, { kind: 'pairEvery' });
      assert.equal(onEvery(model).send, undefined, 'it goes once');
      assert.equal(pageView(model, later()).locked, true);
      const done = pageView(pageState({ ...local, ...by, state: 'allowed', every: 'given' }), later());
      assert.equal(done.title, 'Every agent on this computer can now use Chrome');
      assert.match(
        done.detail,
        /^This computer is on: .*One you stopped, or that wants the tabs you opened, still asks\./,
      );
      const tabs = pageView(pageState({ ...local, ...by, state: 'allowed', every: 'given-tabs' }), later());
      assert.match(
        tabs.detail,
        /, and in the tabs you opened, without asking you again\. An agent you stopped still asks\./,
      );
      assert.match(done.detail, /right-click it and choose "Switch off This computer: each agent asks first"\./);
      assert.deepEqual([done.allow, done.every, done.path], [undefined, undefined, undefined]);
    }
    for (const other of [{ state: 'local' }, { state: 'local-all' }, { state: 'ask' }] as const) {
      const page = pageState({ ...local, ...other });
      assert.deepEqual([pageView(page, later()).every, onEvery(page).send], [undefined, undefined], other.state);
    }
    const all = pageState({ ...local, state: 'local-all', every: 'offered' });
    assert.deepEqual(onEvery(all).send, { kind: 'pairEvery' }, 'as it gives those too (0.32.0)');
    assert.equal(pageView(all, later()).every?.press, 'Allow every agent on this computer');
  });

  it('has one item in the menu that takes it back, only while it is on, within the 6 at the top (0.30.0)', () => {
    const now = new Date(2026, 11, 29, 9, 0);
    const askers = [{ tool: 'Codex', folder: '/w/app' }];
    const local = { 'claude-1': { all: false } };
    const titles = (every: boolean) => menuItems([], local, now, { askers, every }).map(({ title }) => title);
    assert.deepEqual(titles(true).slice(1), [
      'Switch off This computer: each agent asks first',
      'Forget Codex in app',
      'Forget claude-1: it asks again before it uses this browser',
    ]);
    assert.deepEqual(titles(false).slice(1), [
      'Forget Codex in app: it asks again before it uses this browser',
      'Forget claude-1: it asks again before it uses this browser',
    ]);
    assert.equal(menuItems([], {}, now, { every: true })[1]?.id, EVERY_ITEM);
    const many = Array.from({ length: 12 }, (_, n) => ({ tool: 'Codex', folder: `/w/${n}` }));
    const crowded = menuItems([], {}, now, { askers: many, every: true });
    assert.ok(crowded.filter(({ parentId }) => parentId === undefined).length <= 6);
    assert.equal(crowded.filter(({ id }) => id === EVERY_ITEM).length, 1);
    for (const read of [forgotBy, forgotKey, forgotAsker]) assert.equal(read(EVERY_ITEM), undefined);
  });

  it('writes the ask with no product name (AT26)', () => {
    const view = pageView(pageState(prompt({ browser: undefined })));
    const { words = '', summary } = view.choice ?? {};
    const text = [view.title, view.detail, view.hint ?? '', words, summary?.does ?? '', summary?.text ?? '']
      .join(' ')
      .replace(/my-agent/g, '');
    const capitalised = new Set(text.match(/\b[A-Z][A-Za-z]*\b/g) ?? []);
    assert.deepEqual([...capitalised].sort(), [
      'Allow',
      'Change',
      'Changes',
      'In',
      'It',
      'Nothing',
      'Read',
      'Refuse',
      'With',
      'You',
    ]);
  });

  it("forwards a page's grant only when it is within the ask (the background's check)", () => {
    const kept = { sites: [{ host: 'mail.example.com', write: false }], forMs: 15 * MINUTE };
    assert.deepEqual(grantFrom(ask, kept), kept);
    assert.deepEqual(grantFrom(ask, { sites: [...ask.sites].reverse(), forMs: 7 * 86_400_000 })?.sites, ask.sites);
    for (const sent of [
      { sites: [{ host: 'evil.example.com', write: false }], forMs: HOUR },
      { sites: [{ host: 'app.crm.example.com', write: false }], forMs: HOUR },
      { sites: [{ host: 'mail.example.com', write: true }], forMs: HOUR },
      { sites: [], forMs: HOUR },
      { sites: [{ host: 'mail.example.com', write: false }], forMs: 1_234_567 },
      {
        sites: [
          { host: 'mail.example.com', write: false },
          { host: 'mail.example.com', write: false },
        ],
        forMs: HOUR,
      },
      { sites: [{ host: 'mail.example.com', write: 'no' }], forMs: HOUR },
      { sites: 'mail.example.com', forMs: HOUR },
      undefined,
    ]) {
      assert.equal(grantFrom(ask, sent), undefined, JSON.stringify(sent));
    }
  });
});

describe("a remote link's card (known keys)", () => {
  const link = 'K'.repeat(22);
  /** The pinned clock: 19 Dec 2026, 09:00 on this computer. */
  const NOW = new Date(2026, 11, 19, 9, 0);
  const t0 = NOW.getTime();
  const SITES = [
    { host: 'crm.example.com', write: true },
    { host: 'mail.example.com', write: false },
  ];
  const GRANT = { sites: SITES, forMs: HOUR };
  /** What the relay sends for the card of link `link`, which calls itself `calls`. */
  const relay = (state: PairPrompt['state'], card: PairCard, more: Partial<PairPrompt> = {}): PairPrompt => ({
    tabId: 7,
    link,
    state,
    agent: card.calls,
    browser: 'Google Chrome (someone@example.com)',
    host: 'tabrika.example.com',
    sites: SITES,
    askedForMs: HOUR,
    card,
    ...more,
  });
  /** The prompt the page gets: the relay's, as the extension checked it against what it vouched for. */
  const shown = (prompt: PairPrompt, vouched?: Vouched, taken: string[] = []): PagePrompt => ({
    ...vouchedPrompt(prompt, vouched, prompt.card?.calls),
    taken,
  });
  /** An agent's key, SPKI DER, base64url. */
  const agentKey = (): string =>
    generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url');
  /** A store in memory holding `Halo`, saved on 19 Dec 2026 with key K1. */
  async function haloStore(): Promise<{ agents: AgentStore; k1: string }> {
    let kept: unknown;
    const agents: AgentStore = {
      read: async () => structuredClone(kept),
      write: async (list: KnownAgent[]) => {
        kept = structuredClone(list);
      },
    };
    const k1 = agentKey();
    await save(agents, k1, 'Halo', NOW);
    return { agents, k1 };
  }

  it('names a known key the saved way, with no code, and turns Allow on 1.5 s after the wait (AT4)', async () => {
    const { agents, k1 } = await haloStore();
    const { verdict } = await lookup(agents, k1, 'halo-L1ktugbp');
    const waiting = pageState(shown(relay('waiting-agent', { calls: 'halo-L1ktugbp' })), PAGE_START_MODEL, t0);
    const wait = pageView(waiting, NOW);
    assert.equal(wait.title, 'Waiting for halo-L1ktugbp to connect…');
    assert.equal(wait.allow, 'Allow', 'Allow shows, greyed');
    assert.equal(wait.allowOff, true);
    assert.equal(wait.hint, 'Allow turns on once halo-L1ktugbp has connected and shown who it is');
    assert.equal(wait.choice?.sites.length, 2, 'the sites show while it waits');
    const prompt = shown(relay('known', { calls: 'halo-L1ktugbp' }), { verdict });
    const card = cardFor(prompt, NOW);
    assert.equal(card?.shows, 'known');
    assert.equal(card?.title, 'Halo wants to use your browser');
    assert.equal(card?.lead, 'You allowed it before, on 19 Dec.');
    assert.equal(card?.calls, 'calls itself halo-L1ktugbp');
    assert.equal(card?.code, undefined, 'no code field');
    const t1 = t0 + 4_000;
    const known = pageState(prompt, waiting, t1);
    assert.equal(pageView(known, new Date(t1)).allowOff, true, 'not at once');
    assert.equal(pageView(known, new Date(t1 + ARM_MS - 1)).allowOff, true);
    assert.equal(pageView(known, new Date(t1 + ARM_MS - 1)).wakeAt, t1 + ARM_MS, 'the page draws again then');
    const on = pageView(known, new Date(t1 + ARM_MS));
    assert.equal(on.allowOff, false, 'then on');
    assert.equal(on.choice?.summary?.does, 'Changes', 'the sentence beside Allow');
    assert.equal(pageState(prompt, known, t1 + 900).armsAt, t1 + ARM_MS, 'read again: the wait does not start over');
    assert.deepEqual(onAllow(known).send, { kind: 'pairAnswer', allow: true, grant: GRANT }, 'two clicks: no code');
    const same = cardFor(shown(relay('known', { calls: 'Halo' }), { verdict }), NOW);
    assert.equal(same?.calls, undefined, '"calls itself" only when the names differ');
    assert.equal(sinceText(new Date(2025, 10, 3).toISOString(), NOW), '3 Nov 2025', 'another year says it');
  });

  it('warns of a new key, under the name before its first "-", capitalised, Allow off (AT4)', async () => {
    const { agents } = await haloStore();
    const k2 = agentKey();
    const { verdict } = await lookup(agents, k2, 'printer-bot');
    assert.deepEqual(verdict, { kind: 'unsaved' });
    const prompt = shown(relay('new', { calls: 'printer-bot' }), { verdict }, ['Halo']);
    const card = cardFor(prompt, NOW);
    assert.equal(card?.shows, 'new');
    assert.equal(card?.tone, 'warning');
    assert.equal(card?.title, 'An agent this profile has never paired with');
    assert.equal(card?.calls, 'calls itself printer-bot');
    assert.equal(card?.lead, 'Allow only if you asked for this link and printer-bot showed you this code.');
    const model = pageState(prompt, PAGE_START_MODEL, t0);
    const view = pageView(model, new Date(t0 + 10_000));
    assert.equal(view.name?.value, 'Printer');
    assert.equal(view.name?.unchecked, true, 'the page checks the name it starts with');
    assert.deepEqual(view.name?.taken, ['Halo']);
    assert.equal(view.code?.label, 'The code printer-bot shows');
    assert.equal(view.focus, 'code', 'the focus moves to the code field');
    assert.equal(view.allowOff, true);
    assert.equal(view.hint, 'Type the code to turn on Allow');
    assert.equal(onAllow(model).send, undefined);
    assert.equal(defaultName('my-agent'), 'My');
    assert.equal(defaultName('helper'), 'Helper');
  });

  it("is red for a new key under a look-alike of a saved name, and a different agent's card refuses look-alikes (AT4)", async () => {
    const { agents } = await haloStore();
    const k2 = agentKey();
    for (const calls of ['halo-L1ktugbp', 'HALO', 'halo_x', 'ha1o']) {
      const { verdict } = await lookup(agents, k2, calls);
      // whatever the relay sends, a look-alike name shows the red card
      for (const sent of ['name-clash', 'new'] as const) {
        const prompt = shown(relay(sent, { calls }), { verdict });
        assert.equal(prompt.state, 'name-clash', `${calls}, sent as ${sent}`);
        const card = cardFor(prompt, NOW);
        assert.equal(card?.title, 'This is not the Halo you know.');
        assert.equal(card?.tone, 'danger');
        assert.equal(card?.allow, false, 'no Allow');
        assert.equal(card?.refuse, true);
        assert.equal(card?.different, 'This is a different agent');
        assert.ok(
          card?.lead?.includes('right-click the Tabrika icon, choose Forget Halo, then ask Halo for a new link'),
        );
      }
    }
    const { verdict } = await lookup(agents, k2, 'halo_x');
    const clash = pageState(shown(relay('name-clash', { calls: 'halo_x' }), { verdict }), PAGE_START_MODEL, t0);
    assert.equal(pageView(clash).allow, undefined);
    assert.equal(onAllow(clash).send, undefined);
    const picked = onDifferent(clash);
    assert.deepEqual(picked.send, { kind: 'pairDifferent' });
    // the relay sends the card again as a new key's: its name field starts empty and refuses a look-alike
    const different = shown(relay('new', { calls: 'halo_x', clashWith: 'Halo' }), { verdict, different: true }, [
      'Halo',
    ]);
    assert.equal(different.state, 'new');
    let model = pageState(different, picked.model, t0 + 1_000);
    assert.equal(model.shown, 'new');
    assert.equal(pageView(model).name?.value, '', 'an empty name field');
    for (const name of ['halo', 'Ha1o', 'Halo x']) {
      const check = nameFree(name, [{ name: 'Halo' }]);
      assert.deepEqual(check, { ok: false, why: 'You already have an agent called Halo. Pick another name.' });
      model = choose(model, { kind: 'name', name, why: check.ok ? undefined : check.why });
      assert.equal(pageView(model).name?.why, 'You already have an agent called Halo. Pick another name.');
    }
    const work = nameFree('Halo work', [{ name: 'Halo' }]);
    assert.deepEqual(work, { ok: true, name: 'Halo work' });
    model = choose(model, { kind: 'name', name: 'Halo work' });
    assert.equal(pageView(model).name?.why, undefined, 'taken');
    // with Claude saved, a new key's link named claude-2 is red too
    await save(agents, agentKey(), 'Claude', NOW);
    const claude = await lookup(agents, k2, 'claude-2');
    assert.equal(shown(relay('new', { calls: 'claude-2' }), { verdict: claude.verdict }).state, 'name-clash');
  });

  it('never shows a saved name the extension did not vouch for (Never)', async () => {
    const { agents, k1 } = await haloStore();
    const k2 = agentKey();
    const unsaved = (await lookup(agents, k2, 'printer-bot')).verdict;
    for (const state of ['known', 'known-code'] as const) {
      const lie = relay(state, { calls: 'printer-bot', name: 'Halo', since: NOW.toISOString() });
      assert.equal(vouchedPrompt(lie, { verdict: unsaved }, 'printer-bot').state, 'signature-bad', state);
      assert.equal(vouchedPrompt(lie, undefined, 'printer-bot').state, 'signature-bad', `${state}, nothing vouched`);
      assert.equal(cardFor({ ...lie, card: { calls: 'printer-bot' } }, NOW)?.shows, 'signature-bad');
    }
    // the name and day shown are this profile's own, and the link's name is its address's
    const saved = (await lookup(agents, k1, 'halo-L1ktugbp')).verdict;
    const named = vouchedPrompt(
      relay('known', { calls: 'x', name: 'Other', since: '' }),
      { verdict: saved },
      'halo-L1ktugbp',
    );
    assert.equal(named.state, 'known');
    assert.equal(named.card?.calls, 'halo-L1ktugbp');
    assert.equal(named.card?.name, 'Halo');
    assert.equal(named.card?.since, NOW.toISOString());
    const plain = vouchedPrompt(
      relay('new', { calls: 'printer-bot', name: 'Halo' }),
      { verdict: unsaved },
      'printer-bot',
    );
    assert.equal(plain.card?.name, undefined, 'a new key carries no saved name');
    assert.deepEqual(vouchedPrompt(relay('allowed', { calls: 'x' }), undefined), relay('allowed', { calls: 'x' }));
  });

  it('takes the typed code, spaces dropped, turns Allow on 1.5 s after it matched, and locks after three wrong (AT5)', async () => {
    assert.equal(typedCode('123 456'), '123456');
    assert.equal(typedCode(' 123456 '), '123456');
    for (const text of ['12345', '1234567', '12a456', '123-456', '']) assert.equal(typedCode(text), undefined, text);
    const { agents } = await haloStore();
    const k2 = agentKey();
    const { verdict } = await lookup(agents, k2, 'printer-bot');
    const vouched = { verdict };
    const asked = shown(relay('new', { calls: 'printer-bot' }), vouched, ['Halo']);
    let model = pageState(asked, PAGE_START_MODEL, t0);
    model = choose(model, { kind: 'name', name: 'Printer' });
    const part = onCode(model, '123 4');
    assert.equal(part.send, undefined, 'not six digits yet');
    assert.equal(pageView(part.model).code?.value, '123 4');
    const typed = onCode(part.model, '123 456');
    assert.deepEqual(typed.send, { kind: 'pairCode', typed: '123456' });
    assert.equal(pageView(typed.model).code?.note, 'Checking the code…');
    assert.equal(pageView(typed.model).code?.locked, true);
    assert.equal(onCode(typed.model, '123 457').send, undefined, 'one check at a time');
    assert.equal(pageState(asked, typed.model, t0 + 500).checking, '123456', 'read again while it is checked');
    // the relay took it
    const t1 = t0 + 2_000;
    const matched = pageState(
      shown(relay('new', { calls: 'printer-bot', matched: true }), vouched, ['Halo']),
      typed.model,
      t1,
    );
    const view = pageView(matched, new Date(t1 + 10));
    assert.equal(view.code?.note, '✓ The code matches');
    assert.equal(view.code?.locked, true);
    assert.equal(view.focus, undefined);
    assert.equal(view.allowOff, true, 'not at once');
    assert.equal(pageView(matched, new Date(t1 + ARM_MS)).allowOff, false, '1.5 s later');
    assert.deepEqual(onAllow(matched).send, {
      kind: 'pairAnswer',
      allow: true,
      grant: GRANT,
      typed: '123456',
      name: 'Printer',
    });
    const refusedName = choose(matched, { kind: 'name', name: 'Ha1o', why: 'You already have an agent called Halo.' });
    assert.equal(onAllow(refusedName).send, undefined, 'a refused name sends nothing');
    assert.equal(pageView(refusedName, new Date(t1 + ARM_MS)).hint, 'Pick another name to turn on Allow');
    // a wrong code: the field empties, the tries left show, Allow stays off
    let wrong = pageState(shown(relay('code-wrong', { calls: 'printer-bot', triesLeft: 2 }), vouched), typed.model, t1);
    let wrongView = pageView(wrong, new Date(t1 + ARM_MS));
    assert.equal(wrong.shown, 'code-wrong');
    assert.equal(wrongView.title, 'An agent this profile has never paired with', 'the same card');
    assert.equal(wrongView.code?.note, "That code doesn't match. Check the code in the agent's message. 2 tries left.");
    assert.equal(wrongView.code?.value, '');
    assert.equal(wrongView.name?.value, 'Printer', 'the name stays');
    assert.equal(wrongView.allowOff, true);
    assert.equal(wrongView.focus, 'code');
    wrong = onCode(wrong, '654321').model;
    wrong = pageState(shown(relay('code-wrong', { calls: 'printer-bot', triesLeft: 1 }), vouched), wrong, t1 + 5_000);
    wrongView = pageView(wrong);
    assert.equal(wrongView.code?.note, "That code doesn't match. Check the code in the agent's message. 1 try left.");
    assert.equal(wrongView.code?.value, '', 'emptied again');
    const locked = pageState(shown(relay('code-locked', { calls: 'printer-bot' }), vouched), wrong, t1 + 9_000);
    const end = pageView(locked);
    assert.equal(end.title, 'Three wrong codes.');
    assert.equal(end.detail, 'Nothing was paired. Ask the agent for a new link.');
    assert.equal(end.allow, undefined);
    assert.equal(end.refuse, undefined);
    assert.ok(PAGE_FINAL.includes('code-locked'));
  });

  it('asks a known agent its code once more when it does not trust this browser (AT6, the card)', async () => {
    const { agents, k1 } = await haloStore();
    const { verdict } = await lookup(agents, k1, 'halo-L1ktugbp');
    const prompt = shown(relay('known-code', { calls: 'halo-L1ktugbp' }), { verdict });
    const card = cardFor(prompt, NOW);
    assert.equal(card?.title, 'Halo is known, but needs its code once more.');
    assert.equal(card?.lead, 'Type the code it shows.');
    assert.equal(card?.code?.label, 'The code Halo shows');
    assert.equal(card?.name, undefined, 'its name is kept');
    assert.equal(onAllow(pageState(prompt, PAGE_START_MODEL, t0)).send, undefined, 'not before the code matched');
    const wrong = shown(relay('code-wrong', { calls: 'halo-L1ktugbp', name: 'Halo', triesLeft: 2 }), { verdict });
    assert.equal(cardFor(wrong, NOW)?.shows, 'known-code', 'a wrong code keeps the card');
  });

  it('gives an agent that showed no key the older card, or the red card with Refuse only (AT9)', () => {
    const older = shown(relay('older', { calls: 'printer-bot' }), { noKey: true });
    const card = cardFor(older, NOW);
    assert.equal(card?.title, 'printer-bot did not show who it is.');
    assert.equal(card?.lead, 'It may be an older Tabrika: ask its owner to update it.');
    assert.equal(card?.code?.label, 'The code printer-bot shows');
    assert.equal(card?.name, undefined, 'no name field: nothing is saved');
    let model = pageState(older, PAGE_START_MODEL, t0);
    model = onCode(model, '123456').model;
    model = pageState(
      shown(relay('older', { calls: 'printer-bot', matched: true }), { noKey: true }),
      model,
      t0 + 1_000,
    );
    assert.deepEqual(onAllow(model).send, { kind: 'pairAnswer', allow: true, grant: GRANT, typed: '123456' });
    // a look-alike name with no key: red, Refuse only, whatever the relay sends
    const looks = lookAlike([{ name: 'Halo' }], 'halo-x');
    assert.equal(looks, 'Halo');
    for (const sent of ['older', 'name-clash'] as const) {
      const clash = shown(relay(sent, { calls: 'halo-x' }), { noKey: true, looksLike: looks });
      assert.equal(clash.state, 'name-clash', sent);
      const red = cardFor(clash, NOW);
      assert.equal(red?.title, 'This is not the Halo you know: it did not show its key.');
      assert.equal(red?.lead, 'If Halo is on an older Tabrika, update it, then ask for a new link.');
      assert.equal(red?.different, undefined, 'Refuse only');
      assert.equal(red?.allow, false);
      assert.equal(offersDifferent(clash), false);
      assert.equal(onDifferent(pageState(clash)).send, undefined);
      assert.deepEqual(onRefuse(pageState(clash)).send, { kind: 'pairAnswer', allow: false });
    }
  });

  it('ends with no Allow when a check fails or the agent never connects', () => {
    const failed = pageView(pageState(shown(relay('signature-bad', { calls: 'printer-bot' }))));
    assert.equal(failed.title, "This link's agent failed its check.");
    assert.equal(failed.detail, 'Nothing was paired. Ask the agent for a new link.');
    const stopped = pageView(pageState(shown(relay('stopped', { calls: 'printer-bot' }))));
    assert.equal(stopped.title, 'printer-bot never connected.');
    assert.equal(stopped.detail, 'Nothing was paired. Ask the agent for a new link.');
    const many = pageView(pageState(shown(relay('stopped', { calls: 'printer-bot' }, { why: TOO_MANY }))));
    assert.equal(many.title, 'Too many links at once.');
    assert.equal(many.detail, 'Close one, then ask the agent for a new link.');
    for (const view of [failed, stopped, many]) assert.equal(view.allow ?? view.refuse, undefined);
    const allowed = pageView(
      pageState({
        ...relay('allowed', { calls: 'printer-bot', name: 'Printer' }),
        until: new Date(2026, 11, 19, 10, 45).toISOString(),
      }),
      NOW,
    );
    assert.equal(allowed.title, 'Printer can start');
    assert.equal(
      allowed.notice?.text,
      'Changes crm.example.com, reads mail.example.com. It works in background tabs. You are asked once more at its ' +
        'first change on crm.example.com.',
    );
  });

  it("forwards a card's Allow only when the card offers it, within the ask, with the code typed (the background's check, AT17)", async () => {
    const { agents, k1 } = await haloStore();
    const saved = (await lookup(agents, k1, 'halo-L1ktugbp')).verdict;
    const unsaved = (await lookup(agents, agentKey(), 'printer-bot')).verdict;
    const sent = { grant: GRANT, typed: '123456' };
    const refusedIn = [
      shown(relay('waiting-agent', { calls: 'printer-bot' })),
      shown(relay('name-clash', { calls: 'halo-x' }), { verdict: { kind: 'clash', name: 'Halo' } }),
      shown(relay('new', { calls: 'printer-bot' }), { verdict: unsaved }),
      shown(relay('known-code', { calls: 'halo-L1ktugbp' }), { verdict: saved }),
      shown(relay('older', { calls: 'printer-bot' }), { noKey: true }),
      shown(relay('code-wrong', { calls: 'printer-bot', triesLeft: 2 }), { verdict: unsaved }),
      shown(relay('code-locked', { calls: 'printer-bot' })),
      shown(relay('signature-bad', { calls: 'printer-bot' })),
      shown(relay('stopped', { calls: 'printer-bot' })),
    ];
    for (const prompt of refusedIn) assert.equal(cardAllowed(prompt, sent), undefined, prompt.state);
    const known = shown(relay('known', { calls: 'halo-L1ktugbp' }), { verdict: saved });
    assert.deepEqual(cardAllowed(known, sent), { grant: GRANT, named: false });
    assert.equal(
      cardAllowed(known, { grant: { sites: [{ host: 'evil.example.com', write: true }], forMs: HOUR } }),
      undefined,
    );
    const matched = shown(relay('new', { calls: 'printer-bot', matched: true }), { verdict: unsaved });
    assert.deepEqual(cardAllowed(matched, sent), { grant: GRANT, typed: '123456', named: true });
    assert.equal(cardAllowed(matched, { grant: GRANT }), undefined, 'no code typed');
    assert.equal(cardAllowed(matched, { grant: GRANT, typed: '12345' }), undefined);
    assert.equal(takesCode(shown(relay('new', { calls: 'printer-bot' }), { verdict: unsaved })), true);
    assert.equal(takesCode(matched), false, 'matched already');
    assert.equal(takesCode(known), false);
  });

  it('lists each known agent with its Forget, beside the local agents, and reads a click on one (J2, AT8)', () => {
    const now = new Date(2026, 11, 19, 9, 0);
    const halo = { fingerprint: 'H'.repeat(43), name: 'Halo' };
    const printer = { fingerprint: 'P'.repeat(43), name: 'Printer' };
    const items = menuItems([], { 'claude-1': { all: false } }, now, { known: [printer, halo] });
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        'No agent is paired',
        'Forget claude-1: it asks again before it uses this browser',
        'Forget Halo (ends its access now)',
        'Forget Printer (ends its access now)',
      ],
    );
    assert.equal(forgotKey(items[2]?.id ?? ''), halo.fingerprint);
    assert.equal(forgotBy(items[2]?.id ?? ''), undefined, 'not a local agent');
    assert.equal(forgotKey(items[1]?.id ?? ''), undefined);
    assert.equal(endedBy(items[2]?.id ?? ''), undefined);
    const many = menuItems(
      Array.from({ length: 3 }, (_, at) => ({ id: String(at).repeat(22), agent: `a${at}`, until: '' })),
      { 'claude-1': { all: false } },
      now,
      { known: [halo, printer, { fingerprint: 'Q'.repeat(43), name: 'Quill' }] },
    );
    assert.ok(many.filter((item) => item.parentId === undefined).length <= 6);
    assert.ok(
      many.some(({ title }) => title === 'Forget an agent'),
      'one parent for local and known agents',
    );
    assert.equal(many.filter((item) => forgotKey(item.id) !== undefined).length, 3);
  });
});

describe("the page's hold on pairing.ts", () => {
  it('says which device answered a link that is open here too', () => {
    const prompt = { tabId: 7, link: 'L', state: 'used' as const, agent: 'research-bot' };
    const from = pageView({ shown: 'used', prompt: { ...prompt, by: 'iPhone' } });
    assert.equal(from.title, 'Already answered from iPhone');
    assert.match(JSON.stringify(from), /If that was not you.*choose End, then remove that device/);
    assert.equal(pageView({ shown: 'used', prompt }).title, 'This link was already answered');
  });

  it('finds there each name the page runs, of the kind it runs it as, and each state the page draws', () => {
    // The names of the page's `Logic` (extension/page/logic.d.ts), each with its kind: the type check holds this list
    // to Logic, the run to pairing.ts, so a rename on either side turns red instead of blanking the page.
    const kinds = {
      PAGE_START: 'object',
      PAGE_FINAL: 'object',
      pageState: 'function',
      pageView: 'function',
      choose: 'function',
      onAllow: 'function',
      onRefuse: 'function',
      onEvery: 'function',
      onCancel: 'function',
      onCode: 'function',
      onDifferent: 'function',
      onHub: 'function',
    } as const satisfies Record<keyof Logic, 'function' | 'object'>;
    const exported: Record<string, unknown> = { ...pageCode };
    for (const [name, kind] of Object.entries(kinds)) assert.equal(typeof exported[name], kind, name);
    const page: Logic = pageCode;
    assert.equal(page.pageState, pageState);
    // The name rule the page loads from known-agents.js.
    const keyKinds = { nameFree: 'function' } as const satisfies Record<keyof Keys, 'function'>;
    const keyExports: Record<string, unknown> = { ...keysCode };
    for (const [name, kind] of Object.entries(keyKinds)) assert.equal(typeof keyExports[name], kind, name);
    const keys: Keys = keysCode;
    assert.equal(keys.nameFree, nameFree);
    // The states the page draws (`Shown`), the same as pairing.ts's (`PageShown`), and the final ones among them.
    const shown = [
      'loading',
      'sending',
      'relay-down',
      'ask',
      'allowed',
      'refused',
      'used',
      'expired',
      'unknown',
      'meeting-point-down',
      'stopped',
      'restarted',
      'local',
      'local-all',
      'answer-refused',
      'no-sites',
      'no-access',
      'waiting-agent',
      'known',
      'known-code',
      'new',
      'older',
      'name-clash',
      'code-wrong',
      'code-locked',
      'signature-bad',
      'first-write',
      'confirming',
      'failed',
      'unavailable',
      'holding',
    ] as const satisfies readonly Shown[];
    type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    const listed: Same<(typeof shown)[number], Shown> = true;
    const same: Same<Shown, PageShown> = true;
    assert.ok(listed && same);
    const drawn: readonly string[] = shown;
    for (const state of pageCode.PAGE_FINAL) assert.ok(drawn.includes(state), `${state} is a state the page draws`);
    for (const state of shown) {
      const view = pageView({ shown: state });
      assert.ok(typeof view.title === 'string' && typeof view.detail === 'string', `pairing.ts draws ${state}`);
    }
  });
});

describe('the swap before a meeting point loads (AT14)', () => {
  const host = 'tabrika.example.com';
  const page = 'chrome-extension://abc/page/pair.html';
  const top = { tabId: 7, frameId: 0, url: `https://${host}/pair/abc#code` };

  it("gives a top-level navigation to the meeting point's /pair/ the consent page, carrying the link", () => {
    const swap = meetingPointSwap(top, [host], page);
    assert.ok(swap);
    assert.equal(swap.tabId, 7);
    assert.equal(swap.address, `https://${host}/pair/abc`);
    const [address, query] = swap.url.split('?');
    assert.equal(address, page);
    const params = Object.fromEntries(new URLSearchParams(query));
    assert.deepEqual(params, { meetingPoint: host, path: '/pair/abc', fragment: 'code' });
    assert.equal(swappedLink(swap.url, page), top.url, 'the consent page reads the link back');
    assert.equal(meetingPointSwap(top, [host])?.url.startsWith(`${CONSENT_PAGE}?`), true);
  });

  it('takes the address the link page’s button opens for the link itself (0.22.0)', () => {
    const swap = meetingPointSwap(top, [host], page);
    const pressed = meetingPointSwap({ ...top, url: `https://${host}/pair/abc?here=1#code` }, [host], page);
    assert.equal(pressed?.url, swap?.url, 'the consent page is given the link as its agent made it');
    assert.equal(pressed?.address, `https://${host}/pair/abc?here=1`, 'the address the tab would show meanwhile');
    for (const query of ['?here=2', '?here=1&x', '?here=1&here=1', '?x=1&here=1', '?here=%31', '?HERE=1']) {
      const url = `https://${host}/pair/abc${query}#code`;
      assert.equal(meetingPointSwap({ ...top, url }, [host], page), undefined, query);
    }
    assert.equal(meetingPointSwap({ ...top, url: `https://${host}/pair/abc?here=1` }, [host], page), undefined);
  });

  it('takes the answers of the card the swap opened, as Chrome keeps the address a page loaded with', () => {
    const swap = meetingPointSwap(top, [host], page);
    assert.ok(swap);
    // Chrome names the sender by this address even after the page drops its query: a check of the address alone
    // dropped every answer of a remote link's card, its code, Allow and Refuse
    assert.equal(fromConsentPage(swap.url, page), true);
    assert.equal(fromConsentPage(page, page), true);
    assert.equal(fromConsentPage(`${page}#write/abc/crm.example.com`, page), true);
    for (const url of [
      undefined,
      'chrome-extension://abc/page/other.html',
      'chrome-extension://abc/page/pair.html.evil',
      'chrome-extension://abd/page/pair.html',
      `https://${host}/pair/abc#code`,
    ]) {
      assert.equal(fromConsentPage(url, page), false, url);
    }
  });

  it('takes a message only from its own page, in a tab of its own no agent drives', () => {
    const extension = 'abcdefghijklmnopabcdefghijklmnop';
    const page = `chrome-extension://${extension}/page/pair.html`;
    const own = { extension, page, driven: new Set([9]) };
    const sender = { id: extension, url: page, frameId: 0, tab: { id: 7 } };
    assert.equal(ownPageTab(sender, own), 7);
    assert.equal(ownPageTab({ ...sender, url: `${page}?v=1` }, own), 7);
    assert.equal(ownPageTab({ ...sender, url: `${page}#write/abc/crm.example.com` }, own), 7);
    const dropped: [string, Parameters<typeof ownPageTab>[0]][] = [
      ['a web page', { ...sender, url: 'https://crm.example.com/pair.html' }],
      ['a web page that names ours', { ...sender, url: `https://crm.example.com/#${page}` }],
      ['another page of the extension', { ...sender, url: `chrome-extension://${extension}/page/pair.html.evil` }],
      ['a page with no address', { id: extension, frameId: 0, tab: { id: 7 } }],
      ["a web page's frame", { ...sender, url: 'https://crm.example.com/', frameId: 3 }],
      ['our page in a frame', { ...sender, frameId: 3 }],
      ['another extension', { ...sender, id: 'ponmlkjihgfedcbaponmlkjihgfedcba' }],
      ["another extension's own page", { ...sender, id: 'ponmlkjihgfedcbaponmlkjihgfedcba', url: page }],
      ['no extension named', { url: page, frameId: 0, tab: { id: 7 } }],
      ['no tab', { id: extension, url: page, frameId: 0 }],
      ["an agent's tab", { ...sender, tab: { id: 9 } }],
    ];
    for (const [who, from] of dropped) assert.equal(ownPageTab(from, own), undefined, who);
  });

  it('gives nothing for frame 1, the path /other, another host, or no hub saved', () => {
    assert.equal(meetingPointSwap({ ...top, frameId: 1 }, [host], page), undefined, 'frame 1');
    assert.equal(meetingPointSwap({ ...top, url: `https://${host}/other#code` }, [host], page), undefined, '/other');
    assert.equal(meetingPointSwap({ ...top, url: 'https://other.example.com/pair/abc#code' }, [host], page), undefined);
    assert.equal(meetingPointSwap({ ...top, url: `https://evil.${host}/pair/abc#code` }, [host], page), undefined);
    assert.equal(meetingPointSwap(top, [], page), undefined, 'no hub saved');
    assert.ok(meetingPointSwap(top, ['other.example.net', host], page), 'any of the hubs saved');
    for (const url of [
      `http://${host}/pair/abc#code`,
      `https://${host}:8443/pair/abc#code`,
      `https://me@${host}/pair/abc#code`,
      `https://${host}/pair/abc?x=1#code`,
      `https://${host}/pair/abc`,
      `https://${host}/pair/abc#`,
      'not a url',
    ]) {
      assert.equal(meetingPointSwap({ ...top, url }, [host], page), undefined, url);
    }
    assert.equal(meetingPointSwap({ ...top, documentLifecycle: 'prerender' }, [host], page), undefined, 'a page ahead');
    assert.ok(meetingPointSwap({ ...top, documentLifecycle: 'active' }, [host], page));
    assert.ok(meetingPointSwap({ ...top, url: `https://TABRIKA.example.com/pair/abc#code` }, [host], page));
  });

  it('reads back only a link the swap carries, which the link check then checks as it checks a loaded one', () => {
    const swap = meetingPointSwap(top, [host], page);
    assert.equal(swappedLink(page, page), undefined, 'the consent page alone');
    assert.equal(swappedLink(`${page}#x`, page), undefined);
    assert.equal(swappedLink(`${swap?.url}#x`, page), undefined, 'a fragment on top');
    assert.equal(
      swappedLink('https://evil.example.com/page/pair.html?meetingPoint=a&path=/pair/b&fragment=c', page),
      undefined,
    );
    for (const query of [
      'meetingPoint=a.example&path=/pair/b',
      'meetingPoint=a.example&fragment=c',
      'path=/pair/b&fragment=c',
      'meetingPoint=a.example%2Fx&path=/pair/b&fragment=c',
      'meetingPoint=a.example&path=/other&fragment=c',
      'meetingPoint=a.example&path=/pair/b%3Fq&fragment=c',
      'meetingPoint=a.example&path=/pair/b&fragment=c%23d',
      'meetingPoint=a.example&path=/pair/b&fragment=',
    ]) {
      assert.equal(swappedLink(`${page}?${query}`, page), undefined, query);
    }
    const link = 'K'.repeat(22);
    const code = 'c'.repeat(43);
    const remote = remoteLinkText({ id: link, code, agent: 'my-agent', forMs: HOUR, sites: 'w:crm.example.com' }, host);
    const carried = swappedLink(meetingPointSwap({ ...top, url: remote }, [host], page)?.url ?? '', page);
    assert.equal(carried, remote);
    const check = { url: carried ?? '', port: 9340, agentTab: false, attached: false, hubs: [host] };
    assert.equal(pairingLinkIn(check)?.id, link);
    assert.equal(pairingLinkIn({ ...check, agentTab: true }), undefined, "an agent's tab pairs nothing");
  });
});

describe('the card before the first change on a site (AT11)', () => {
  const NOW = new Date(2026, 11, 18, 9, 0);
  const t0 = NOW.getTime();
  const until = new Date(2026, 11, 18, 10, 45).toISOString();
  const card = (state: PairPrompt['state'], more: Partial<PairPrompt> = {}): PagePrompt => ({
    tabId: 12,
    link: '',
    state,
    agent: 'my-agent',
    until,
    site: 'crm.example.com',
    ...more,
  });

  it('asks with the J3 words, and turns Allow on 1.5 s after it shows', () => {
    const model = pageState(card('first-write'), PAGE_START_MODEL, t0);
    assert.equal(model.shown, 'first-write');
    const early = pageView(model, NOW);
    assert.equal(early.title, 'my-agent wants to change crm.example.com');
    assert.equal(early.lead, 'In this browser. Until now it could only look.');
    assert.deepEqual(early.notice, {
      tone: 'warning',
      head: 'It could then act as you there until 10:45',
      text: 'It could save, edit and delete. Without an answer in 5 minutes, it stays read-only and asks again later.',
    });
    assert.equal(early.allow, 'Allow changes');
    assert.equal(early.refuse, 'Keep it read-only');
    assert.equal(early.allowOff, true);
    assert.equal(early.wakeAt, t0 + ARM_MS);
    const later = pageView(model, new Date(t0 + ARM_MS));
    assert.equal(later.allowOff, false);
    assert.equal(pageState(card('first-write'), model, t0 + 500).armsAt, t0 + ARM_MS, 'read again, it keeps its wait');
  });

  it('sends Allow or Refuse once, and says how the ask ended', () => {
    const model = pageState(card('first-write'), PAGE_START_MODEL, t0);
    const allow = onAllow(model);
    assert.deepEqual(allow.send, { kind: 'pairAnswer', allow: true });
    assert.equal(onAllow(allow.model).send, undefined, 'a second click sends nothing');
    assert.equal(pageView(allow.model, NOW).status, 'Sending your answer…');
    assert.deepEqual(onRefuse(model).send, { kind: 'pairAnswer', allow: false });
    const words = (state: PairPrompt['state']): [string, string] => {
      const view = pageView(pageState(card(state), allow.model, t0 + 2_000), NOW);
      assert.equal(view.allow, undefined, `${state} offers nothing`);
      return [view.title, view.detail];
    };
    assert.deepEqual(words('allowed'), [
      'my-agent can now change things on crm.example.com.',
      'Until its access ends at 10:45. You can close this tab.',
    ]);
    assert.deepEqual(words('refused'), [
      'my-agent can still only look at crm.example.com.',
      'It was told. You can close this tab.',
    ]);
    assert.deepEqual(words('expired'), [
      'No answer, so my-agent can still only look at crm.example.com.',
      'It was told, and asks again the next time it tries to change something there. You can close this tab.',
    ]);
    assert.deepEqual(words('unknown'), ["my-agent's access has ended.", 'Nothing changed. You can close this tab.']);
    assert.equal(pageState(card('first-write'), allow.model, t0 + 2_000).shown, 'sending', 'until the answer lands');
  });
});

describe('a first change answered on a device', () => {
  it('says so on the card left open here, with what it can do now, whatever the card said before', () => {
    const now = new Date(2026, 11, 18, 9, 0);
    const until = new Date(2026, 11, 18, 10, 45).toISOString();
    const card = { tabId: 12, link: '', agent: 'my-agent', until, site: 'crm.example.com' };
    for (const before of ['first-write', 'confirming', 'unavailable', 'holding', 'failed'] as const) {
      const model = pageState({ ...card, state: before }, PAGE_START_MODEL, now.getTime());
      const said = (state: 'allowed' | 'refused') => {
        const { title, detail, allow, refuse } = pageView(pageState({ ...card, state, by: 'iPhone' }, model), now);
        assert.deepEqual([title, allow, refuse], ['Answered from iPhone', undefined, undefined], before);
        return detail;
      };
      assert.match(said('allowed'), /^my-agent can now change things on crm\.example\.com, until .+ 10:45\./);
      assert.match(said('allowed'), /If that was not you, .*choose End, then remove that device/);
      assert.match(said('refused'), /^my-agent can still only look at crm\.example\.com\./);
    }
  });
});

describe('tabrika pair', () => {
  it('reads its options', () => {
    assert.deepEqual(
      parsePairArgs([
        'my-agent',
        '--token-file',
        '/x/t.json',
        '--for',
        '2h',
        '--expect',
        'chrome',
        '--read',
        'example.com',
      ]),
      {
        agent: 'my-agent',
        tokenFile: '/x/t.json',
        forMs: 2 * HOUR,
        expect: 'chrome',
        sites: SITES,
        notes: [],
      },
    );
    assert.match(String(parsePairArgs(['my-agent'])), /--token-file/);
    assert.match(String(parsePairArgs(['bad name', '--token-file', 'x'])), /name the agent/);
    assert.match(String(parsePairArgs(['my-agent', '--token-file', 'x', '--for', 'soon'])), /duration/);
  });

  it('refuses a token file others can read', () => {
    const loose = join(folder, 'loose.json');
    const file = {
      v: 1,
      relay: 'http://127.0.0.1:9340',
      pairing: 'I'.repeat(22),
      token: 't'.repeat(43),
      agent: 'my-agent',
    };
    writeFileSync(loose, JSON.stringify(file), { mode: 0o644 });
    assert.throws(() => readTokenFile(loose), /readable by others/);
  });

  it('refuses a token file that exists or is a link, before asking the relay', async () => {
    const existing = join(folder, 'there.json');
    writeFileSync(existing, '{}');
    const link = join(folder, 'link.json');
    symlinkSync(join(folder, 'nowhere.json'), link);
    assert.match(tokenFileProblem(existing) ?? '', /already exists/);
    assert.match(tokenFileProblem(link) ?? '', /already exists/);
    assert.match(tokenFileProblem(join(folder, 'no-folder', 't.json')) ?? '', /does not exist/);
    assert.equal(tokenFileProblem(join(folder, 'new.json')), undefined);
    let asked = 0;
    const io = fakeIo(async () => {
      asked++;
      return new Response('{}', { status: 500 });
    });
    assert.equal(await pair({ agent: 'my-agent', tokenFile: link }, 9340, io), 2);
    assert.equal(asked, 0);
  });

  it('writes the token file once allowed, mode 600, then acks', async () => {
    const tokenFile = join(folder, 'my-agent.json');
    const token = 't'.repeat(43);
    const id = 'I'.repeat(22);
    const reads = [{ state: 'waiting' }, { state: 'allowed', browser: 'Chrome', until: 'later', token }];
    const calls: string[] = [];
    const io = fakeIo(async (url, init) => {
      calls.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);
      if (String(url).endsWith('/pair')) {
        return Response.json(
          {
            id,
            link: `http://127.0.0.1:9340/pair/${id}#code`,
            claim: 'k'.repeat(43),
            codeUntil: new Date(Date.now() + CODE_MS).toISOString(),
          },
          { status: 201 },
        );
      }
      if (String(url).endsWith('/ack')) return Response.json({ acked: true });
      return Response.json(reads.shift());
    });
    assert.equal(await pair({ agent: 'my-agent', tokenFile }, 9340, io), 0);
    assert.deepEqual(calls, ['POST /pair', `GET /pair/${id}/state`, `GET /pair/${id}/state`, `POST /pair/${id}/ack`]);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.deepEqual(readTokenFile(tokenFile), {
      v: 1,
      relay: 'http://127.0.0.1:9340',
      pairing: id,
      token,
      agent: 'my-agent',
      port: 9340,
    });
    assert.ok(!io.lines.join('\n').includes(token), 'the token is never printed');
  });

  it('fails naming why when the person refuses or the link expires', async () => {
    for (const [answer, words] of [
      [{ state: 'refused' }, /refused/],
      [{ state: 'expired' }, /10 minutes/],
      [{ state: 'ended', why: 'allowed in Brave, not in the expected edge' }, /expected edge/],
    ] as const) {
      const io = fakeIo(async (url) =>
        String(url).endsWith('/pair')
          ? Response.json(
              { id: 'I'.repeat(22), link: 'l', claim: 'c', codeUntil: new Date(Date.now() + CODE_MS).toISOString() },
              { status: 201 },
            )
          : Response.json(answer),
      );
      assert.equal(await pair({ agent: 'my-agent', tokenFile: join(folder, `${answer.state}.json`) }, 9340, io), 3);
      assert.match(io.errors.join('\n'), words);
    }
  });
});

describe('a paired agent whose pairing ended', () => {
  it('is told so, not that another program took the port', async () => {
    const relay = await startRelay();
    try {
      const tokenFile = join(folder, 'ended.json');
      const file = {
        v: 1,
        relay: `http://127.0.0.1:${relay.config.port}`,
        pairing: 'E'.repeat(22),
        token: 't'.repeat(43),
        agent: 'my-agent',
      };
      writeFileSync(tokenFile, JSON.stringify(file), { mode: 0o600 });
      const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
      // async: the relay answers from this process, so a blocking spawn would starve it
      const run = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [cli, 'status'],
          {
            encoding: 'utf8',
            env: { ...process.env, TABRIKA_TOKEN_FILE: tokenFile, TABRIKA_HOME: join(folder, 'unused') },
            timeout: 20_000,
          },
          (error, _stdout, stderr) => resolve({ status: error === null ? 0 : (error.code as number | null), stderr }),
        );
      });
      assert.equal(run.status, 3, run.stderr);
      assert.match(run.stderr, /your pairing has ended/);
      assert.ok(!run.stderr.includes(file.token));
    } finally {
      await relay.stop();
    }
  });
});

function fakeIo(answer: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>): PairIo & {
  lines: string[];
  errors: string[];
} {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    fetch: answer as typeof fetch,
    sleep: async () => {},
    now: Date.now,
    out: (line) => lines.push(line),
    err: (line) => errors.push(line),
    lines,
    errors,
  };
}
