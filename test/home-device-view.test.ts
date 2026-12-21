// What the home page draws of the phones and other browsers of a hub (0.21.0): their list, the dialog in
// each state of an invite, and what a press sends. Who may ask, and what the relay hears, is test/home-devices.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DeviceDialog, DeviceLogic, QrLogic } from '../extension/page/device-logic.d.ts';
import type { InviteEnd } from '../extension/src/device-invite.ts';
import type {
  DeviceButton,
  DeviceDialogView,
  DeviceListView,
  DevicePage,
  DeviceView,
} from '../extension/src/device-view.ts';
import type { HomeAdding, HomeDevice, HomeHub, HomeParts } from '../extension/src/home.ts';
import {
  dayText,
  HOME_ARM_MS,
  HOME_START,
  type HomeModel,
  homeRead,
  homeView,
  hubAddress,
} from '../extension/src/home-view.ts';
import { whenText } from '../extension/src/pairing.ts';
import * as qrCodeFile from '../extension/src/qr.ts';
import { loadExtensionSource } from './fake-chrome.ts';
import { inMinutes, NOW, state } from './home-parts.ts';

loadExtensionSource();
const logic = await import('../extension/src/device-view.ts');
const { hubDialog, hubDialogView, whoView } = await import('../extension/src/hub-view.ts');
const { DEVICE_START, deviceCopied, devicePress, devicePressed, deviceView } = logic;

const WORK: HomeHub = { id: 'A'.repeat(22), name: 'Work', host: 'a.example.net', on: true };
const HOME_HUB: HomeHub = { id: 'B'.repeat(22), name: 'Personal', host: 'b.example.net', on: false };
const TAB = hubAddress(WORK.id);
const phone = (more: Partial<HomeDevice> = {}): HomeDevice => ({
  hub: WORK.id,
  credential: 'c'.repeat(27),
  name: 'iPhone',
  email: 'ana@example.com',
  shared: false,
  added: '2026-05-30T10:00:00.000Z',
  addedIn: 'Google Chrome (ana@example.com)',
  lost: false,
  here: 'yes',
  ...more,
});
/** The day it was added, as this computer writes it. */
const DAY = dayText(phone().added, NOW);
const LINK = `https://a.example.net/add#${'r'.repeat(22)}.${'k'.repeat(43)}.${'s'.repeat(22)}`;
type Open = Extract<HomeAdding, { step: 'open' }>;
const open = (more: Partial<Open> = {}): Open => ({
  ...{ hub: WORK.id, hubName: 'Work', step: 'open', link: LINK, until: inMinutes(5), waiting: 0, triesLeft: 3 },
  ...more,
});
const one = { knock: 'q'.repeat(22), name: 'iPhone', email: 'ana@example.com' };
const step = (adding: Partial<HomeAdding> & { step: HomeAdding['step'] }): HomeAdding =>
  ({ hub: WORK.id, hubName: 'Work', ...adding }) as HomeAdding;

/** A page that shows how things stand, and what follows on it. */
class Page {
  model: HomeModel = HOME_START;
  page: DevicePage = DEVICE_START;
  now = NOW;
  /** Whether the page shows the list now. */
  listed = true;
  view: DeviceView = { page: DEVICE_START };

  constructor(more: Partial<HomeParts> = {}) {
    this.shows(more);
  }

  shows(more: Partial<HomeParts>): this {
    this.model = homeRead(this.model, state({ hubs: [WORK], ...more }, this.now), this.now);
    return this.draw();
  }

  draw(): this {
    this.view = deviceView(this.model, this.page, this.listed, this.now, whenText);
    this.page = this.view.page;
    return this;
  }

  wait(ms = HOME_ARM_MS): this {
    this.now += ms;
    return this.draw();
  }

  press(button: DeviceButton | undefined, typed = '') {
    assert.ok(button !== undefined);
    const { page, act } = devicePress(this.page, this.model, button, typed, this.now);
    this.page = page;
    this.draw();
    return act;
  }

  answered(button: DeviceButton | undefined, result: unknown): string {
    assert.ok(button !== undefined);
    const { page, told } = devicePressed(this.page, this.model, button, result);
    this.page = page;
    this.draw();
    return told;
  }

  get list(): DeviceListView | undefined {
    return this.view.list;
  }

