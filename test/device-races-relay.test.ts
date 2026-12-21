// One link open in a tab, on two devices, or both, and everything that may happen to it at once (0.22.0;
// src/relay/device-links.ts, allow.ts): two Allows, an Allow and a refusal, its agent leaving, its hub, its device or its
// browser gone, its time running out, before an Allow, while its browser is asked, and after it. Whatever the order, one
// answer is recorded at most, the agent hears that one, the person is told of an Allow once, and every other place hears
// how it ended. The clock is the test's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CODE_MS } from '../src/relay/pairing.ts';
import { A, Rig } from './device-rig.ts';
import { ALL, type AskIn, BrowserPart, Link, Phone, pairings, settles } from './device-side.ts';
import { type FakeExtension, until } from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let notes: string[];
let p1: FakeExtension;
let work: BrowserPart;
let phone: Phone;
let ipad: Phone;
let link: Link;

beforeEach(async () => {
  notes = [];
  meeting = new MemoryMeetingPoint(A);
  rig = await Rig.start({ meetingPoint: meeting, notify: (text) => notes.push(text) });
  p1 = await rig.profile('p1', '0.22.0');
  work = new BrowserPart(rig, p1, 'Work laptop');
  phone = await Phone.added(rig, work);
  ipad = await Phone.added(rig, work, 'iPad');
  link = await Link.made(meeting);
  work.knows(link.signer, 'Research bot');
});
afterEach(() => rig.stop());

type Open = AskIn<'open'>;
const kept = () => pairings(rig).find(({ id }) => id === link.id);
const state = (of: Phone) => of.asks(link).at(-1)?.state;
const tab = () => link.shown(p1).at(-1);
/** Waits for `right`, or fails with what every place shows. */
const shows = (right: () => boolean, what: string) =>
  settles(
    () => right() || undefined,
    () => `${what}: kept ${kept()?.state} (${kept()?.why}), phone ${state(phone)}, iPad ${state(ipad)}, tab ${tab()}`,
  );

/** The link open on both devices and in a tab of their browser, its agent known both ways: each may allow it. `old`:
 * half of its ten minutes passed, and both devices came back, as one connection lasts no longer than a link. */
async function everywhere(old = false): Promise<{ on: Open; pad: Open }> {
  await phone.enter();
  await ipad.enter();
  await phone.open(link);
  await phone.ask(link, 'checking');
  await until(() => kept(), 'the link waiting');
  await ipad.open(link);
  link.openIn(p1);
  await link.page(p1, 'waiting-agent');
  await link.arrives(true);
  await link.page(p1, 'known');
  if (old) {
    await rig.later(CODE_MS / 2);
    for (const each of [phone, ipad]) {
      await each.enter();
      await each.open(link.id);
    }
  }
  return { on: await phone.ask(link, 'open'), pad: await ipad.ask(link, 'open') };
}

const answers = (allow: boolean) => {
  const { id, talk } = link;
  p1.send({ event: 'pairAnswer', id, code: talk.code, allow, ...(allow ? { grant: ALL } : {}) });
};

/** One Allow recorded, whoever gave it, and it is said once everywhere. */
async function once(by: 'phone' | 'ipad' | 'tab'): Promise<void> {
  await shows(
    () =>
      state(phone) === (by === 'phone' ? 'allowed' : 'answered') &&
      state(ipad) === (by === 'ipad' ? 'allowed' : 'answered') &&
      tab() === (by === 'tab' ? 'allowed' : 'used'),
    `the Allow of ${by} said everywhere`,
  );
  const name = { phone: 'iPhone', ipad: 'iPad', tab: undefined }[by];
  assert.deepEqual([kept()?.state, kept()?.device?.name], ['allowed', name]);
  assert.equal(notes.length, 1, 'the person is told once');
  assert.equal(meeting.heard.filter((line) => line.includes('"confirm"')).length, 1, 'and so is its room');
  for (const [of, other] of [
    [phone, by !== 'phone'],
    [ipad, by !== 'ipad'],
  ] as const) {
    const last = of.asks(link).at(-1);
    if (other) assert.deepEqual(last?.state === 'answered' ? last.by : 'none', name);
    const said = of.asks(link).filter((ask) => ['allowed', 'answered', 'refused', 'ended'].includes(ask.state));
    assert.equal(said.length, 1, 'each device hears one end');
  }
}

