// What the home page draws of what a phone or another browser of a hub may allow (0.22.0): the switch for new agents,
// when each was last used, the agents one allowed, and what stops with it as it is removed. What the extension makes of
// each press is test/device-grants.test.ts's; the rest of the list and its dialog, test/home-device-view.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEVICE_START,
  type DeviceButton,
  type DeviceDialogView,
  type DeviceListView,
  type DevicePage,
  devicePress,
  devicePressed,
  deviceView,
} from '../extension/src/device-view.ts';
import { type HomeDevice, type HomeHub, type HomeParts, homeMessage } from '../extension/src/home.ts';
import { dayText, HOME_ARM_MS, HOME_START, type HomeModel, homeRead, homeView } from '../extension/src/home-view.ts';
import { whenText } from '../extension/src/pairing.ts';
import type { PairingItem } from '../extension/src/protocol.ts';
import { INVOICE, inMinutes, NOW, PAIRINGS, RESEARCH, state } from './home-parts.ts';

const WORK: HomeHub = { id: 'A'.repeat(22), name: 'Work', host: 'a.example.net', on: true };
const HOME_HUB: HomeHub = { id: 'B'.repeat(22), name: 'Personal', host: 'b.example.net', on: true };
const PHONE: HomeDevice = {
  ...{ hub: WORK.id, credential: 'c'.repeat(27), name: 'iPhone', email: 'ana@example.com', shared: false },
  ...{ added: '2026-05-30T10:00:00.000Z', used: '2026-05-30T10:00:00.000Z', lost: false, here: 'yes' },
};
const DAY = dayText(PHONE.added, NOW);
const from = { credential: PHONE.credential, name: 'iPhone' };
const [ONE, TWO] = PAIRINGS as [PairingItem, PairingItem];
const BY_PHONE = [ONE, TWO].map((each) => ({ ...each, hub: WORK.id, device: from }));

/** A page of a relay that takes an Allow from a device, and what follows on it. */
class Page {
  model: HomeModel = HOME_START;
  page: DevicePage = DEVICE_START;
  now = NOW;
  list!: DeviceListView;
  dialog: DeviceDialogView | undefined;
  wakeAt: number | undefined;

  constructor(more: Partial<HomeParts> = {}) {
    this.shows(more);
  }

  shows({ devices, ...more }: Partial<HomeParts>): this {
    const parts = { hubs: [WORK], devices: { list: [PHONE], allow: true as const, ...devices }, ...more };
    this.model = homeRead(this.model, state(parts, this.now), this.now);
    return this.draw();
  }

  draw(): this {
    const { page, list, dialog, wakeAt } = deviceView(this.model, this.page, true, this.now, whenText);
    assert.ok(list !== undefined);
    Object.assign(this, { page, list, dialog, wakeAt });
    return this;
  }

  wait(ms = HOME_ARM_MS): this {
    this.now += ms;
    return this.draw();
  }

  press(button: DeviceButton | undefined) {
    assert.ok(button !== undefined);
    const { page, act } = devicePress(this.page, this.model, button, '', this.now);
    this.page = page;
    this.draw();
    return act;
  }

  /** The question whether to remove the phone. */
  asks(): DeviceDialogView {
    this.press(this.list.rows[0]?.remove);
    assert.ok(this.dialog !== undefined);
    return this.dialog;
  }
}
const lineOf = (device: Partial<HomeDevice>, now = NOW): string | undefined => {
  const page = new Page({ devices: { list: [{ ...PHONE, ...device }] } });
  return page.wait(now - NOW).list.rows[0]?.line;
};

describe('a device on the home page', () => {
  it('says when it was last used, today only while it is today', () => {
    const added = `ana@example.com, added ${DAY}`;
    assert.equal(lineOf({}), `${added}, not used yet`);
    assert.equal(lineOf({ used: new Date(NOW - 60_000).toISOString() }), `${added}, last used today`);
    const { used: _, ...older } = PHONE;
    assert.equal(new Page({ devices: { list: [older] } }).list.rows[0]?.line, added, 'a list that does not say');
    const page = new Page({ devices: { list: [{ ...PHONE, used: new Date(NOW).toISOString() }] } }).wait();
    const midnight = new Date(NOW).setHours(24, 0, 0, 0);
    assert.equal(page.wakeAt, midnight, 'the page draws again then');
    page.wait(midnight - page.now);
    assert.equal(page.list.rows[0]?.line, `${added}, last used ${dayText(new Date(NOW).toISOString(), NOW)}`);
    assert.equal(lineOf({ here: 'no', used: inMinutes(0) }), 'ana@example.com, not added here');
  });

  it('is said to allow agents only where it can', () => {
    assert.equal(new Page().list.text, "Open an agent's link on one of these to allow it in this browser.");
    const none = { list: [], allow: true as const };
    assert.equal(new Page({ devices: none }).list.text, 'Add your phone or another browser to allow agents from it.');
    const older = homeRead(HOME_START, state({ hubs: [WORK], devices: { list: [PHONE] } }), NOW);
    const { list } = deviceView(older, DEVICE_START, true, NOW, whenText);
    assert.match(list?.text ?? '', /^To allow an agent from a device, update Tabrika: .*tabrika update$/);
    assert.deepEqual(list?.switches, []);
  });
});

