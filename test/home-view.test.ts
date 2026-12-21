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
} from '../extension/src/home-view.ts';
import * as pairingCode from '../extension/src/pairing.ts';
import { ARM_MS, whenText } from '../extension/src/pairing.ts';
import { asking, type Grants, INVOICE, inMinutes, NOW, PAIRINGS, RESEARCH, site, state } from './home-parts.ts';

/** The page once it was given `given`, and the page after its asks' Allow turned on. */
const shown = (given: HomeState, now = NOW): HomeModel => homeRead(HOME_START, given, now);
const view = (model: HomeModel, now = NOW): HomeView => homeView(model, now, whenText);

describe('the home page', () => {
  const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
  const waiting = state({ pairings: PAIRINGS, grants });
  const until = waiting.asks[0]?.until ?? '';
  const allow = { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until, allow: true } as const;
  const later = NOW + HOME_ARM_MS;

  it('the first time, says in one sentence what Tabrika waits for, and shows no Stop all and no list', () => {
    const page = view(shown(state()));
    assert.deepEqual(page.working?.rows, []);
    assert.equal(page.working?.none?.text, 'When an agent sends you a link, open it here to choose what it may do.');
    assert.deepEqual(
      [page.asks, page.working?.stopAll, page.known, page.notice],
      [undefined, undefined, [], undefined],
    );
    assert.match(page.settings?.version ?? '', /^Tabrika 0\.20\.0\b.*to update now, run: tabrika update$/);
  });

  it('shows each agent with its sites and its end, and Stop all from two on', () => {
    const page = view(shown(waiting));
    assert.deepEqual(
      page.working?.rows.map(({ name, until, text }) => [name, until, text]),
      [
        [
          'research-bot',
          `Until ${whenText(inMinutes(60), new Date(NOW))}`,
          'Changes crm.example.com, reads docs.example.com',
        ],
        ['invoice-helper', `Until ${whenText(inMinutes(90), new Date(NOW))}`, 'Changes bank.example.com'],
      ],
    );
    assert.deepEqual(page.working?.stopAll, { off: false, busy: false, text: 'Stop all 2', of: 'all' });
    assert.equal(view(shown(state({ pairings: PAIRINGS.slice(0, 1) }))).working?.stopAll, undefined);
  });

  it('one ask says who wants to change what and until when; two are a list under their count', () => {
    const [ask] = view(shown(waiting)).asks?.rows ?? [];
    assert.equal(ask?.title, 'research-bot wants to change crm.example.com');
    assert.ok(ask?.text.includes(whenText(new Date(NOW + ASK_MS).toISOString(), new Date(NOW))), ask?.text);
    const both = [...grants, asking(INVOICE, 'invoice-helper', 'bank.example.com')];
    const two = view(shown(state({ pairings: PAIRINGS, grants: both }))).asks;
    assert.equal(two?.title, '2 agents are waiting for you');
    assert.deepEqual(two?.rows.map(({ about }) => about).sort(), [
      'invoice-helper on bank.example.com',
      'research-bot on crm.example.com',
    ]);
    const same = state({
      pairings: PAIRINGS,
      grants: [asking(RESEARCH, 'research-bot', 'crm.example.com', 'crm2.example.com')],
    });
    assert.equal(view(shown(same)).asks?.title, '2 asks wait for you', 'one agent that asks twice is one agent');
  });

  it('while the relay is away says so and what to do, and shows no agent at work', () => {
    const page = view(shown(state({ pairings: PAIRINGS, grants, link: 'down' })));
    assert.equal(page.notice?.title, 'Tabrika is not connected');
    assert.match(page.notice?.text ?? '', /tabrika status/);
    assert.deepEqual([page.asks, page.working], [undefined, undefined]);
    for (const given of [null, undefined]) {
      const silent = view(homeRead(shown(waiting), given, NOW));
      assert.ok(silent.notice, 'no answer is said too');
      assert.deepEqual(
        [silent.asks, silent.working, silent.known, silent.settings],
        [undefined, undefined, [], undefined],
      );
    }
  });

  it('Allow changes answers nothing before the ask showed for 1.5 s, as on its card; Keep it at Read does at once', () => {
    assert.equal(HOME_ARM_MS, ARM_MS);
    const model = shown(waiting);
    assert.deepEqual(view(model).asks?.rows[0]?.answers, {
      allow: { off: true, busy: false },
      keep: { off: false, busy: false },
    });
    assert.equal(view(model).wakeAt, later, 'the page draws again when it turns on');
    assert.equal(homePress(model, allow, later - 1).send, undefined);
    assert.deepEqual(homePress(model, { ...allow, allow: false }, NOW).send, { ...allow, allow: false });
    assert.deepEqual(homePress(model, allow, later).send, allow);
    assert.deepEqual(view(model, later).asks?.rows[0]?.answers?.allow, { off: false, busy: false });
  });

  it('a button that was used waits for its change: a second click sends nothing, on it or on its pair', () => {
    const { model } = homePress(shown(waiting), allow, later);
    assert.equal(homePress(model, allow, later + 1).send, undefined);
    assert.equal(homePress(model, { ...allow, allow: false }, later + 1).send, undefined);
    const again = homeRead(homePressed(model, allow, 'done'), waiting, later + 2);
    assert.equal(view(again, later + 2).asks?.rows[0]?.answers?.allow.busy, true, 'still so until the change shows');
    assert.deepEqual(homePress(again, allow, later + HOME_BUSY_MS).send, allow, 'and free again when none came');
  });

  it('Stop waits alone; Stop all waits with every Stop, and sends nothing twice', () => {
    const one = homePress(shown(waiting), { kind: 'homeStop', pairing: INVOICE }, NOW).model;
    assert.deepEqual(
      view(one).working?.rows.map(({ stop }) => stop?.busy),
      [false, true],
    );
    assert.equal(view(one).working?.stopAll?.busy, false);
    const all = homePress(one, { kind: 'homeStopAll', of: 'all' }, NOW).model;
    assert.equal(view(all).working?.stopAll?.busy, true);
    assert.equal(homePress(all, { kind: 'homeStopAll', of: 'all' }, NOW).send, undefined);
  });

  it('an ask answered elsewhere while the page is open goes from it, and the page says how it ended', () => {
    const allowed: Grants = [{ id: RESEARCH, agent: 'research-bot', writeAllowed: ['crm.example.com'], writeAsks: [] }];
    const yes = homeRead(shown(waiting), state({ pairings: PAIRINGS, grants: allowed }), NOW + 1);
    assert.equal(view(yes).asks, undefined);
    assert.equal(yes.said, 'research-bot can now change crm.example.com.');
    const no = homeRead(shown(waiting), state({ pairings: PAIRINGS }), NOW + 1);
    assert.equal(no.said, 'research-bot stays at Read on crm.example.com.');
    assert.equal(homePress(yes, allow, later).send, undefined, 'a click that lands after it went sends nothing');
    assert.match(homePressed(yes, allow, 'gone').said, /answered already/, 'one under way found nothing to do');
  });

  it("a pairing that ended under the person's click: the page says so, and its row is gone", () => {
    const stop = { kind: 'homeStop', pairing: INVOICE } as const;
    const { model } = homePress(shown(waiting), stop, NOW);
    const late = homePressed(model, stop, 'gone');
    assert.match(late.said, /had ended/);
    const after = homeRead(late, state({ pairings: PAIRINGS.slice(0, 1), grants }), NOW + 1);
    assert.deepEqual(
      view(after).working?.rows.map(({ name }) => name),
      ['research-bot'],
    );
    assert.equal(after.said, 'invoice-helper has stopped.');
    assert.deepEqual(after.busy, {});
  });

  it('says when a click changed nothing: the relay went away, or nothing answered', () => {
    const { model } = homePress(shown(waiting), { kind: 'homeStopAll', of: 'all' }, NOW);
    assert.match(homePressed(model, { kind: 'homeStopAll', of: 'all' }, 'down').said, /not connected/);
    const silent = homePressed(model, { kind: 'homeStopAll', of: 'all' }, undefined);
    assert.match(silent.said, /did not answer/);
    assert.equal(view(silent).working?.stopAll?.busy, false, 'and the button can be used again');
  });

  it('an Allow the computer is asked about shows where it waits, with no button', () => {
    for (const standing of ['confirming', 'holding', 'unavailable', 'failed'] as const) {
      const [ask] = view(shown(state({ pairings: PAIRINGS, grants, standing: () => standing }))).asks?.rows ?? [];
      assert.equal(ask?.answers, undefined, standing);
      assert.ok((ask?.text ?? '') !== '', standing);
    }
  });

  it('the switch shows what the relay holds, waits while the computer is asked, and goes with the check', () => {
    const on = shown(state({ osCheck: { on: true, available: true } }));
    assert.equal(view(on).settings?.check?.on, true);
    const { model } = homePress(on, { kind: 'homeCheck', on: false }, NOW);
    assert.deepEqual([view(model).settings?.check?.on, view(model).settings?.check?.busy], [true, true]);
    const asked = homeRead(model, state({ osCheck: { on: true, available: true }, osAsking: true }), NOW);
    const answered = homePressed(asked, { kind: 'homeCheck', on: false }, 'done');
    assert.equal(homePress(answered, { kind: 'homeCheck', on: false }, NOW).send, undefined);
    const kept = homeRead(answered, state({ osCheck: { on: true, available: true } }), NOW);
    assert.match(kept.said, /stays on/, 'a no of the computer is said');
    assert.equal(view(kept).settings?.check?.busy, false);
    assert.equal(view(shown(state({ osCheck: undefined }))).settings?.check, undefined);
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
      assert.equal(row.stop?.pairing, pairings[at]?.id);
      for (const { host } of sites) assert.ok(row.text.includes(host), `${row.name} ${host}`);
    }
    assert.equal((homePlan({ kind: 'homeStopAll', of: 'all' }, state({ pairings })) as unknown[]).length, 30);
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
      page.asks?.rows[0]?.title,
      page.working?.rows[0]?.name,
      page.known.find(({ what }) => what === 'key')?.name,
    ];
    for (const text of said) {
      assert.ok(text !== undefined && text.length < 400, 'bounded');
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u);
      assert.ok(text.startsWith('<b onclick="x">bot</b>'), 'as text, not as markup');
    }
    // the buttons name the pairing and the ask by what the relay calls them, never by the words shown
    assert.equal(page.working?.rows[0]?.stop?.pairing, RESEARCH);
    assert.deepEqual([page.asks?.rows[0]?.pairing, page.asks?.rows[0]?.site], [RESEARCH, host]);
    assert.equal(plain('‮gnol‬', 10), 'gnol');
  });

  it("the browser's name is trimmed, without control characters and at most 40 characters; none gives today's name", () => {
    assert.equal(cleanName('  Work\u0000 ‮laptop\n'), 'Work laptop');
    assert.equal([...cleanName('🌶'.repeat(60))].length, BROWSER_NAME_MAX);
    assert.equal(cleanName(' ​\n '), '');
    assert.equal(view(shown(state({}, NOW, 'Work laptop'))).lead, 'Agents you let use your browser, Work laptop.');
    assert.equal(view(shown(state())).lead, 'Agents you let use your browser, Google Chrome (ana@example.com).');
  });
});

describe("the page's hold on home-view.ts and pairing.ts", () => {
  it('finds there each name the page runs, of the kind it runs it as', () => {
    // The names of the page's `Logic` and `Times` (extension/page/home-logic.d.ts), each with its kind: the type check
    // holds these lists to them, the run to the files, so a rename on either side turns red instead of blanking the page.
    const kinds = {
      HOME_START: 'object',
      HOME_AT: 'string',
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