  get dialog(): DeviceDialogView {
    assert.ok(this.view.dialog !== undefined, 'a dialog shows');
    return this.view.dialog;
  }
}
const withPhones = (...list: HomeDevice[]): Page => new Page({ devices: { list } });
const inviting = (adding: HomeAdding): Page => new Page({ adding });
const buttonsOf = ({ list }: Page, at = 0): string[] =>
  [...(list?.rows[at]?.answers ?? []), list?.rows[at]?.remove ?? []].flat().map(({ text }) => text);

describe('a press on a button of the devices', () => {
  it('sends nothing until the button showed for a moment, and starts over when it means something else', () => {
    const page = inviting(open({ waiting: 1, device: one }));
    page.wait(HOME_ARM_MS - 1);
    assert.equal(page.dialog.press?.off, true);
    assert.equal(page.press(page.dialog.press, '482915'), undefined);
    page.wait(1);
    assert.equal(page.dialog.press?.off, false);
    // the same phone asks again, or another takes its place, under the same words
    const old = page.dialog.press;
    page.shows({ adding: open({ waiting: 1, device: { ...one, knock: 'z'.repeat(22) } }) });
    assert.equal(page.dialog.press?.text, old?.text);
    assert.equal(page.press(page.dialog.press, '482915'), undefined);
    assert.equal(page.press(old, '482915'), undefined, 'nor does the button as it was drawn before');
    page.wait();
    const sent = page.press(page.dialog.press, '482915');
    assert.deepEqual(sent, { send: { kind: 'deviceAdd', hub: WORK.id, code: '482915', knock: 'z'.repeat(22) } });
    assert.equal(page.press(page.dialog.press, '482915'), undefined, 'a second one waits for the first');
  });

  it('counts for the list’s buttons too, and for a new invite after an old one', () => {
    const page = withPhones(phone({ here: 'ask' }));
    for (const button of [page.list?.add, ...(page.list?.rows[0]?.answers ?? [])])
      assert.equal(page.press(button), undefined, button?.text);
    page.wait();
    const [yes, no] = page.list?.rows[0]?.answers ?? [];
    const { credential } = phone();
    assert.deepEqual(page.press(yes), { send: { kind: 'deviceTrust', hub: WORK.id, credential } });
    assert.deepEqual(page.press(no), { send: { kind: 'deviceNotHere', hub: WORK.id, credential } });
    assert.deepEqual(page.press(page.list?.add), { send: { kind: 'deviceInvite', hub: WORK.id } });
    const renamed = withPhones(phone({ here: 'ask' })).wait();
    renamed.shows({ devices: { list: [phone({ here: 'ask', name: 'iPad' })] } });
    assert.equal(renamed.press(renamed.list?.rows[0]?.answers[0]), undefined, 'the relay names another device now');
    const late = inviting(step({ step: 'over', end: 'late' }));
    assert.equal(late.press(late.dialog.press), undefined);
    late.wait();
    assert.deepEqual(late.press(late.dialog.press), { send: { kind: 'deviceInvite', hub: WORK.id } });
  });

  it('sends no code that is not one, nor one typed before any device asked: neither costs a try', () => {
    const page = inviting(open()).wait();
    assert.equal(page.press(page.dialog.press, '482915'), undefined);
    assert.match(page.dialog.field?.hint ?? '', /No device has asked yet/);
    page.shows({ adding: open({ waiting: 1, device: one }) }).wait();
    for (const typed of ['', '48291', '4829155', '482 91x']) {
      assert.equal(page.press(page.dialog.press, typed), undefined, typed);
      assert.equal(page.dialog.field?.wrong, 'Type the 6 digits your device shows.');
    }
    assert.ok(page.press(page.dialog.press, ' 482 915 ') !== undefined);
    assert.equal(page.dialog.field?.wrong, '');
  });
});

