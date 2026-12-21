// What the home page draws of the hubs (0.20.0): its tabs, a hub's own card and switch, the list in the settings, the
// dialogs, and the consent page of a link whose hub is off. Who may switch or change one is test/hubs-extension.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HubCard, HubDialogView, HubLogic, Hubs } from '../extension/page/home-logic.d.ts';
import type { HomeHub, HomeParts, HomeState } from '../extension/src/home.ts';
import {
  HOME_ARM_MS,
  HOME_START,
  type HomeModel,
  homePress,
  homePressed,
  homeRead,
  homeView,
  hubAddress,
  hubLabel,
} from '../extension/src/home-view.ts';
import { onAllow, onCancel, onHub, onRefuse, pageState, pageView, whenText } from '../extension/src/pairing.ts';
import type { PairingItem } from '../extension/src/protocol.ts';
import { loadExtensionSource } from './fake-chrome.ts';
import { asking, inMinutes, NOW, PAIRINGS, RESEARCH, state } from './home-parts.ts';

loadExtensionSource();
const hubCode = await import('../extension/src/hub-view.ts');
const { hubAnswered, hubCard, hubDialog, hubDialogView, hubLate, hubPress, hubsCard } = hubCode;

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
const at = (of: HomeHub): string => hubAddress(of.id);

