// What the home page draws of the hubs (0.20.0): who may ask to use this browser, each hub's switch, the list in the
// settings, the dialogs, and the consent page of a link whose hub is off. Who may switch or change one is test/hubs-extension.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HubDialogView, HubLogic, Hubs, Who } from '../extension/page/home-logic.d.ts';
import type { HomeHub, HomeParts, HomeState } from '../extension/src/home.ts';
import {
  HOME_ARM_MS,
  HOME_START,
  type HomeModel,
  homePress,
  homePressed,
  homeRead,
  homeView,
  hubLabel,
  SETTINGS,
} from '../extension/src/home-view.ts';
import { isHubId, LOCAL_HUB, wholeList } from '../extension/src/hubs.ts';
import { onAllow, onCancel, onHub, onRefuse, pageState, pageView, whenText } from '../extension/src/pairing.ts';
import type { PairingItem } from '../extension/src/protocol.ts';
import { loadExtensionSource } from './fake-chrome.ts';
import { asking, inMinutes, NOW, PAIRINGS, RESEARCH, state } from './home-parts.ts';

loadExtensionSource();
const hubCode = await import('../extension/src/hub-view.ts');
const { hubAnswered, hubDialog, hubDialogView, hubLate, hubPress, hubsCard, whoView } = hubCode;

const hub = (letter: string, name: string, on = true): HomeHub => ({
  id: letter.repeat(22),
  name,
  host: `${letter.toLowerCase()}.example.net`,
  on,
});
const A = hub('A', 'Work');
const B = hub('B', 'Personal', false);
const LOCAL: PairingItem = { id: 'L'.repeat(22), agent: 'local-bot', until: inMinutes(30) };
const [RESEARCH_BOT, INVOICE_BOT] = PAIRINGS as [PairingItem, PairingItem];
/** Two agents at work through Work, one through Personal, one on this computer. */
const BUSY: Partial<HomeParts> = {
  hubs: [A, B],
  pairings: [
    { ...RESEARCH_BOT, hub: A.id },
    { ...INVOICE_BOT, hub: A.id },
    { ...INVOICE_BOT, id: 'J'.repeat(22), agent: 'photo-bot', hub: B.id },
    LOCAL,
  ],
};
const grants = [asking(RESEARCH, 'research-bot', 'crm.example.com')];
const shown = (given: HomeState, now = NOW): HomeModel => homeRead(HOME_START, given, now);
const view = (model: HomeModel, address = '', now = NOW) => homeView(model, now, whenText, address);
/** Who may ask, a row each: its name, what it says, and its switch, if it has one. */
const who = (model: HomeModel) => whoView(model, '', NOW).map(({ name, text, hub: id, on }) => [name, text, id && on]);