describe('the list of the phones and other browsers', () => {
  it('shows while a hub is on and the page shows it, and promises only what this version does', () => {
    const page = new Page().wait();
    assert.equal(page.list?.text, 'Add or remove a device here. In this version it cannot allow an agent.');
    assert.deepEqual([page.list?.rows, page.list?.add?.text], [[], 'Add a device']);
    page.listed = false;
    assert.equal(page.draw().list, undefined);
    assert.equal(page.shows({ adding: open() }).dialog.title, 'Add a device', 'the dialog shows over any part of it');
    page.listed = true;
    page.shows({});
    assert.equal(page.press(page.list?.add), undefined, 'its button showed only now');
    assert.equal(new Page({ hubs: [{ ...WORK, on: false }, HOME_HUB] }).list, undefined);
    assert.equal(new Page({ hubs: [] }).list, undefined);
  });

  it('is one list for every hub that is on, each row naming its hub when more than one is saved', () => {
    const list = [
      phone(),
      phone({ credential: 'd'.repeat(27), hub: HOME_HUB.id, lost: true }),
      phone({ credential: 'e'.repeat(27), hub: HOME_HUB.id, here: 'ask', addedIn: 'Microsoft Edge (bo)' }),
      phone({ credential: 'f'.repeat(27), here: 'no' }),
    ];
    const page = new Page({ hubs: [WORK, { ...HOME_HUB, on: true }], devices: { list } });
    assert.deepEqual(
      page.list?.rows.map(({ line }) => line),
      [
        `ana@example.com, added to Work ${DAY}`,
        'Personal no longer knows this computer. Remove it, then add it again.',
        'Added to Personal in Microsoft Edge (bo) by ana@example.com. Here too?',
        'ana@example.com, Work, not added here',
      ],
    );
  });

  it('Add a device is for the one hub that is on, and asks which when there are several', () => {
    const page = new Page({ hubs: [WORK, HOME_HUB] }).wait();
    assert.deepEqual(page.press(page.list?.add), { send: { kind: 'deviceInvite', hub: WORK.id } });
    page.shows({ hubs: [WORK, { ...HOME_HUB, on: true }] });
    assert.deepEqual(page.press(page.list?.add), { choose: true }, 'a question sends nothing');
    assert.equal(page.dialog.about, 'Which hub is it for?');
    const personal = (): DeviceButton | undefined => page.dialog.choices?.[1];
    assert.deepEqual(
      page.dialog.choices?.map(({ text }) => text),
      ['Work', 'Personal'],
    );
    assert.equal(page.press(personal()), undefined, 'it showed a moment ago');
    page.wait();
    assert.deepEqual(page.press(personal()), { send: { kind: 'deviceInvite', hub: HOME_HUB.id } });
    page.answered(personal(), 'down');
    assert.equal(page.dialog.status, 'Tabrika is not connected, so nothing changed.');
    const again = personal();
    page.press(again);
    page.answered(again, 'done');
    assert.equal(page.view.dialog, undefined, 'the invite’s own dialog takes its place');
    page.press(page.list?.add);
    page.press(page.dialog.close);
    assert.equal(page.view.dialog, undefined, 'Cancel');
  });

  it('says of each device its email and day in one line, whether it is shared, and that its hub lost it', () => {
    const page = withPhones(
      phone(),
      phone({ credential: 'd'.repeat(27), name: 'Work laptop', shared: true, addedIn: 'Microsoft Edge (bo)' }),
      phone({ credential: 'e'.repeat(27), lost: true, here: 'ask' }),
    ).wait();
    const rows = page.list?.rows ?? [];
    assert.deepEqual([rows[0]?.line, rows[0]?.shared, rows[1]?.shared], [`ana@example.com, added ${DAY}`, false, true]);
    assert.equal(rows[2]?.line, 'Its hub no longer knows this computer. Remove it, then add it again.');
    assert.deepEqual([buttonsOf(page), buttonsOf(page, 2)], [['Remove'], ['Remove']]);
    // the question whether to remove it says the rest
    page.press(rows[1]?.remove);
    assert.equal(
      page.dialog.about,
      `Signed in as ana@example.com. Added to Work ${DAY} in Microsoft Edge (bo). ` +
        "Shared with this person's other devices.",
    );
  });

  it('asks of one added in another browser, and keeps a quiet way back after Not here', () => {
    const page = withPhones(phone({ here: 'ask', addedIn: 'Microsoft Edge (bo)' }));
    assert.equal(page.list?.rows[0]?.line, 'Added in Microsoft Edge (bo) by ana@example.com. Here too?');
    assert.deepEqual(buttonsOf(page), ['Yes, here too', 'Not here', 'Remove']);
    page.shows({ devices: { list: [phone({ here: 'ask', asking: 'trust' })] } });
    assert.match(page.list?.rows[0]?.line ?? '', /^Confirm on this computer/);
    assert.ok([...(page.list?.rows[0]?.answers ?? []), page.list?.rows[0]?.remove].every((one) => one?.busy === true));
    page.shows({ devices: { list: [phone({ here: 'no' })] } });
    assert.equal(page.list?.rows[0]?.line, 'ana@example.com, not added here');
    assert.deepEqual(buttonsOf(page), ['Add it here', 'Remove']);
  });

  it('shows a hostile name, email or browser as plain text, bounded', () => {
    const list = [
      { name: 'a\u202Eb\n\u200Bc', email: `${'x'.repeat(400)}@x.com`, addedIn: `E\u2028dge\u0007${'y'.repeat(400)}` },
      { here: 'ask', credential: 'd'.repeat(27), email: 'x\u0000\u202E@x.com', addedIn: 'E\u2028dge\u0007' },
    ];
    const bad = withPhones(...list.map((more) => phone(more as Partial<HomeDevice>))).wait();
    bad.press(bad.list?.rows[0]?.remove);
    const rows = bad.list?.rows.map(({ name, line, answers, remove }) => [
      name,
      line,
      answers[0]?.about,
      remove?.about,
    ]);
    const shown = JSON.stringify([rows, bad.dialog.title, bad.dialog.about]);
    assert.doesNotMatch(shown, /[\p{C}\p{Zl}\p{Zp}]/u);
    assert.ok(bad.dialog.about.length < 500);
    const page = inviting(open({ waiting: 1, device: { ...one, name: 'a\u202Eb', email: 'x\u0000@x.com' } }));
    assert.doesNotMatch(JSON.stringify(page.dialog), /[\p{C}\p{Zl}\p{Zp}]/u);
  });

  it('says in one line what to do with an older relay, or one that cannot read its list, and changes nothing then', () => {
    for (const [how, said] of [
      ['older', /^To add a device, update Tabrika: run in a terminal: tabrika update$/],
      ['unread', /could not read its list of devices\. Update it/],
    ] as const) {
      const page = new Page({ devices: { list: [phone()], how } });
      assert.match(page.list?.text ?? '', said);
      assert.equal(page.list?.add, undefined);
      assert.deepEqual(buttonsOf(page), []);
    }
    const away = new Page({ link: 'down', devices: { list: [phone()] } });
    assert.deepEqual([away.list?.rows.length, away.list?.add, buttonsOf(away)], [1, undefined, []]);
  });
});