describe("the home page's tabs", () => {
  it('with no hub there is none: one page, and a card that says in a sentence what a hub is for', () => {
    const model = shown(state({ pairings: PAIRINGS }));
    const page = view(model, '#settings');
    assert.deepEqual(page.tabs, []);
    assert.equal(page.working?.rows.length, 2);
    assert.equal(page.settings?.title, 'Settings');
    assert.deepEqual(hubCard(model, '', NOW), undefined);
    const card = hubsCard(model, '');
    assert.deepEqual([card?.rows, card?.changes], [[], true]);
    assert.match(card?.text ?? '', /^A hub is a Tabrika server of your own/);
  });

  it('one for each hub, then this computer and the settings, each saying how many agents work there', () => {
    const page = view(shown(state(BUSY)));
    assert.deepEqual(
      page.tabs.map(({ name, note, about, href, current }) => [name, note, about, href, current]),
      [
        ['Work', '2', '2 agents at work', at(A), true],
        ['Personal', '1, off', 'off in this browser, 1 agent at work', at(B), false],
        ['This computer', '1', '1 agent at work', '#here', false],
        ['Settings', undefined, undefined, '#settings', false],
      ],
    );
    const quiet = view(shown(state({ hubs: [A, B] }))).tabs.map(({ note, about }) => [note, about]);
    assert.deepEqual(quiet.slice(0, 3), [
      ['0', 'no agent at work'],
      ['Off', 'off in this browser, no agent at work'],
      ['0', 'no agent at work'],
    ]);
  });

  it('every agent at work is on one tab and counted there, whatever its hub is by now', () => {
    const lost = { ...RESEARCH_BOT, id: 'Z'.repeat(22), hub: 'Z'.repeat(22) };
    const model = shown(state({ ...BUSY, pairings: [...(BUSY.pairings ?? []), lost], atWork: ['shell-bot'] }));
    const { tabs } = view(model);
    const rows = tabs.map(({ href }) => view(model, href).working?.rows ?? []);
    assert.equal(rows.flat().length, 6);
    assert.equal(new Set(rows.flat().map(({ key }) => key)).size, 6);
    for (const [place, { note, href }] of tabs.entries())
      if (href !== '#settings') assert.equal(Number.parseInt(note ?? '', 10), rows[place]?.length, href);
  });

  it('what waits for the person is above the tabs on every one, with the name of its hub', () => {
    const model = shown(state({ ...BUSY, grants: [...grants, asking(LOCAL.id, 'local-bot', 'bank.example.com')] }));
    const { tabs } = view(model);
    assert.ok(tabs.length === 4);
    for (const { href } of tabs) {
      const texts = view(model, href).asks?.rows.map(({ text }) => text) ?? [];
      assert.ok(
        texts.some((text) => text.includes('through Work')),
        href,
      );
      assert.ok(
        texts.some((text) => text.includes('on this computer')),
        href,
      );
    }
    const [alone] = view(shown(state({ ...BUSY, grants })), '#settings').asks?.rows ?? [];
    assert.match(alone?.text ?? '', /^Through Work\. /);
    assert.equal(alone?.about, 'research-bot on crm.example.com, through Work');
    const later = homePress(
      shown(state({ ...BUSY, grants })),
      { kind: 'homeAnswer', pairing: RESEARCH, site: 'crm.example.com', until: alone?.until ?? '', allow: true },
      NOW + HOME_ARM_MS,
    );
    assert.ok(later.send, 'and it is answered from there');
  });

  it('Stop all says what it stops, and stops that alone', () => {
    const model = shown(state(BUSY));
    const { stopAll } = view(model, at(A)).working ?? {};
    assert.deepEqual([stopAll?.text, stopAll?.of], ['Stop all 2 of Work', { hub: A.id }]);
    assert.equal(view(model, at(B)).working?.stopAll, undefined, 'one agent has its own Stop');
    const pressed = homePress(model, { kind: 'homeStopAll', of: { hub: A.id } }, NOW).model;
    const busy = (address: string) => view(pressed, address).working?.rows.map(({ stop }) => stop?.busy);
    assert.deepEqual([busy(at(A)), busy(at(B)), busy('#here')], [[true, true], [false], [false]]);
  });

  it('agents allowed before are under the hub they came through, and the first when that is not known', () => {
    const times = { since: inMinutes(-9) };
    const saved = [
      { fingerprint: 'one', name: 'Older', ...times },
      { fingerprint: 'two', name: 'Photo', ...times, hub: B.id },
      { fingerprint: 'three', name: 'Lost', ...times, hub: 'Z'.repeat(22) },
    ];
    const model = shown(state({ hubs: [A, B], saved, local: { 'my-agent': { all: false } } }));
    const names = (address: string) => view(model, address).known.map(({ name }) => name);
    assert.deepEqual([names(at(A)), names(at(B)), names('#here')], [['Lost', 'Older'], ['Photo'], ['my-agent']]);
    assert.deepEqual(names('#settings'), []);
    // it goes by the agent's key, so not of the shown hub alone; with one hub there is nothing to tell apart
    const text = (given: HomeModel, address: string) => view(given, address).known.map((each) => each.text);
    for (const each of text(model, at(A))) assert.match(each, /Forget stops it through every hub$/);
    assert.deepEqual(text(model, '#here'), ['On this computer']);
    assert.doesNotMatch(text(shown(state({ hubs: [A], saved })), at(A)).join(), /Forget/);
  });

  it('an address that names no saved hub shows the first; the settings show nothing of the agents', () => {
    const model = shown(state(BUSY));
    for (const address of ['', '#', '#hub=', '#hub=gone', '#<b>'])
      assert.equal(view(model, address).tabs.find(({ current }) => current)?.name, 'Work', address);
    const settings = view(model, '#settings');
    assert.deepEqual([settings.working, settings.known, settings.settings?.title], [undefined, [], 'This browser']);
    assert.equal(view(model, at(A)).settings, undefined);
  });

  it('while the relay is away the tabs stay, with no count, and no hub can be changed', () => {
    const model = shown(state({ ...BUSY, link: 'down' }));
    assert.deepEqual(
      view(model).tabs.map(({ note }) => note),
      [undefined, 'Off', undefined, undefined],
    );
    assert.equal(hubsCard(model, '#settings')?.changes, false);
    assert.equal(hubCard(model, at(A), NOW)?.on, true, 'the switch is of this browser alone');
  });

  it('20 hubs, and names that lie: each is text of one bounded line, and each part goes by its id', () => {
    const lie = `<img src=x onerror=1>‮⁦${'x'.repeat(5_000)}\n`;
    const many = Array.from({ length: 20 }, (_, n) => ({ ...hub(String.fromCharCode(97 + n), n < 2 ? lie : 'Work') }));
    const model = shown(state({ hubs: many, pairings: [{ ...RESEARCH_BOT, hub: many[1]?.id ?? '' }], grants }));
    const page = view(model, at(many[1] as HomeHub));
    assert.equal(page.tabs.length, 22);
    assert.equal(new Set(page.tabs.map(({ key }) => key)).size, 22);
    assert.equal(new Set(page.tabs.map(({ name }) => name)).size, 22, 'two hubs of one name show their hosts');
    const texts = [
      ...page.tabs.map(({ name }) => name),
      ...(page.asks?.rows.flatMap(({ text, about }) => [text, about]) ?? []),
      ...(hubsCard(model, '#settings')?.rows.map(({ about }) => about) ?? []),
    ];
    for (const text of texts) {
      assert.ok(text.length < 400, text);
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u);
    }
    assert.equal(page.tabs.filter(({ current }) => current)[0]?.key, `hub ${many[1]?.id}`);
    assert.equal(hubLabel([{ ...A, name: '‮' }], A.id), A.host, 'a name of nothing shows the host');
  });
});