describe('who may ask to use this browser', () => {
  it('is this computer, then each hub with its switch, each saying how many agents work and what off does', () => {
    assert.deepEqual(who(shown(state(BUSY))), [
      ['This computer', '1 working. Each new agent here asks you first', false],
      ['Work', '2 working. Switching off stops them', true],
      ['Personal', 'Off: its links are refused here', false],
    ]);
    const quiet = shown(state({ hubs: [A], atWork: ['shell-bot'] }));
    assert.deepEqual(who(quiet), [
      ['This computer', '1 working. Each new agent here asks you first', false],
      ['Work', 'None working', true],
    ]);
    assert.deepEqual(who(shown(state())), [
      ['This computer', 'None working. Each new agent here asks you first', false],
    ]);
    assert.deepEqual(whoView(quiet, SETTINGS, NOW), []);
  });

  it('switching a hub off also makes this browser forget the devices it holds of it, and says so', () => {
    const device = { hub: A.id, credential: 'c', name: 'iPhone', email: 'ana@example.com', shared: false, lost: false };
    const text = (here: 'yes' | 'ask', more: Partial<HomeParts>) => {
      const devices = { list: [{ ...device, added: inMinutes(-60), here }] };
      return who(shown(state({ ...BUSY, ...more, devices })))[1]?.[1];
    };
    assert.equal(text('yes', {}), '2 working. Switching off stops them and forgets its devices here');
    assert.equal(text('yes', { pairings: [] }), 'None working. Switching off forgets its devices here');
    assert.equal(text('ask', { pairings: [] }), 'None working', 'one it was only asked about is not held');
  });

  it('devices added in another browser are counted beside Settings until each was answered here', () => {
    const device = { hub: A.id, name: 'iPhone', email: 'ana@example.com', shared: false, added: inMinutes(-60) };
    const each = (credential: string, here: 'yes' | 'ask' | 'no', lost = false) => ({
      ...device,
      credential,
      here,
      lost,
    });
    const waits = (list: ReturnType<typeof each>[], more: Partial<HomeParts> = {}) =>
      view(shown(state({ ...BUSY, ...more, devices: { list } }))).turn?.waits;
    assert.equal(waits([each('a', 'ask'), each('b', 'yes'), each('c', 'no'), each('d', 'ask', true)]), '1 new device');
    assert.equal(waits([each('a', 'ask'), each('b', 'ask')]), '2 new devices');
    assert.equal(waits([each('b', 'yes')]), undefined);
    assert.equal(waits([each('a', 'ask')], { link: 'down' }), undefined, 'nothing can be answered now');
  });

  it('every agent at work is in the one list, and says its hub only where there are several', () => {
    const lost = { ...RESEARCH_BOT, id: 'Z'.repeat(22), hub: 'Z'.repeat(22) };
    const given = { ...BUSY, pairings: [...(BUSY.pairings ?? []), lost], atWork: ['shell-bot'] };
    const from = (model: HomeModel) => view(model).working?.rows.map(({ lines }) => lines.at(-1));
    const all = from(shown(state(given))) ?? [];
    assert.deepEqual(all.sort(), [
      'Through Personal',
      'Through This computer',
      'Through This computer',
      'Through This computer',
      'Through Work',
      'Through Work',
    ]);
    const one = from(shown(state({ hubs: [A], pairings: [{ ...INVOICE_BOT, hub: A.id }, LOCAL] })));
    assert.deepEqual(one, ['Through This computer', 'Changes bank.example.com']);
    assert.deepEqual(from(shown(state({ pairings: [INVOICE_BOT] }))), ['Changes bank.example.com'], 'with no hub');
  });

  it('what waits for the person says where it comes from, on both views', () => {
    const model = shown(state({ ...BUSY, grants: [...grants, asking(LOCAL.id, 'local-bot', 'bank.example.com')] }));
    for (const address of ['', SETTINGS]) {
      const texts = view(model, address).asks.map(({ text }) => text.split('.')[0]);
      assert.deepEqual(texts.sort(), ['Through This computer', 'Through Work'], address);
    }
    const [alone] = view(shown(state({ ...BUSY, grants }))).asks;
    assert.equal(alone?.about, 'research-bot on crm.example.com, through Work');
    const oneHub = shown(state({ hubs: [A], pairings: [{ ...RESEARCH_BOT, hub: A.id }], grants }));
    assert.equal(view(oneHub).asks[0]?.about, 'research-bot on crm.example.com', 'one hub is not named');
    const later = homePress(
      shown(state({ ...BUSY, grants })),
      { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until: alone?.until ?? '', allow: true },
      NOW + HOME_ARM_MS,
    );
    assert.ok(later.send, 'and it is answered there');
  });

  it('agents allowed before are one list, and with several hubs each says it is known through all of them', () => {
    const times = { since: inMinutes(-9) };
    const saved = [
      { fingerprint: 'one', name: 'Older', ...times },
      { fingerprint: 'two', name: 'Photo', ...times, hub: B.id },
    ];
    const known = (hubs: HomeHub[]) =>
      view(shown(state({ hubs, saved, local: { 'my-agent': { all: false } } }))).known.map(({ name, text }) => [
        name,
        /through every hub$/.test(text),
      ]);
    assert.deepEqual(known([A, B]), [
      ['Older', true],
      ['Photo', true],
      ['my-agent', false],
    ]);
    assert.ok(known([A]).every(([, through]) => through === false));
  });

  it('while the relay is away the hubs keep their switches, with no count, and no hub can be changed', () => {
    const model = shown(state({ ...BUSY, link: 'down' }));
    assert.deepEqual(who(model), [
      ['This computer', 'Each new agent here asks you first', false],
      ['Work', 'Not connected', true],
      ['Personal', 'Off: its links are refused here', false],
    ]);
    assert.equal(hubsCard(model, SETTINGS, NOW)?.changes, false);
  });

  it('20 hubs, and names that lie: each is text of one bounded line, and each part goes by its id', () => {
    const lie = `<img src=x onerror=1>‮⁦${'x'.repeat(5_000)}\n`;
    const many = Array.from({ length: 20 }, (_, n) => ({ ...hub(String.fromCharCode(97 + n), n < 2 ? lie : 'Work') }));
    const model = shown(state({ hubs: many, pairings: [{ ...RESEARCH_BOT, hub: many[1]?.id ?? '' }], grants }));
    const page = view(model);
    const rows = whoView(model, '', NOW);
    assert.equal(rows.length, 21);
    assert.equal(new Set(rows.map(({ key }) => key)).size, 21);
    assert.equal(new Set(rows.map(({ name }) => name)).size, 21, 'two hubs of one name show their hosts');
    const texts = [
      ...rows.flatMap(({ name, text }) => [name, text]),
      ...page.asks.flatMap(({ text, about }) => [text, about]),
      ...(page.working?.rows.flatMap(({ lines }) => lines) ?? []),
      ...(hubsCard(model, SETTINGS, NOW)?.cards.flatMap(({ name, text, about = '' }) => [name, text, about]) ?? []),
    ];
    for (const text of texts) {
      assert.ok(text.length < 400, text);
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u);
    }
    assert.equal(rows[2]?.hub, many[1]?.id);
    assert.equal(hubLabel([{ ...A, name: '‮' }], A.id), A.host, 'a name of nothing shows the host');
  });
});