/** Nothing was allowed, by anyone. */
function none(right: string): void {
  assert.equal(kept()?.state, right);
  assert.equal(kept()?.install, undefined);
  assert.deepEqual(notes, []);
  assert.ok(!meeting.heard.some((line) => line.includes('"confirm"')));
  assert.equal(p1.sent('pairings').flatMap(({ list }) => list).length, 0, 'no browser ever hears of a pairing');
}

type Asks = Awaited<ReturnType<typeof everywhere>>;
interface Allower {
  by: 'phone' | 'ipad' | 'tab';
  /** What its browser is asked before it is recorded. */
  op: 'deviceAllow' | 'lookupAgain';
  allow: (asks: Asks) => Promise<void> | void;
}
const PHONE: Allower = { by: 'phone', op: 'deviceAllow', allow: ({ on }) => phone.allow(link, on) };
const IPAD: Allower = { by: 'ipad', op: 'deviceAllow', allow: ({ pad }) => ipad.allow(link, pad) };
const TAB: Allower = { by: 'tab', op: 'lookupAgain', allow: () => answers(true) };

describe('two Allows of one link', () => {
  for (const [first, second] of [
    [PHONE, IPAD],
    [IPAD, PHONE],
    [PHONE, TAB],
    [TAB, PHONE],
  ] as const) {
    it(`by the ${first.by}, then the ${second.by} while the browser is asked: the first alone counts`, async () => {
      const asks = await everywhere();
      const asked = p1.sent(first.op).length;
      const others = p1.sent(second.op).length;
      const release = p1.hold(first.op);
      await first.allow(asks);
      await until(() => p1.sent(first.op).length > asked || undefined, 'the browser being asked');
      await second.allow(asks);
      // the second one is read, and waits its turn: another message of the same place is answered after it
      if (second.by === 'tab') await rig.send(p1, { invite: { hub: rig.home.id } });
      release();
      await once(first.by);
      assert.equal(
        p1.sent(second.op).length,
        others + (first.op === second.op ? 1 : 0),
        'the second is not asked about',
      );
    });

    it(`by the ${first.by} and the ${second.by} at the same moment: one counts`, async () => {
      const asks = await everywhere();
      await Promise.all([first.allow(asks), second.allow(asks)]);
      await until(() => kept()?.state === 'allowed' || undefined, 'one of them recorded', 3000);
      const name = kept()?.device?.name;
      await once(name === 'iPhone' ? 'phone' : name === 'iPad' ? 'ipad' : 'tab');
    });

    it(`by the ${first.by}, then the ${second.by} once it was recorded: nothing more is asked or said`, async () => {
      const asks = await everywhere();
      await first.allow(asks);
      await once(first.by);
      const count = p1.requests.length;
      await second.allow(asks);
      const open = second.by === 'ipad' ? ipad : phone;
      if (second.by === 'tab') await rig.send(p1, { invite: { hub: rig.home.id } });
      else {
        // read after it: the device hears again how the link stands
        await open.open(link.id);
        await open.ask(link, 'ended');
      }
      assert.deepEqual([kept()?.state, notes.length], ['allowed', 1]);
      assert.ok(!p1.requests.slice(count).some(({ op }) => op === 'deviceAllow' || op === 'lookupAgain'));
    });
  }

  it('twice from one device: the second is no Allow, whether sent at once or signed again', async () => {
    const { on } = await everywhere();
    await Promise.all([phone.allow(link, on), phone.allow(link, on)]);
    await once('phone');
    assert.equal(work.took.length, 1);
  });

  it('the second counts when the first was not taken by its browser', async () => {
    const { pad } = await everywhere();
    const on = await phone.ask(link, 'open');
    work.says = 'grant';
    const release = p1.hold('deviceAllow');
    await phone.allow(link, on);
    await until(() => p1.sent('deviceAllow').length === 1 || undefined, 'the browser being asked');
    await ipad.allow(link, pad);
    release();
    await phone.ask(link, 'open', ({ failed }) => failed === 'grant');
    // the iPad's was asked too, and refused as the first: signed again, it is taken
    const again = await ipad.ask(link, 'open', ({ failed }) => failed === 'grant');
    work.says = undefined;
    await ipad.allow(link, again);
    await once('ipad');
  });
});