describe('the switch for new agents', () => {
  const newAgents = (on: boolean, more: { asking?: true } = {}) => [{ hub: WORK.id, on, ...more }];
  const at = (on: boolean, more: { asking?: true } = {}): Partial<HomeParts> => ({
    devices: { list: [PHONE], allow: true, newAgents: newAgents(on, more) },
  });

  it('says what a device may allow, and asks for the other of what it shows', () => {
    const page = new Page(at(false));
    const [off] = page.list.switches;
    assert.deepEqual(
      [off?.label, off?.on, off?.text],
      ['New agents may be allowed from a device', false, 'Off, a device allows only agents this browser knows'],
    );
    assert.equal(page.press(off?.press), undefined, 'it showed a moment ago');
    page.wait();
    assert.deepEqual(page.press(off?.press), { send: { kind: 'deviceNewAgents', hub: WORK.id, on: true } });
    page.shows(at(false, { asking: true }));
    const [asking] = page.list.switches;
    assert.deepEqual([asking?.on, asking?.press.busy], [false, true]);
    assert.match(asking?.text ?? '', /^Confirm on this computer with/);
    page.shows(at(true));
    const [on] = page.list.switches;
    assert.deepEqual([on?.on, on?.press.busy], [true, false]);
    assert.match(on?.text ?? '', /^On, a device can also allow an agent this browser does not know$/);
    assert.equal(page.press(on?.press), undefined, 'and its pause starts over: it means the other now');
    page.wait();
    assert.deepEqual(page.press(on?.press), { send: { kind: 'deviceNewAgents', hub: WORK.id, on: false } });
  });

  it('stays, and can be switched off, while Tabrika is away', () => {
    const away = { list: [PHONE], newAgents: newAgents(true) };
    const model = homeRead(HOME_START, state({ hubs: [WORK], link: 'down', devices: away }), NOW);
    const { page } = deviceView(model, DEVICE_START, true, NOW, whenText);
    const later = NOW + HOME_ARM_MS;
    const { list } = deviceView(model, page, true, later, whenText);
    const { act } = devicePress(page, model, list?.switches[0]?.press as DeviceButton, '', later);
    assert.deepEqual(act, { send: { kind: 'deviceNewAgents', hub: WORK.id, on: false } });
  });

  it('says why it stayed as it was, and tells a reader when it turned', () => {
    const page = new Page(at(false)).wait();
    const { press } = page.list.switches[0] as { press: DeviceButton };
    page.press(press);
    const why = 'Your computer did not confirm it, so nothing was changed.';
    const { told } = devicePressed(page.page, page.model, press, { why });
    assert.equal(told, why);
    const said = (): string => homeView(page.model, page.now, whenText).said;
    page.shows(at(true));
    assert.equal(said(), 'A device of Work may now allow new agents.');
    page.shows(at(false));
    assert.equal(said(), 'A device of Work may no longer allow new agents.');
  });

  it('is one for each hub with a device here, named once several hubs are saved', () => {
    const both = [WORK, HOME_HUB].map(({ id }) => ({ hub: id, on: id === WORK.id }));
    const devices = { list: [PHONE], allow: true as const, newAgents: both };
    assert.deepEqual(
      new Page({ hubs: [WORK, HOME_HUB], devices }).list.switches.map(({ label, on }) => [label, on]),
      [
        ['New agents may be allowed from a device of Work', true],
        ['New agents may be allowed from a device of Personal', false],
      ],
    );
  });

  it('and the tick at Remove are read from the page as they are, or not at all', () => {
    const { hub, credential } = PHONE;
    for (const message of [
      { kind: 'deviceNewAgents', hub, on: true },
      { kind: 'deviceRemove', hub, credential, stop: false },
      { kind: 'deviceRemove', hub, credential },
    ])
      assert.deepEqual(homeMessage({ ...message, more: 1 }), message);
    for (const message of [
      { kind: 'deviceNewAgents', hub },
      { kind: 'deviceNewAgents', hub, on: 'true' },
      { kind: 'deviceNewAgents', on: true },
      { kind: 'deviceRemove', hub, credential, stop: 'yes' },
    ])
      assert.equal(homeMessage(message), undefined, JSON.stringify(message));
  });
});