describe('This computer, the first of the hubs (0.31.0)', () => {
  const first = (model: HomeModel): Who | undefined => whoView(model, '', NOW)[0];
  const inSettings = (model: HomeModel) => hubsCard(model, SETTINGS, NOW)?.cards[0];
  const turn = (on: boolean) => ({ kind: 'homeHub', hub: LOCAL_HUB, on }) as const;

  it('is there first on both views: with no hub saved, several, an old relay, none, or a list it cannot read', () => {
    const given: Partial<HomeParts>[] = [
      {},
      BUSY,
      { link: 'down' },
      { link: 'starting' },
      { unread: true },
      { older: true, hubs: [{ id: '', name: 'a.example.net', host: 'a.example.net', on: true }] },
    ];
    for (const each of given)
      for (const every of [true, false]) {
        const model = shown(state({ ...each, every }));
        const row = first(model);
        assert.deepEqual([row?.name, row?.hub, row?.on, row?.busy], ['This computer', LOCAL_HUB, every, false]);
        assert.match(
          row?.text ?? '',
          every
            ? /Every agent here may use this browser without asking\. One that wants the tabs you opened still asks$/
            : /Each new agent here asks you first$/,
        );
        assert.equal(row?.label, 'Every agent on this computer may use this browser');
        const card = inSettings(model);
        assert.deepEqual(
          [card?.name, card?.hub, card?.label, card?.on, card?.busy],
          [row?.name, row?.hub, row?.label, every, false],
        );
        assert.equal(card?.about, undefined, 'with no button');
      }
  });

  it("has a switch for the person's own tabs on its card, while it is on, and says what each gives (0.32.0)", () => {
    const tabs = (model: HomeModel) => inSettings(model)?.facts.find(({ key }) => key === 'tabs');
    const [off, on, all] = [{}, { every: true }, { every: true, ownTabs: true }].map((each) => shown(state(each)));
    assert.ok(off && on && all);
    assert.deepEqual([tabs(off)?.own, tabs(on)?.own?.on, tabs(all)?.own?.on], [undefined, false, true]);
    assert.match(tabs(on)?.text ?? '', /^Asks you first/);
    assert.equal(tabs(all)?.text, 'Yes, without asking');
    assert.match(first(all)?.text ?? '', /without asking, the tabs you opened too$/);
    const click = { kind: 'homeOwnTabs', on: true } as const;
    const { model, send } = homePress(on, click, NOW);
    assert.deepEqual([send, tabs(model)?.own?.busy, tabs(model)?.own?.on], [click, true, false]);
    assert.equal(homePress(model, click, NOW + 1).send, undefined, 'a second click sends nothing');
    const after = homePressed(homeRead(model, state({ every: true, ownTabs: true }), NOW), click, 'done');
    assert.deepEqual([tabs(after)?.own?.busy, tabs(after)?.own?.on], [false, true]);
    assert.equal(after.said, 'Agents on this computer may use your own tabs too.');
    assert.match(homeRead(after, state({ every: true }), NOW).said, /ask before they use your own tabs\.$/);
  });

  it('has the switch of every other hub: it waits once used, and what came of it is said', () => {
    const { model, send } = homePress(shown(state({ link: 'down' })), turn(true), NOW);
    assert.deepEqual(send, turn(true));
    for (const row of [first(model), inSettings(model)])
      assert.deepEqual([row?.on, row?.busy], [false, true], 'it moves once the browser keeps it');
    assert.equal(homePress(model, turn(true), NOW + 1).send, undefined, 'a second click sends nothing');
    const on = homePressed(homeRead(model, state({ link: 'down', every: true }), NOW), turn(true), 'done');
    assert.deepEqual([first(on)?.on, first(on)?.busy], [true, false]);
    assert.equal(on.said, 'This computer is on in this browser: its agents no longer ask first.');
    assert.equal(
      homeRead(on, state({ link: 'down' }), NOW).said,
      'This computer is off in this browser: its agents ask first, but for those you allowed by a folder or a name.',
    );
  });

  it('opens no dialog, and no hub of the relay can have its id or pass for it by its name', () => {
    const named = { ...A, name: 'This computer' };
    const model = shown(state({ hubs: [named], every: true }));
    for (const what of ['rename', 'remove'] as const) assert.equal(hubDialog(model, what, LOCAL_HUB), undefined);
    assert.equal(isHubId(LOCAL_HUB), false);
    assert.equal(wholeList([{ ...A, id: LOCAL_HUB, everyProfile: true }]), undefined);
    assert.equal(whoView(model, '', NOW)[1]?.name, `This computer (${A.host})`);
  });
});