describe('the dialog that adds a device', () => {
  it('says the computer asks, then shows the link, its time, and what to do', () => {
    const page = inviting(step({ step: 'asking' })).wait();
    assert.equal(page.dialog.alert?.head, 'Confirm on this computer');
    assert.deepEqual([page.dialog.scan, page.dialog.field, page.dialog.press], [undefined, undefined, undefined]);
    assert.deepEqual(page.press(page.dialog.close), { send: { kind: 'deviceClose', hub: WORK.id } });
    page.shows({ adding: open() }).wait();
    assert.deepEqual([page.dialog.scan?.link, page.dialog.scan?.aside], [LINK, false]);
    assert.match(page.dialog.about, /^Work\. The link works until .+: 5 minutes left\.$/);
    assert.match(page.wait(4 * 60_000).dialog.about, /less than a minute left\.$/);
    assert.ok((page.view.wakeAt ?? 0) > page.now && (page.view.wakeAt ?? 0) <= Date.parse(inMinutes(5)));
  });

  it('copies the link the person sees, and says how long it works, or that it was not copied', () => {
    const page = inviting(open()).wait();
    assert.deepEqual(page.press(page.dialog.scan?.copy), { copy: LINK });
    page.page = deviceCopied(page.page, page.model, true);
    assert.match(page.draw().dialog.scan?.copied ?? '', /^Copied\. The link works until /);
    page.page = deviceCopied(page.page, page.model, false);
    assert.match(page.draw().dialog.scan?.copied ?? '', /did not copy/);
    assert.equal(page.shows({ adding: open({ until: inMinutes(6) }) }).dialog.scan?.copied, '', 'not of the next one');
  });

  it('names the one device that waits; of several, only the one whose code was typed', () => {
    const page = inviting(open({ waiting: 1, device: one })).wait();
    assert.deepEqual(page.dialog.device, { name: 'iPhone', email: 'ana@example.com' });
    assert.deepEqual([page.dialog.scan?.aside, page.dialog.press?.text], [true, 'Add this device']);
    page.shows({ adding: open({ waiting: 2 }) }).wait();
    assert.ok(!('device' in page.dialog));
    assert.equal(page.dialog.status, '2 devices ask to be added. Type the code yours shows.');
    const check = page.dialog.press;
    assert.equal(check?.text, 'Check the code');
    assert.deepEqual(page.press(check, '482915'), { send: { kind: 'deviceAdd', hub: WORK.id, code: '482915' } });
    page.shows({ adding: open({ waiting: 2, device: one }) });
    page.answered(check, 'look');
    assert.deepEqual([page.dialog.device?.name, page.dialog.press?.text], ['iPhone', 'Add this device']);
    assert.match(page.dialog.field?.hint ?? '', /Is this your device/);
    assert.equal(page.press(page.dialog.press, '482915'), undefined, 'it means something else now');
    assert.ok(page.wait().press(page.dialog.press, '482915') !== undefined);
  });

  it('says a wrong code with the tries left, and why a saving failed', () => {
    const page = inviting(open({ waiting: 1, device: one })).wait();
    const add = page.dialog.press;
    page.press(add, '000000');
    page.shows({ adding: open({ waiting: 1, device: one, triesLeft: 1 }) });
    page.answered(add, 'wrong');
    assert.equal(page.dialog.field?.wrong, 'That is not the code on your device. 1 try left.');
    // a page opened again says how many are left
    const again = inviting(open({ waiting: 1, device: one, triesLeft: 2 }));
    assert.deepEqual([again.dialog.field?.hint, again.dialog.field?.wrong], ['2 tries left.', '']);
    const failed = 'This browser could not keep the device.';
    page.shows({ adding: open({ waiting: 1, device: one, failed }) });
    page.answered(add, { why: failed });
    assert.deepEqual(page.dialog.alert, { tone: 'danger', head: 'The device was not added', text: failed });
    assert.deepEqual([page.dialog.field?.hint, page.dialog.field?.wrong], ['', ''], 'said once');
  });

  it('says each way an invite ends in its own words, with Try again where another would help', () => {
    const ends: [InviteEnd, RegExp, boolean][] = [
      ['late', /5 minutes passed/, true],
      ['tries', /wrong 3 times/, true],
      ['devices', /Too many devices/, true],
      ['away', /Tabrika stopped on this computer/, true],
      ['off', /switched off in this browser/, false],
      ['gone', /not saved any more/, false],
      ['unsure', /added if it is in the list/, false],
      [{ why: 'Work is not ready for devices.' }, /^Work is not ready for devices\.$/, true],
    ];
    const said = new Set<string>();
    for (const [end, text, again] of ends) {
      const { dialog } = inviting(step({ step: 'over', end }));
      assert.match(dialog.alert?.text ?? '', text);
      assert.equal(dialog.press?.text, again ? 'Try again' : undefined, JSON.stringify(end));
      assert.equal(dialog.close.text, 'Close');
      said.add(dialog.alert?.text ?? '');
    }
    assert.equal(said.size, ends.length);
  });

  it('says so on the page when a code was typed and nothing tells how its invite ended', () => {
    const page = inviting(open({ waiting: 1, device: one })).wait();
    const add = page.dialog.press;
    assert.ok(page.press(add, '482915') !== undefined);
    page.shows({});
    assert.match(page.answered(add, 'gone'), /^This invite is over\. Look at your devices/);
    // one whose end is shown says it itself
    const shown = inviting(open({ waiting: 1, device: one })).wait();
    const press = shown.dialog.press;
    shown.press(press, '482915');
    shown.shows({ adding: step({ step: 'over', end: 'tries' }) });
    assert.equal(shown.answered(press, 'gone'), '');
  });

  it('says that a device is being added, then that it is', () => {
    const page = inviting(step({ step: 'saving', name: 'iPhone' })).wait();
    assert.equal(page.dialog.status, 'Adding iPhone…');
    assert.equal(page.press(page.dialog.close), undefined, 'too late to stop it');
    page.shows({ adding: step({ step: 'added', name: 'iPhone' }) }).wait();
    assert.deepEqual([page.dialog.alert?.head, page.dialog.close.text], ['iPhone is added to Work', 'Done']);
    assert.equal(page.dialog.press, undefined);
    assert.equal(page.shows({}).view.dialog, undefined);
  });
});