/** What may end a link, or take away what an Allow of the phone stands on: the state every place then shows. */
interface Event {
  what: string;
  happens: () => Promise<void> | void;
  old?: true;
  left: string;
  /** The relay did it: what a held Allow then finds. */
  done: () => boolean;
  /** What the other places show. */
  shown: () => boolean;
}
const ENDS: Event[] = [
  {
    what: 'the other device refuses it',
    happens: () => ipad.page.say({ t: 'refuse', link: link.id }),
    left: 'refused',
    done: () => state(ipad) === 'refused',
    shown: () => state(phone) === 'refused' && tab() === 'used',
  },
  {
    what: 'the tab refuses it',
    happens: () => answers(false),
    left: 'refused',
    done: () => tab() === 'refused',
    shown: () => state(phone) === 'refused' && state(ipad) === 'refused',
  },
  {
    what: 'its agent leaves',
    happens: () => link.leaves(),
    left: 'ended',
    done: () => kept()?.state === 'ended',
    shown: () => state(phone) === 'ended' && state(ipad) === 'ended' && tab() !== 'known',
  },
  {
    what: 'its hub is removed',
    happens: () => p1.send({ event: 'hubChange', ask: 'h', change: { remove: { id: rig.work.id } } }),
    left: 'ended',
    done: () => kept()?.state === 'ended',
    shown: () => phone.page.closed !== undefined && ipad.page.closed !== undefined && tab() === 'unknown',
  },
  {
    what: 'its ten minutes pass',
    happens: () => rig.pass(CODE_MS / 2),
    old: true,
    left: 'expired',
    done: () => kept()?.state === 'expired',
    shown: () => state(phone) === 'ended' && state(ipad) === 'ended' && tab() === 'expired',
  },
];

describe('an Allow and what ends its link', () => {
  for (const { what, happens, old, left, done, shown } of ENDS) {
    for (const { by, op, allow } of [PHONE, TAB]) {
      it(`${what} while the browser is asked about the Allow of the ${by}: nothing is recorded`, async () => {
        const asks = await everywhere(old);
        const release = p1.hold(op);
        await allow(asks);
        await until(() => p1.sent(op).length > 0 || undefined, 'the browser being asked');
        await happens();
        await shows(done, what);
        release();
        await shows(shown, `${what}, said everywhere`);
        // what the browser took reaches nothing: a message read after it changes nothing
        await rig.send(p1, { invite: { hub: rig.home.id } });
        none(left);
      });
    }

    it(`${what} before the Allow of the phone is read: nothing is asked of the browser`, async () => {
      const { on } = await everywhere(old);
      await happens();
      await shows(done, what);
      await phone.allow(link, on).catch(() => {});
      await shows(shown, `${what}, said everywhere`);
      none(left);
      assert.equal(p1.sent('deviceAllow').length, 0);
    });
  }

  it('a refusal after an Allow was recorded changes nothing, wherever it comes from', async () => {
    const { on } = await everywhere();
    await phone.allow(link, on);
    await once('phone');
    await ipad.page.say({ t: 'refuse', link: link.id });
    answers(false);
    await rig.send(p1, { invite: { hub: rig.home.id } });
    await ipad.open(link.id);
    await ipad.ask(link, 'ended');
    assert.deepEqual([kept()?.state, notes.length], ['allowed', 1]);
  });
});

