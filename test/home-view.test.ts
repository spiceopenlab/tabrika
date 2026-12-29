import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Agent, Ask, Known, Logic, Times, View } from '../extension/page/home-logic.d.ts';
import { ASK_MS } from '../extension/src/grant-rules.ts';
import { type HomeState, homePlan } from '../extension/src/home.ts';
import * as viewCode from '../extension/src/home-view.ts';
import {
  type AgentView,
  type AskView,
  BROWSER_NAME_MAX,
  cleanName,
  HOME_ARM_MS,
  HOME_BUSY_MS,
  HOME_START,
  type HomeModel,
  type HomeView,
  homePress,
  homePressed,
  homeRead,
  homeView,
  type KnownView,
  plain,
  SETTINGS,
} from '../extension/src/home-view.ts';
import * as pairingCode from '../extension/src/pairing.ts';
import { ARM_MS, askerId, whenText } from '../extension/src/pairing.ts';
import { asking, type Grants, INVOICE, inMinutes, NOW, PAIRINGS, RESEARCH, site, state } from './home-parts.ts';

/** The page once it was given `given`, and the page after its asks' Allow turned on. */
const shown = (given: HomeState, now = NOW): HomeModel => homeRead(HOME_START, given, now);
const view = (model: HomeModel, now = NOW): HomeView => homeView(model, now, whenText);
const settings = (model: HomeModel): HomeView => homeView(model, NOW, whenText, SETTINGS);