describe("a hub's switch", () => {
  it('says before the click which agents it stops, and that the others go on', () => {
    const model = shown(state(BUSY));
    const card: HubCard | undefined = hubCard(model, at(A), NOW);
    assert.deepEqual([card?.hub, card?.on, card?.busy], [A.id, true, false]);
    assert.match(
      card?.text ?? '',
      /Switching this off stops invoice-helper and research-bot|stops research-bot and invoice-helper/,
    );
    assert.match(card?.text ?? '', /other hubs and the agents on this computer go on/);
    assert.doesNotMatch(card?.text ?? '', /photo-bot|local-bot/);
    const idle = hubCard(shown(state({ hubs: [A, B] })), at(A), NOW);
    assert.doesNotMatch(idle?.text ?? '', /stops/);
    assert.match(hubCard(model, at(B), NOW)?.text ?? '', /are refused in this browser/);
    assert.equal(hubCard(model, '#here', NOW), undefined);
  });

  it('waits once it was used, and is free again when the click was answered', () => {
    const off = { kind: 'homeHub', hub: A.id, on: false } as const;
    const { model, send } = homePress(shown(state(BUSY)), off, NOW);
    assert.deepEqual(send, off);
    assert.equal(hubCard(model, at(A), NOW)?.busy, true);
    assert.equal(homePress(model, off, NOW + 1).send, undefined, 'a second click sends nothing');
    const done = homePressed(model, off, 'done');
    assert.equal(hubCard(done, at(A), NOW)?.busy, false);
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
    assert.equal(view(model, '#hub=').tabs[0]?.current, true);
    assert.equal(hubCard(model, '#hub=', NOW), undefined);
    const card: Hubs | undefined = hubsCard(model, '#settings');
    assert.deepEqual([card?.rows.length, card?.changes], [1, false]);
    assert.match(card?.text ?? '', /tabrika update$/);
    const none = hubsCard(shown(state({ older: true })), '');
    assert.deepEqual([none?.changes, /tabrika update$/.test(none?.text ?? '')], [false, true]);
  });

  it('a list that could not be read sends the person to the reason, never to an update', () => {
    const model = shown(state({ unread: true }));
    const card = hubsCard(model, '');
    assert.deepEqual([card?.changes, card?.rows], [false, []]);
    assert.match(card?.text ?? '', /could not read your list of hubs.*tabrika meeting-point$/);
    assert.equal(homeRead(shown(state({ hubs: [A] })), state({ unread: true }), NOW + 1).said, '', 'none is removed');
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
      hubCard: 'function',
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
    assert.equal(page.hubCard, hubCard);
  });
});
