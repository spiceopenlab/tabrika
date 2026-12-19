import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { Logic, Shown } from '../extension/page/logic.d.ts';
import * as pageCode from '../extension/src/pairing.ts';
import {
  ACCESS_ITEM,
  askText,
  changeText,
  choose,
  EMPTY_ITEM,
  endedBy,
  endItems,
  firstChoice,
  forgotBy,
  type GrantAsk,
  type GrantChoice,
  grantFrom,
  keepsSending,
  lengthMenu,
  localAgentsIn,
  localAllowed,
  menuItems,
  narrow,
  newInstallId,
  onAllow,
  onCancel,
  onRefuse,
  type PageModel,
  type PageShown,
  pageState,
  pageView,
  pairingLinkIn,
  remoteFragment,
  remoteLinkText,
  whenText,
} from '../extension/src/pairing.ts';
import type { PairPrompt } from '../extension/src/protocol.ts';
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
        `End my-agent: crm.example.com (write), mail.example.com (read) · until ${whenText(friday, now)} · closes 2 tabs`,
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
      `End reporter: crm.example.com (write), ${host} (read) · until ${whenText(until, now)} · closes 3 tabs`,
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
    // Allow on a remote link's ask: the page shows the wait for the agent, then the number, as they come.
    assert.equal(page.keepsSending('ask', 'ask'), true, 'the ask again: the Allow is still on its way');
    assert.equal(page.keepsSending('ask', 'connecting'), false, 'connecting shows');
    assert.equal(page.keepsSending('ask', 'check'), false, 'the number shows');
    assert.equal(page.keepsSending('ask', 'meeting-point-down'), false);
    // Cancel while it waits for the agent: the same state again is the Cancel on its way; how it ended shows.
    assert.equal(page.keepsSending('connecting', 'connecting'), true, 'connecting again is ignored');
    assert.equal(page.keepsSending('connecting', 'refused'), false);
    // Same number, and a local agent's Allow.
    assert.equal(page.keepsSending('check', 'check'), true);
    assert.equal(page.keepsSending('check', 'allowed'), false);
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
    const check = { url, port: 9340, agentTab: false, attached: false, meetingPoint: host };
    assert.deepEqual(pairingLinkIn(check)?.remote, { agent: 'my-agent', forMs: HOUR, host, sites });
    const older = remoteLinkText({ id: link, code, agent: 'my-agent', forMs: HOUR }, host);
    assert.equal(older, `https://${host}/pair/${link}#${code}.my-agent.3600`);
    assert.deepEqual(pairingLinkIn({ ...check, url: older })?.remote, { agent: 'my-agent', forMs: HOUR, host });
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

  it('gives nothing to send when every box is unticked, so Allow is off (AT6)', () => {
    let model = asking();
    for (const { host } of ask.sites) model = choose(model, { kind: 'kept', host, kept: false });
    assert.equal(narrow(ask, model.choice as GrantChoice), undefined);
    const view = pageView(model);
    assert.equal(view.allowOff, true);
    assert.equal(view.hint, 'Tick at least one site, or Refuse');
    assert.equal(view.choice?.summary, "You changed the agent's ask: 3 sites removed");
    const step = onAllow(model);
    assert.equal(step.send, undefined);
    assert.equal(step.model.shown, 'ask');
  });

  it('never gives Write on a site asked Read, nor a site not asked, whatever the boxes and menus (AT6)', () => {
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
    // the page's own changes: a Read site has no Write to pick, a host not asked and a length off the menu do nothing
    let model = asking();
    model = choose(model, { kind: 'write', host: 'mail.example.com', write: true });
    model = choose(model, { kind: 'kept', host: 'evil.example.com', kept: true });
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
    assert.equal(pageView(model).choice?.summary, undefined, 'no summary before a change');
    model = choose(model, { kind: 'write', host: 'crm.example.com', write: false });
    model = choose(model, { kind: 'kept', host: 'docs.example.com', kept: false });
    model = choose(model, { kind: 'length', forMs: 15 * MINUTE });
    const view = pageView(model);
    assert.equal(
      view.choice?.summary,
      "You changed the agent's ask: 1 site removed, 1 lowered to Read, 15 minutes instead of 1 hour",
    );
    assert.deepEqual(
      view.choice?.sites.map(({ host, kept, write, words }) => [host, kept, write, words]),
      [
        ['crm.example.com', true, false, 'Opens and reads pages; forms and saves are blocked'],
        ['docs.example.com', false, false, 'Opens and reads pages; forms and saves are blocked'],
        ['mail.example.com', true, false, 'Opens and reads pages; forms and saves are blocked'],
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
    model = choose(model, { kind: 'write', host: 'crm.example.com', write: true });
    assert.equal(pageView(model).choice?.sites[0]?.words, 'Also sends forms and saves changes', 'raised back to Write');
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
    const why = 'Write on a site asked Read: mail.example.com';
    const model = pageState(prompt({ state: 'answer-refused', why }), sent);
    assert.equal(model.shown, 'answer-refused');
    const view = pageView(model);
    assert.equal(view.why, why);
    assert.equal(view.detail, 'Nothing was paired. Ask the agent for a new link.');
    assert.equal(view.allow, undefined, 'nothing more to answer here');
  });

  it('stays sending until the relay moves past the state it answered, then shows the next', () => {
    const sent = onAllow(pageState(prompt({ host: 'tabrika.example.com' }))).model;
    assert.equal(pageState(prompt({ host: 'tabrika.example.com' }), sent).shown, 'sending', 'the ask, read again');
    const connecting = pageState(prompt({ state: 'connecting', host: 'tabrika.example.com' }), sent);
    assert.equal(connecting.shown, 'connecting');
    assert.equal(pageView(connecting).cancel, true);
    const cancelled = onCancel(connecting);
    assert.deepEqual(cancelled.send, { kind: 'pairCancel' });
    const check = pageState(prompt({ state: 'check', check: '482 913' }), connecting);
    assert.deepEqual(onAllow(check).send, { kind: 'pairConfirm', same: true });
    assert.deepEqual(onRefuse(check).send, { kind: 'pairConfirm', same: false });
    assert.equal(pageView(check).number, '482 913');
    assert.equal(pageState(null, check).shown, 'restarted', 'the link lost while it still moves');
    const allowed = pageState(prompt({ state: 'allowed' }), check);
    assert.equal(pageState(null, allowed).shown, 'allowed', 'an ended page stays');
    assert.equal(pageState(null).shown, 'loading', 'nothing said yet');
  });

  it("keeps the person's picks while the page reads the same ask again, and starts over on another", () => {
    let model = asking();
    model = choose(model, { kind: 'kept', host: 'docs.example.com', kept: false });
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
    assert.equal(allowed.title, 'my-agent can use crm.example.com (read) and mail.example.com (read) until 10:45.');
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

  it('writes the ask with no product name (AT26)', () => {
    const view = pageView(pageState(prompt({ browser: undefined })));
    const text = [view.title, view.detail, view.hint ?? '', ...(view.choice?.sites.map(({ words }) => words) ?? [])]
      .join(' ')
      .replace(/my-agent/g, '');
    const capitalised = new Set(text.match(/\b[A-Z][A-Za-z]*\b/g) ?? []);
    assert.deepEqual([...capitalised].sort(), ['Allow', 'Also', 'In', 'It', 'Nothing', 'Opens', 'Refuse']);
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

describe("the page's hold on pairing.ts", () => {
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
      onCancel: 'function',
    } as const satisfies Record<keyof Logic, 'function' | 'object'>;
    const exported: Record<string, unknown> = { ...pageCode };
    for (const [name, kind] of Object.entries(kinds)) assert.equal(typeof exported[name], kind, name);
    const page: Logic = pageCode;
    assert.equal(page.pageState, pageState);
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
      'connecting',
      'check',
      'mismatch',
      'meeting-point-down',
      'stopped',
      'restarted',
      'local',
      'local-all',
      'answer-refused',
      'no-sites',
      'no-access',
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