describe('the home page', () => {
  const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
  const waiting = state({ pairings: PAIRINGS, grants });
  const until = waiting.asks[0]?.until ?? '';
  const allow = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: true } as const;
  const later = NOW + HOME_ARM_MS;

  it('the first time, says in one sentence what Tabrika waits for, and shows no Stop all and no list', () => {
    const page = view(shown(state()));
    assert.deepEqual(page.working?.rows, []);
    assert.equal(page.working?.none, 'Nobody is using your browser. When an agent sends you a link, open it here.');
    assert.deepEqual([page.asks, page.working?.stopAll, page.known, page.notice], [[], undefined, [], undefined]);
    const before = state({ local: { 'my-agent': { all: false } } });
    assert.equal(view(shown(before)).working?.none, 'Nobody is using your browser.', 'and that alone later on');
    const version = settings(shown(state())).settings?.version ?? '';
    assert.match(version, /^Tabrika 0\.20\.\d\b.*run in a terminal: tabrika update$/);
  });

  it('shows each agent with its sites and its end, and Stop all from two on', () => {
    const page = view(shown(waiting));
    assert.deepEqual(
      page.working?.rows.map(({ name, until, lines }) => [name, until, lines]),
      [
        [
          'research-bot',
          `until ${whenText(inMinutes(60), new Date(NOW))}`,
          ['Changes crm.example.com', 'Reads docs.example.com'],
        ],
        ['invoice-helper', `until ${whenText(inMinutes(90), new Date(NOW))}`, ['Changes bank.example.com']],
      ],
    );
    assert.deepEqual(page.working?.stopAll, { off: false, busy: false });
    assert.equal(view(shown(state({ pairings: PAIRINGS.slice(0, 1) }))).working?.stopAll, undefined);
  });

  it('an agent of this computer has Stop too, and is not in the list of those allowed before while it works', () => {
    const local = { 'my-agent': { all: true }, 'idle-bot': { all: false } };
    const given = state({ pairings: PAIRINGS.slice(0, 1), atWork: ['my-agent', 'not-kept'], local });
    const page = view(shown(given));
    const action = { kind: 'homeStopLocal', agent: 'my-agent' } as const;
    assert.deepEqual(
      page.working?.rows.slice(1).map(({ name, lines, stop }) => [name, lines, stop?.action]),
      [
        ['my-agent', ['On this computer, with all your tabs'], action],
        ['not-kept', ['On this computer'], undefined],
      ],
    );
    assert.deepEqual(
      page.known.map(({ name }) => name),
      ['idle-bot'],
    );
    assert.ok(page.working?.stopAll, 'Stop all counts it');
    const { model, send } = homePress(shown(given), action, NOW);
    assert.deepEqual(send, action);
    assert.equal(view(model).working?.rows[1]?.stop?.busy, true);
    const now = state({ pairings: PAIRINGS.slice(0, 1), local, stopped: ['my-agent'] });
    const after = homeRead(model, now, NOW + 1);
    assert.equal(after.said, 'my-agent has stopped, and must ask again.');
    assert.deepEqual(
      view(after).known.map(({ name, text }) => [name, text]),
      [
        ['idle-bot', 'On this computer'],
        ['my-agent', 'On this computer. You stopped it, so it asks again'],
      ],
    );
    assert.equal(homeRead(shown(given), now, NOW + 1).said, '', 'one that leaves by itself is no news');
    const all = homePress(shown(given), { kind: 'homeStopAll' }, NOW).model;
    assert.deepEqual(
      view(all).working?.rows.map(({ stop }) => stop?.busy),
      [true, true, undefined],
    );
  });

  it('a tool in a folder is listed by both, at work or not, with its path and its Forget (0.28.0)', () => {
    const app = { tool: 'Claude Code', folder: '/Users/someone/my-shop' };
    const given = state({ atWork: ['tabrika-a', 'tabrika-b'], askers: [app], askerOf: () => app });
    const page = view(shown(given));
    assert.deepEqual(
      page.working?.rows.map(({ name, lines, stop }) => [name, lines, stop?.action]),
      ['tabrika-a', 'tabrika-b'].map((agent) => [
        agent,
        ['Claude Code in my-shop', 'On this computer'],
        { kind: 'homeStopLocal', agent },
      ]),
    );
    const which = askerId(app);
    const [row] = page.known;
    assert.deepEqual(
      [row?.name, row?.text, row?.path, row?.what, row?.which, page.known.length],
      ['Claude Code in my-shop', app.folder, app.folder, 'asker', which, 1],
    );
    const { model, send } = homePress(shown(given), { kind: 'homeForget', what: 'asker', which }, NOW);
    assert.deepEqual(send, { kind: 'homeForget', what: 'asker', which });
    assert.equal(view(model).known[0]?.forget.busy, true);
    assert.equal(homeRead(model, state(), NOW + 1).said, 'Claude Code in my-shop is forgotten.');
  });

  it('shows any folder as plain text, a long one without its middle and its last folder whole (0.28.0)', () => {
    const row = (folder: string) =>
      view(shown(state({ askers: [{ tool: 'Codex', folder }] }))).known[0] ?? assert.fail('no row');
    const odd = row('/w/<img src=x>');
    assert.deepEqual([odd.name, odd.text, odd.path], ['Codex in <img src=x>', '/w/<img src=x>', '/w/<img src=x>']);
    const turned = row('/w/a\u202egpj.app');
    assert.deepEqual([turned.name, turned.text], ['Codex in a[U+202E]gpj.app', '/w/a[U+202E]gpj.app']);
    const long = `/Users/someone/${'deep-folder/'.repeat(31)}the-last-folder`;
    assert.ok(long.length >= 398);
    const cut = row(long);
    assert.ok(cut.text.length <= 80 && cut.text.startsWith('/Users/…/'), cut.text);
    assert.ok(cut.text.endsWith('/the-last-folder'));
    assert.equal(cut.path, long, 'the whole path is there for who asks for it');
  });

  it('the settings are a view of their own, with what waits for the person above them too', () => {
    const agents = view(shown(waiting));
    assert.deepEqual([agents.turn, agents.settings], [{ text: 'Settings', href: '#settings' }, undefined]);
    const there = homeView(shown(waiting), NOW, whenText, agents.turn?.href);
    assert.deepEqual([there.working, there.known], [undefined, []]);
    assert.deepEqual([there.turn, there.asks], [{ text: 'Done', href: '#' }, agents.asks]);
    assert.ok(there.settings);
  });

  it('an ask says who wants to make changes where and how long it waits, by the minute; each has its own', () => {
    const model = shown(waiting);
    const [ask] = view(model).asks;
    assert.equal(ask?.title, 'research-bot wants to make changes on crm.example.com');
    const left = (now: number) => view(model, now).asks[0]?.left?.replace(/\u00a0/g, ' ');
    assert.deepEqual(
      [left(NOW), left(NOW + 60_001), left(NOW + ASK_MS - 1)],
      ['5 min left.', '4 min left.', '1 min left.'],
    );
    assert.equal(view(model, NOW + 10_000).wakeAt, NOW + 60_000, 'and is drawn again as a minute goes');
    assert.deepEqual(view(model, NOW + ASK_MS).asks, []);
    const both = [
      asking(RESEARCH, 'research-bot', 'crm.example.com', 'crm2.example.com'),
      asking(INVOICE, 'invoice-helper', 'bank.example.com'),
    ];
    const all = view(shown(state({ pairings: PAIRINGS, grants: both }))).asks;
    assert.deepEqual(all.map(({ about }) => about).sort(), [
      'invoice-helper on bank.example.com',
      'research-bot on crm.example.com',
      'research-bot on crm2.example.com',
    ]);
  });

  it('while the relay is away says so and what to do, and shows no agent at work', () => {
    const page = view(shown(state({ pairings: PAIRINGS, grants, link: 'down' })));
    assert.equal(page.notice?.title, 'Tabrika is not connected');
    assert.match(page.notice?.text ?? '', /tabrika status/);
    assert.deepEqual([page.asks, page.working], [[], undefined]);
    for (const given of [null, undefined]) {
      const silent = view(homeRead(shown(waiting), given, NOW));
      assert.ok(silent.notice, 'no answer is said too');
      assert.deepEqual([silent.asks, silent.working, silent.known, silent.settings], [[], undefined, [], undefined]);
    }
  });

  it('Allow changes answers nothing before the ask showed for 1.5 s, as on its card; Keep it read-only does at once', () => {
    assert.equal(HOME_ARM_MS, ARM_MS);
    const model = shown(waiting);
    assert.deepEqual(view(model).asks[0]?.answers, {
      allow: { off: true, busy: false },
      keep: { off: false, busy: false },
    });
    assert.equal(view(model).wakeAt, later, 'the page draws again when it turns on');
    assert.equal(homePress(model, allow, later - 1).send, undefined);
    assert.deepEqual(homePress(model, { ...allow, allow: false }, NOW).send, { ...allow, allow: false });
    assert.deepEqual(homePress(model, allow, later).send, allow);
    assert.deepEqual(view(model, later).asks[0]?.answers?.allow, { off: false, busy: false });
  });

  it('a button that was used waits for its change: a second click sends nothing, on it or on its pair', () => {
    const { model } = homePress(shown(waiting), allow, later);
    assert.equal(homePress(model, allow, later + 1).send, undefined);
    assert.equal(homePress(model, { ...allow, allow: false }, later + 1).send, undefined);
    const again = homeRead(homePressed(model, allow, 'done'), waiting, later + 2);
    assert.equal(view(again, later + 2).asks[0]?.answers?.allow.busy, true, 'still so until the change shows');
    assert.deepEqual(homePress(again, allow, later + HOME_BUSY_MS).send, allow, 'and free again when none came');
  });

  it('Stop waits alone; Stop all waits with every Stop, and sends nothing twice', () => {
    const one = homePress(shown(waiting), { kind: 'homeStop', pairing: INVOICE }, NOW).model;
    assert.deepEqual(
      view(one).working?.rows.map(({ stop }) => stop?.busy),
      [false, true],
    );
    assert.equal(view(one).working?.stopAll?.busy, false);
    const all = homePress(one, { kind: 'homeStopAll' }, NOW).model;
    assert.equal(view(all).working?.stopAll?.busy, true);
    assert.equal(homePress(all, { kind: 'homeStopAll' }, NOW).send, undefined);
  });

  it('an ask answered elsewhere while the page is open goes from it, and the page says how it ended', () => {
    const allowed: Grants = [{ id: RESEARCH, agent: 'research-bot', writeAllowed: ['crm.example.com'], writeAsks: [] }];
    const yes = homeRead(shown(waiting), state({ pairings: PAIRINGS, grants: allowed }), NOW + 1);
    assert.deepEqual(view(yes).asks, []);
    assert.equal(yes.said, 'research-bot can now change crm.example.com.');
    const no = homeRead(shown(waiting), state({ pairings: PAIRINGS }), NOW + 1);
    assert.equal(no.said, 'research-bot stays read-only on crm.example.com.');
    assert.equal(homePress(yes, allow, later).send, undefined, 'a click that lands after it went sends nothing');
    assert.match(
      homePressed(yes, allow, 'gone').trouble ?? '',
      /answered already/,
      'one under way found nothing to do',
    );
  });

  it("a pairing that ended under the person's click: the page says so, and its row is gone", () => {
    const stop = { kind: 'homeStop', pairing: INVOICE } as const;
    const { model } = homePress(shown(waiting), stop, NOW);
    const late = homePressed(model, stop, 'gone');
    assert.match(view(late).notice?.text ?? '', /had ended/);
    const after = homeRead(late, state({ pairings: PAIRINGS.slice(0, 1), grants }), NOW + 1);
    assert.deepEqual(
      view(after).working?.rows.map(({ name }) => name),
      ['research-bot'],
    );
    assert.equal(after.said, 'invoice-helper has stopped.');
    assert.deepEqual([after.busy, view(after).notice], [{}, undefined], 'and what changed takes its place');
  });

  it('says when a click changed nothing: the relay went away, or nothing answered', () => {
    const { model } = homePress(shown(waiting), { kind: 'homeStopAll' }, NOW);
    assert.match(view(homePressed(model, { kind: 'homeStopAll' }, 'down')).notice?.text ?? '', /not connected/);
    const silent = homeRead(homePressed(model, { kind: 'homeStopAll' }, undefined), waiting, NOW + 1);
    assert.match(view(silent).notice?.text ?? '', /did not answer/, 'still there once the page read how things stand');
    assert.equal(view(silent).working?.stopAll?.busy, false, 'and the button can be used again');
    assert.equal(view(homePress(silent, { kind: 'homeStopAll' }, NOW + 2).model).notice, undefined, 'gone at the next');
  });

  it('an Allow the computer is asked about shows where it waits, with no button', () => {
    for (const standing of ['confirming', 'holding', 'unavailable', 'failed'] as const) {
      const [ask] = view(shown(state({ pairings: PAIRINGS, grants, standing: () => standing }))).asks;
      assert.deepEqual([ask?.answers, ask?.left], [undefined, undefined], standing);
      assert.ok((ask?.text ?? '') !== '', standing);
    }
  });

  it('the switch shows what the relay holds, waits while the computer is asked, and goes with the check', () => {
    const on = shown(state({ osCheck: { on: true, available: true } }));
    assert.equal(settings(on).settings?.check?.on, true);
    const { model } = homePress(on, { kind: 'homeCheck', on: false }, NOW);
    assert.deepEqual([settings(model).settings?.check?.on, settings(model).settings?.check?.busy], [true, true]);
    const asked = homeRead(model, state({ osCheck: { on: true, available: true }, osAsking: true }), NOW);
    const answered = homePressed(asked, { kind: 'homeCheck', on: false }, 'done');
    assert.equal(homePress(answered, { kind: 'homeCheck', on: false }, NOW).send, undefined);
    const kept = homeRead(answered, state({ osCheck: { on: true, available: true } }), NOW);
    assert.match(kept.said, /stays on/, 'a no of the computer is said');
    assert.equal(settings(kept).settings?.check?.busy, false);
    assert.equal(settings(shown(state({ osCheck: undefined }))).settings?.check, undefined);
  });

  it('the switch for every agent of this computer is there with the relay or without it, and says what it gives', () => {
    for (const link of ['up', 'down'] as const) {
      const off = shown(state({ link }));
      const given = settings(off).settings?.every;
      assert.deepEqual([given?.on, given?.busy], [false, false], link);
      assert.match(
        given?.text ?? '',
        /in any folder, without asking you again.*never covers your own tabs, and an agent you stopped still asks/,
      );
      const { model, send } = homePress(off, { kind: 'homeEvery', on: true }, NOW);
      assert.deepEqual(send, { kind: 'homeEvery', on: true });
      const waits = settings(model).settings?.every;
      assert.deepEqual([waits?.on, waits?.busy], [false, true], 'it moves once the browser keeps it');
      assert.equal(homePress(model, { kind: 'homeEvery', on: true }, NOW).send, undefined, 'one click');
      const done = homePressed(
        homeRead(model, state({ link, every: true }), NOW),
        { kind: 'homeEvery', on: true },
        'done',
      );
      const now = settings(done).settings?.every;
      assert.deepEqual([now?.on, now?.busy], [true, false]);
      assert.match(done.said, /Every agent on this computer is allowed\./);
      assert.match(
        homeRead(done, state({ link }), NOW).said,
        /Every agent is no longer allowed\. Those you allowed by a folder or a name still are\./,
      );
    }
  });

  it('30 agents and 20 sites: each agent has its row and its own Stop, and each site is named', () => {
    const sites = Array.from({ length: 20 }, (_, at) => site(`site-${at}.example.com`, at % 2 === 0));
    const pairings = Array.from({ length: 30 }, (_, at) => ({
      id: String(at).padStart(22, '0'),
      agent: `agent-${at}`,
      until: inMinutes(60 + at),
      sites,
    }));
    const page = view(shown(state({ pairings })));
    assert.equal(page.working?.rows.length, 30);
    assert.equal(new Set(page.working?.rows.map(({ key }) => key)).size, 30);
    for (const [at, row] of (page.working?.rows ?? []).entries()) {
      assert.deepEqual(row.stop?.action, { kind: 'homeStop', pairing: pairings[at]?.id });
      for (const { host } of sites) assert.ok(row.lines.join('\n').includes(host), `${row.name} ${host}`);
    }
    assert.equal((homePlan({ kind: 'homeStopAll' }, state({ pairings })) as unknown[]).length, 30);
  });

  it('a hostile name is text of one line, bounded, with nothing unseen in it, and decides nothing', () => {
    const hostile = `<b onclick="x">bot</b>‮⁦​\n\u0007${'x'.repeat(5_000)}`;
    const host = `${'y'.repeat(4_000)}.example.com`;
    const given = state({
      pairings: [{ id: RESEARCH, agent: hostile, until: inMinutes(60), sites: [site(host, true)] }],
      grants: [asking(RESEARCH, hostile, host)],
      local: { __proto__x: { all: false } },
      saved: [{ fingerprint: 'print', name: hostile, since: 'not a day' }],
    });
    const page = view(shown(given));
    const said = [
      page.asks[0]?.title,
      page.working?.rows[0]?.name,
      page.known.find(({ what }) => what === 'key')?.name,
    ];
    for (const text of said) {
      assert.ok(text !== undefined && text.length < 400, 'bounded');
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u);
      assert.ok(text.startsWith('<b onclick="x">bot</b>'), 'as text, not as markup');
    }
    // the buttons name the pairing and the ask by what the relay calls them, never by the words shown
    assert.deepEqual(page.working?.rows[0]?.stop?.action, { kind: 'homeStop', pairing: RESEARCH });
    assert.deepEqual([page.asks[0]?.pairing, page.asks[0]?.site], [RESEARCH, host]);
    assert.equal(plain('‮gnol‬', 10), 'gnol');
  });

  it("the browser's name is trimmed, without control characters and at most 40 characters; none gives today's name", () => {
    assert.equal(cleanName('  Work\u0000 ‮laptop\n'), 'Work laptop');
    assert.equal([...cleanName('🌶'.repeat(60))].length, BROWSER_NAME_MAX);
    assert.equal(cleanName(' ​\n '), '');
    const named = (typed: string) => settings(shown(state({}, NOW, typed))).settings;
    assert.equal(named('Work laptop')?.typed, 'Work laptop');
    assert.deepEqual([named('')?.typed, named('')?.own], ['', 'Google Chrome (ana@example.com)']);
  });
});