describe("a hub's switch", () => {
  const row = (model: HomeModel, id: string): Who | undefined =>
    whoView(model, '', NOW).find((each) => each.hub === id);

  it('waits once it was used, and is free again when the click was answered', () => {
    const off = { kind: 'homeHub', hub: A.id, on: false } as const;
    const { model, send } = homePress(shown(state(BUSY)), off, NOW);
    assert.deepEqual(send, off);
    assert.equal(row(model, A.id)?.busy, true);
    assert.equal(homePress(model, off, NOW + 1).send, undefined, 'a second click sends nothing');
    const done = homePressed(model, off, 'done');
    assert.equal(row(done, A.id)?.busy, false);
    const after = homeRead(done, state({ hubs: [{ ...A, on: false }, B], pairings: [LOCAL] }), NOW + 1);
    assert.match(after.said, /Work is off in this browser\./);
    assert.match(after.said, /research-bot has stopped\./);
  });

  it('what changed of the list is said, but not when it came or went with the relay', () => {
    const before = shown(state({ hubs: [A] }));
    const C = hub('C', 'Third');
    const said = (more: Partial<HomeParts>) => homeRead(before, state(more), NOW + 1).said;
    assert.equal(said({ hubs: [A, C] }), 'Third is added, and on in this browser.');
    assert.equal(said({ hubs: [{ ...A, name: 'Office' }] }), 'Work is now called Office.');
    assert.equal(said({ hubs: [C] }), 'Third is added, and on in this browser. Work is removed.');
    assert.equal(said({ hubs: [], link: 'down' }), '');
    assert.equal(said({ hubs: [], older: true }), '');
  });

  it("an older relay's one hub has no switch, and its list no button but a line that says to update", () => {
    const old = { id: '', name: 'a.example.net', host: 'a.example.net', on: true };
    const model = shown(state({ hubs: [old], older: true }));
    assert.deepEqual(who(model)[1], ['a.example.net', 'None working', undefined]);
    const card: Hubs | undefined = hubsCard(model, SETTINGS, NOW);
    assert.deepEqual([card?.cards.length, card?.cards[1]?.hub, card?.changes], [2, undefined, false]);
    assert.match(card?.text ?? '', /tabrika update$/);
    const none = hubsCard(shown(state({ older: true })), SETTINGS, NOW);
    assert.deepEqual([none?.changes, /tabrika update$/.test(none?.text ?? '')], [false, true]);
  });

  it('a list that could not be read is said on both views, with where the reason is, never an update', () => {
    const model = shown(state({ unread: true }));
    for (const address of ['', SETTINGS])
      assert.match(view(model, address).notice?.text ?? '', /tabrika meeting-point$/);
    const card = hubsCard(model, SETTINGS, NOW);
    assert.deepEqual([card?.changes, card?.cards.length, card?.text], [false, 1, undefined]);
    assert.equal(homeRead(shown(state({ hubs: [A] })), state({ unread: true }), NOW + 1).said, '', 'none is removed');
  });
});