describe('removing a device', () => {
  it('asks first, names what the person clicked, and closes once it is done', () => {
    const page = withPhones(phone()).wait();
    const ask = page.list?.rows[0]?.remove;
    assert.ok(page.press(ask) !== undefined);
    assert.deepEqual([page.dialog.title, page.dialog.press?.look], ['Remove iPhone?', 'danger']);
    assert.match(page.dialog.text ?? '', /goes from every browser of this computer/);
    assert.equal(page.press(page.dialog.press), undefined, 'it showed a moment ago');
    page.wait();
    page.press(page.dialog.close);
    assert.equal(page.view.dialog, undefined, 'Cancel');
    page.press(ask);
    page.wait();
    const remove = page.dialog.press;
    const { credential } = phone();
    assert.deepEqual(page.press(remove), { send: { kind: 'deviceRemove', hub: WORK.id, credential } });
    page.answered(remove, { why: 'Tabrika could not save the change on this computer.' });
    assert.equal(page.dialog.status, 'Tabrika could not save the change on this computer.');
    page.press(remove);
    assert.equal(page.answered(remove, 'done'), '');
    assert.equal(page.view.dialog, undefined);
  });

  it('closes when the device is gone, and gives way to an invite', () => {
    const page = withPhones(phone()).wait();
    const ask = page.list?.rows[0]?.remove;
    page.press(ask);
    assert.equal(page.shows({ devices: { list: [] } }).view.dialog, undefined);
    page.shows({ devices: { list: [phone()] } });
    assert.equal(page.view.dialog, undefined, 'and does not come back by itself');
    page.press(ask);
    page.shows({ devices: { list: [phone()] }, adding: open() });
    assert.equal(page.dialog.title, 'Add a device');
  });

  it('is said on the page when no dialog says it, and what changed elsewhere is said too', () => {
    const page = withPhones(phone({ here: 'ask' })).wait();
    const [yes] = page.list?.rows[0]?.answers ?? [];
    page.press(yes);
    assert.equal(page.answered(yes, { why: 'Your computer did not confirm it.' }), 'Your computer did not confirm it.');
    page.press(yes);
    assert.match(page.answered(yes, undefined), /did not answer/);
    const said = (): string => homeView(page.model, page.now, whenText, TAB).said;
    page.shows({ devices: { list: [phone()] } });
    assert.equal(said(), 'iPhone is added in this browser too.');
    page.shows({ devices: { list: [phone(), phone({ credential: 'd'.repeat(27), name: 'iPad' })] } });
    assert.equal(said(), 'iPad is added to Work.');
    page.shows({ devices: { list: [phone()] } });
    assert.equal(said(), 'iPad is removed from Work.');
  });

  it('is said before the click that switches a hub off, or removes it', () => {
    const { model } = withPhones(phone());
    const says = (each: typeof model): string => whoView(each, '', NOW).find(({ hub }) => hub === WORK.id)?.text ?? '';
    assert.match(says(model), /Switching off .*forgets its devices here$/);
    const dialog = hubDialog(model, 'remove', WORK.id);
    assert.ok(dialog !== undefined);
    assert.match(hubDialogView(model, dialog).text.join(' '), /phones and other browsers added to it are removed too/);
    assert.doesNotMatch(says(new Page().model), /forgets/);
  });
});

describe("the page's hold on device-view.ts and qr.ts", () => {
  it('finds there each name the page runs, of the kind it runs it as', () => {
    const kinds = {
      DEVICE_START: 'object',
      deviceView: 'function',
      devicePress: 'function',
      devicePressed: 'function',
      deviceCopied: 'function',
    } as const satisfies Record<keyof DeviceLogic, 'function' | 'object'>;
    const exported: Record<string, unknown> = { ...logic };
    for (const [name, kind] of Object.entries(kinds)) assert.equal(typeof exported[name], kind, name);
    const drawn: DeviceDialog = inviting(open()).dialog;
    const { qrCode, qrPath }: QrLogic = qrCodeFile;
    // the longest link there is stays small enough for a panel
    const longest = qrCode(`${drawn.scan?.link}${'x'.repeat(300)}`.slice(0, 300));
    assert.ok(longest !== undefined && longest.length * 3 <= 256);
    assert.match(qrPath(qrCode(LINK) ?? []), /^M/);
  });
});