describe("the page's hold on home-view.ts and pairing.ts", () => {
  it('finds there each name the page runs, of the kind it runs it as', () => {
    // The names of the page's `Logic` and `Times` (extension/page/home-logic.d.ts), each with its kind: the type check
    // holds these lists to them, the run to the files, so a rename on either side turns red instead of blanking the page.
    const kinds = {
      HOME_START: 'object',
      HOME_AT: 'string',
      hubAddress: 'function',
      homeRead: 'function',
      homePress: 'function',
      homePressed: 'function',
      homeView: 'function',
    } as const satisfies Record<keyof Logic, 'function' | 'object' | 'string'>;
    const exported: Record<string, unknown> = { ...viewCode };
    for (const [name, kind] of Object.entries(kinds)) assert.equal(typeof exported[name], kind, name);
    const page: Logic = viewCode;
    assert.equal(page.homeView, homeView);
    const times: Times = pairingCode;
    assert.equal(times.whenText, whenText);
    // what the page draws is what the view gives, part by part
    const drawn: View = view(shown(state({ pairings: PAIRINGS })));
    const rows: { ask: (one: AskView) => Ask; agent: (one: AgentView) => Agent; known: (one: KnownView) => Known } = {
      ask: (one) => one,
      agent: (one) => one,
      known: (one) => one,
    };
    assert.deepEqual(drawn.working?.rows.map(rows.agent), drawn.working?.rows);
  });
});