describe('an Allow and what it stands on', () => {
  /** The phone's Allow is held at its browser while `happens` does; then the browser answers. */
  async function held(happens: () => Promise<unknown> | unknown, done: () => boolean, what: string): Promise<void> {
    const { on } = await everywhere();
    const release = p1.hold('deviceAllow');
    await phone.allow(link, on);
    await until(() => p1.sent('deviceAllow').length === 1 || undefined, 'the browser being asked');
    await happens();
    await shows(done, what);
    release();
  }

  it('its browser closes while it is asked: nothing is recorded, and the link waits for it', async () => {
    const { on } = await everywhere();
    p1.hold('deviceAllow');
    await phone.allow(link, on);
    await until(() => p1.sent('deviceAllow').length === 1 || undefined, 'the browser being asked');
    p1.close();
    await phone.ask(link, 'computer');
    await ipad.ask(link, 'computer');
    none('waiting');
    p1 = await work.back();
    // the first Allow is not taken up again: it is signed anew, over the new number
    const again = await phone.ask(link, 'open');
    assert.equal(kept()?.state, 'waiting');
    assert.notEqual(again.takers[0]?.nonce, on.takers[0]?.nonce);
    await phone.allow(link, again);
    await phone.ask(link, 'allowed');
    await ipad.ask(link, 'answered');
    assert.equal(notes.length, 1);
  });

  it('its device is removed from the computer: nothing is recorded, its page closes, the others go on', async () => {
    const remove = { hub: rig.work.id, credential: phone.facts.credential };
    await held(
      () => rig.send(p1, { remove }),
      () => phone.page.closed !== undefined,
      'its page closing',
    );
    await rig.send(p1, { invite: { hub: rig.home.id } });
    none('waiting');
    await ipad.page.say({ t: 'fresh', link: link.id });
    await ipad.allow(link, await ipad.ask(link, 'open'));
    await ipad.ask(link, 'allowed');
    await link.page(p1, 'used');
  });

  it('its agent is forgotten in that browser: nothing is recorded, and it is new there', async () => {
    const { fingerprint } = link.signer;
    await held(
      () => {
        p1.savedAgents.delete(fingerprint);
        p1.send({ event: 'forgetAgent', fingerprint });
      },
      () => state(ipad) === 'computer',
      'the other device hearing that it is the computer to open it on',
    );
    await phone.ask(link, 'computer');
    none('waiting');
  });

  it("its agent is forgotten while that browser is asked about the tab's Allow: nothing is recorded", async () => {
    await everywhere();
    const release = p1.hold('lookupAgain');
    answers(true);
    await until(() => p1.sent('lookupAgain').length === 1 || undefined, 'the browser being asked');
    p1.send({ event: 'forgetAgent', fingerprint: link.signer.fingerprint });
    await phone.ask(link, 'computer');
    release(); // it says that it holds the key, as it did a moment before
    for (const { id } of [rig.home, rig.work]) await rig.send(p1, { invite: { hub: id } });
    none('waiting');
  });

  it('its page closed: what the person signed still counts, and the others hear of it', async () => {
    await held(
      () => phone.page.leave(),
      () => true,
      'nothing',
    );
    await ipad.ask(link, 'answered');
    await link.page(p1, 'used');
    assert.deepEqual([kept()?.state, kept()?.device?.name, notes.length], ['allowed', 'iPhone', 1]);
    rig.pass(1000);
    assert.equal((await phone.enter()).working.length, 1);
  });

  it('the relay stops while its browser is asked: nothing is recorded, and nothing waits after', async () => {
    const { on } = await everywhere();
    p1.hold('deviceAllow');
    await phone.allow(link, on);
    await until(() => p1.sent('deviceAllow').length === 1 || undefined, 'the browser being asked');
    await rig.restart();
    assert.notEqual(kept()?.state, 'allowed');
    assert.deepEqual(notes, []);
    p1 = await work.back();
    await until(() => rig.a.controls.length > 1 || undefined, 'the room again');
    assert.deepEqual((await phone.enter()).waiting, []);
  });

  it('two links of two agents, allowed at the same moment: each is its own', async () => {
    const other = await Link.made(meeting, 'other-bot');
    work.knows(other.signer, 'Other bot');
    const { on } = await everywhere();
    await ipad.open(other);
    await other.arrives(true);
    const its = await ipad.ask(other, 'open');
    await Promise.all([phone.allow(link, on), ipad.allow(other, its)]);
    await phone.ask(link, 'allowed');
    await ipad.ask(other, 'allowed');
    assert.deepEqual(
      pairings(rig).map(({ agent, state: how, device }) => [agent, how, device?.name]),
      [
        ['research-bot', 'allowed', 'iPhone'],
        ['other-bot', 'allowed', 'iPad'],
      ],
    );
    assert.equal(notes.length, 2);
  });
});

describe("the computer's own check and an Allow from a device", () => {
  /** The check at Allow is on, and asks about the tab's Allow. */
  async function asking(): Promise<{ on: Open; release: () => void }> {
    const before = rig.verifier.asks().length;
    p1.send({ event: 'osCheck', on: true });
    await until(() => p1.sent('pairings').at(-1)?.osCheck?.on === true || undefined, 'the check on', 3000);
    const { on } = await everywhere();
    const release = rig.verifier.hold();
    answers(true);
    await until(() => rig.verifier.asks().length > before || undefined, 'the computer asking', 3000);
    return { on, release };
  }

  it('stops its prompt about the tab once a device allowed the link, and records that alone', async () => {
    const { on, release } = await asking();
    await phone.allow(link, on);
    await once('phone');
    const prompt = rig.verifier.prompts().at(-1);
    await until(() => prompt?.signal?.aborted || undefined, 'its prompt stopped');
    release();
    assert.equal(p1.sent('lookupAgain').length, 0);
  });

  it('that says no refuses the link everywhere', async () => {
    const { release } = await asking();
    rig.verifier.answer = 'no';
    release();
    await phone.ask(link, 'refused');
    await ipad.ask(link, 'refused');
    none('ended');
  });
});