describe('the hubs in the settings', () => {
  it('with none, says what one is for, and that it gives less; with some, a card each, its name over its address', () => {
    const none = hubsCard(shown(state()), SETTINGS, NOW);
    assert.deepEqual([none?.cards.length, none?.changes], [1, true]);
    assert.match(none?.text ?? '', /a Tabrika server you deploy\. Its agents get less than those on this computer/);
    const bare = { ...B, name: B.host };
    const some = hubsCard(shown(state({ hubs: [A, bare] })), SETTINGS, NOW);
    assert.deepEqual(
      some?.cards.slice(1).map(({ name, text, about }) => [name, text, about]),
      [
        ['Work', A.host, 'Work'],
        [B.host, 'Off: its links are refused here', B.host],
      ],
    );
    assert.equal(some?.text, undefined);
    assert.equal(hubsCard(shown(state({ hubs: [A] })), '', NOW), undefined);
  });

  it("name the same things on every card, where a saved hub's agents always get less (0.32.0)", () => {
    const cards = hubsCard(shown(state({ hubs: [A, B], every: true, ownTabs: true })), SETTINGS, NOW)?.cards ?? [];
    const [here, saved, off] = cards.map(({ facts }) => facts);
    assert.deepEqual(
      here?.map(({ key, name }) => [key, name]),
      saved?.map(({ key, name }) => [key, name]),
    );
    const said = (facts: typeof here) => Object.fromEntries((facts ?? []).map(({ key, text }) => [key, text]));
    assert.match(String(said(here).sites), /^All of them/);
    assert.match(String(said(saved).sites), /^Only those you allow, and read-only on each until you allow/);
    assert.deepEqual([said(saved).tabs, saved?.some(({ own }) => own !== undefined)], ['Never', false]);
    assert.match(String(said(saved).until), /7 days at most/);
    assert.deepEqual(off, [], 'one that is off gives nothing');
  });
});