describe('removing a device that may allow agents', () => {
  const removal = (stop: boolean) => ({
    send: { kind: 'deviceRemove', hub: WORK.id, credential: PHONE.credential, stop },
  });

  it('names the agents it allowed that work here, and stops them too unless the tick is taken off', () => {
    const other = { ...from, credential: 'd'.repeat(27) };
    const pairings = [
      ...BY_PHONE,
      { ...ONE, id: 'O'.repeat(22), agent: 'of-the-ipad', hub: WORK.id, device: other },
      { ...ONE, id: 'P'.repeat(22), agent: 'of-this-computer', hub: WORK.id },
      { ...ONE, id: 'Q'.repeat(22), agent: 'of-another-hub', hub: HOME_HUB.id, device: from },
    ];
    const page = new Page({ hubs: [WORK, HOME_HUB], pairings });
    const { title, text, agents, stop } = page.asks();
    assert.equal(title, 'Remove iPhone?');
    assert.match(text ?? '', /^It can no longer allow or stop agents/);
    assert.deepEqual(
      agents?.rows.map(({ key, name, until }) => [key, name, /^until ./.test(until)]),
      [
        [RESEARCH, 'research-bot', true],
        [INVOICE, 'invoice-helper', true],
      ],
    );
    assert.deepEqual([stop?.label, stop?.on], ['Stop them too', true]);
    page.wait();
    assert.deepEqual(page.press(stop?.press), { stops: false }, 'a tick sends nothing');
    assert.equal(page.dialog?.stop?.on, false);
    page.press(page.dialog?.stop?.press);
    assert.equal(page.dialog?.stop?.on, true);
    page.press(page.dialog?.stop?.press);
    assert.deepEqual(page.press(page.dialog?.press), removal(false));
  });

  it('starts with the tick on each time it asks, and sends it so', () => {
    const page = new Page({ pairings: BY_PHONE });
    page.press(page.asks().stop?.press);
    page.press(page.dialog?.close);
    assert.equal(typeof page.dialog, 'undefined');
    assert.equal(page.asks().stop?.on, true);
    page.wait();
    assert.deepEqual(page.press(page.dialog?.press), removal(true));
  });

  it('offers it with none at work here, for the person’s other browsers, and says one agent as one', () => {
    const page = new Page();
    const { agents, stop } = page.asks();
    assert.equal(agents, undefined);
    assert.deepEqual([stop?.label, stop?.on], ['Stop the agents it allowed too', true]);
    assert.match(stop?.text ?? '', /None works in this browser now/);
    page.wait();
    assert.deepEqual(page.press(page.dialog?.press), removal(true));
    const one = new Page({ pairings: BY_PHONE.slice(0, 1) }).asks();
    assert.deepEqual([one.agents?.rows.length, one.stop?.label], [1, 'Stop it too']);
  });

  it('says of a shared passkey that the others may allow too', () => {
    const page = new Page({ devices: { list: [{ ...PHONE, shared: true }], allow: true } });
    assert.match(page.asks().about, /Shared with this person's other devices, which can allow agents too\.$/);
  });
});

describe('an agent a device allowed', () => {
  it('says so under Working now, by the name the device had, as plain text', () => {
    const rows = (pairings: PairingItem[]) => {
      const page = new Page({ pairings });
      return homeView(page.model, NOW, whenText).working?.rows.map(({ lines }) => lines.at(-1));
    };
    assert.deepEqual(rows([...BY_PHONE.slice(0, 1), TWO]), ['Allowed from iPhone', 'Through This computer']);
    const hostile = { ...from, name: `a‮b\n${'x'.repeat(400)}` };
    const [line = ''] = rows([{ ...ONE, device: hostile }]) ?? [];
    assert.match(line, /^Allowed from ab x+…$/);
    assert.ok(line.length < 60);
  });
});