describe("the hubs' dialogs", () => {
  const model = shown(state(BUSY));
  const add = () => {
    const opened = hubDialog(model, 'add');
    assert.ok(opened);
    return opened;
  };

  it('Add asks for a name and an address, and says what is wrong before it sends anything', () => {
    const { dialog, send } = hubPress(model, add(), { name: ' ‮ ', host: 'work' });
    assert.equal(send, undefined);
    const said: HubDialogView = hubDialogView(model, dialog);
    assert.ok(said.name?.wrong !== undefined && said.host?.wrong !== undefined);
    const twice = hubPress(model, add(), { name: 'New', host: `https://${A.host}/` });
    assert.equal(twice.send, undefined);
    assert.match(hubDialogView(model, twice.dialog).host?.wrong ?? '', /This is Work, which you added already/);
  });

  it('while the relay checks, the button waits and says so; no answer says it, with nothing saved', () => {
    const { dialog, send } = hubPress(model, add(), { name: ' Third ', host: 'C.example.net' });
    assert.deepEqual(send, { kind: 'hubAdd', name: 'Third', host: 'c.example.net' });
    const waiting = hubDialogView(model, dialog);
    assert.deepEqual([waiting.press.busy, waiting.press.text], [true, 'Checking…']);
    assert.match(waiting.status ?? '', /c\.example\.net/);
    assert.equal(hubPress(model, dialog, { name: 'Third', host: 'c.example.net' }).send, undefined, 'it goes once');
    const failed = hubAnswered(dialog, { why: 'c.example.net did not answer.' });
    assert.ok(failed);
    const said = hubDialogView(model, failed);
    assert.deepEqual(said.failed, {
      head: 'c.example.net did not answer',
      text: 'Check the address, then try again. Nothing was saved.',
    });
    assert.ok(said.host?.wrong !== undefined, 'the address is marked');
    assert.deepEqual([said.press.text, said.press.busy], ['Try again', false]);
    assert.ok(hubPress(model, failed, { name: 'Third', host: 'c.example.net' }).send, 'and can be sent again');
    // any other reason is the relay's own sentence, and says nothing of what was saved
    const other = hubAnswered(dialog, { why: 'You have 20 hubs already.' });
    assert.deepEqual(other && hubDialogView(model, other).failed, { text: 'You have 20 hubs already.' });
    assert.ok(hubAnswered(dialog, undefined), 'no answer at all keeps it open');
    assert.equal(hubAnswered(dialog, 'done'), undefined, 'done closes it');
    assert.equal(hubLate(dialog, 'done'), '');
    assert.match(hubLate(dialog, { why: 'c.example.net did not answer.' }), /^The hub was not added\. c\.example\.net/);
  });

  it('says where an added hub is on: here alone, or in every browser when it is the first', () => {
    const text = (of: HomeModel) => hubDialogView(of, { what: 'add' }).text.join(' ');
    assert.match(text(model), /on in this browser once added\. In your other browsers, switch it on there/);
    assert.match(text(shown(state())), /on in every browser of this computer/);
  });

  it('Remove says which agents it stops and that the server stays; it names the hub the person clicked', () => {
    const dialog = hubDialog(model, 'remove', A.id);
    assert.ok(dialog);
    const said = hubDialogView(model, dialog);
    assert.equal(said.title, 'Remove Work?');
    const text = said.text.join(' ');
    assert.match(text, /research-bot and invoice-helper|invoice-helper and research-bot/);
    assert.match(text, /The server at a\.example\.net stays/);
    assert.equal(said.press.danger, true);
    // of a hub that is off here, this browser knows no device: it says one goes too, whether there is one or not
    const removing = (devices: NonNullable<HomeParts['devices']>, id = A.id): string => {
      const of = shown(state({ hubs: [{ ...A, on: id !== A.id }, B], devices }));
      const asked = hubDialog(of, 'remove', A.id);
      assert.ok(asked);
      return hubDialogView(of, asked).text.join(' ');
    };
    assert.match(removing({ list: [] }), /A phone or another browser added to it is removed too\./);
    assert.doesNotMatch(removing({ list: [], how: 'older' }), /removed too/);
    assert.doesNotMatch(removing({ list: [] }, B.id), /removed too/, 'on, with none');
    // the list changed under the open dialog: the press still names that hub, and nothing else
    const changed = shown(state({ hubs: [B, { ...A, id: 'Q'.repeat(22) }] }));
    assert.deepEqual(hubPress(changed, dialog, { name: '', host: '' }).send, { kind: 'hubRemove', hub: A.id });
    assert.equal(hubDialog(changed, 'remove', A.id), undefined, 'a hub that is gone opens none');
    const gone = hubAnswered({ ...dialog, sent: {} }, 'gone');
    assert.match(gone === undefined ? '' : (hubDialogView(changed, gone).failed?.text ?? ''), /not saved any more/);
  });

  it('Rename keeps a cleaned name of one line, and refuses an empty one', () => {
    const dialog = hubDialog(model, 'rename', B.id);
    assert.ok(dialog);
    assert.equal(hubPress(model, dialog, { name: ' \n', host: '' }).send, undefined);
    assert.deepEqual(hubPress(model, dialog, { name: ' At‮ home ', host: '' }).send, {
      kind: 'hubRename',
      hub: B.id,
      name: 'At home',
    });
  });
});

describe('the page of a link whose hub is off here', () => {
  it('names the hub, says what switching it on means, and offers only to open it', () => {
    const model = pageState({ tabId: 1, link: '', state: 'unknown', hubOff: { name: 'Personal', host: B.host } });
    const page = pageView(model);
    assert.equal(page.title, `This link is from Personal (${B.host}), which is off in this browser`);
    assert.match(page.lead ?? '', /Nothing was paired.*Switched on, its agents may ask/);
    assert.deepEqual(
      [page.allow, page.refuse, page.cancel, page.hub],
      [undefined, undefined, undefined, 'Open this hub'],
    );
    assert.deepEqual(onHub(model).send, { kind: 'pairHub' });
    for (const step of [onAllow, onRefuse, onCancel]) assert.equal(step(model).send, undefined);
    const strange = pageState({ tabId: 1, link: '', state: 'unknown' });
    assert.equal(onHub(strange).send, undefined);
    assert.equal(pageView(strange).hub, undefined);
  });
});

describe("the page's hold on hub-view.ts", () => {
  it('finds there each name the page runs', () => {
    const names = {
      whoView: 'function',
      hubsCard: 'function',
      hubDialog: 'function',
      hubPress: 'function',
      hubAnswered: 'function',
      hubLate: 'function',
      hubDialogView: 'function',
    } as const satisfies Record<keyof HubLogic, 'function'>;
    const exported: Record<string, unknown> = { ...hubCode };
    for (const [name, kind] of Object.entries(names)) assert.equal(typeof exported[name], kind, name);
    // the type check holds what the page states of each to what the file gives
    const page: HubLogic = hubCode;
    assert.equal(page.whoView, whoView);
  });
});
