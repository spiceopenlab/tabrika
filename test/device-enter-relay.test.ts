// A device that was added and comes back (0.22.0; src/relay/device-visits.ts, device-home.ts): how it signs in, what it
// is told before and after, how many connections there are and for how long, what is kept of it, and what it may stop and
// remove. The clock is the test's: nothing here waits for a limit to pass.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { TalkHome } from '../src/relay/device-talk.ts';
import {
  ENTER_KEPT_MS,
  HOME_MS,
  PASSKEY_TRIES,
  UNSIGNED_MAX,
  UNUSED_MS,
  USED_MS,
  VISITS_MAX,
} from '../src/relay/device-visits.ts';
import * as words from '../src/relay/device-words.ts';
import { devicesPath, type Home } from '../src/relay/devices.ts';
import { ENTER_MS, SOCKET_MS, WAITING_MAX } from '../src/relay/home-room.ts';
import { removeHub } from '../src/relay/hubs.ts';
import type { Pairing } from '../src/relay/pairing.ts';
import { randomSecret, seatHash } from '../src/relay/remote.ts';
import { A, ANA, B, Rig } from './device-rig.ts';
import { ALL, BrowserPart, HOUR, holdPasskeys, Phone, pairings } from './device-side.ts';
import { type FakeExtension, until } from './helpers.ts';
import type { TestDevice } from './home-hub.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let notes: string[];
let p1: FakeExtension;
let work: BrowserPart;
let phone: Phone;
beforeEach(async () => {
  notes = [];
  meeting = new MemoryMeetingPoint(A);
  rig = await Rig.start({ meetingPoint: meeting, notify: (text) => notes.push(text) });
  p1 = await rig.profile('p1', '0.22.0');
  work = new BrowserPart(rig, p1, 'Work laptop');
  phone = await Phone.added(rig, work);
});
afterEach(() => rig.stop());

const kinds = (page: TestDevice): string[] => page.heard.map(({ t }) => t);
const device = (at = 0) => (rig.kept() as Home[])[0]?.devices[at];
const said = (right: () => boolean, what: string) => until(() => right() || undefined, what, 3000);
/** What it is told once the second between two `home` passed. */
const next = (of: Phone, right: (home: TalkHome) => boolean, what: string) => {
  rig.pass(HOME_MS);
  return of.home(right, what);
};

describe('a device that signs in', () => {
  it('hears that its passkey may answer, then all there is on this computer, and nothing else', async () => {
    const page = await phone.here();
    assert.deepEqual(page.heard, [{ t: 'sign' }]);
    await page.say(await phone.signs());
    const { t, browsers, devices, push, ...rest } = await phone.home();
    // `writes` is there with none in it: the page knows it may answer a first change
    assert.deepEqual(rest, { device: 'iPhone', waiting: [], working: [], writes: [] });
    assert.deepEqual(push, { key: rig.kept()?.[0]?.vapid?.key }, 'its notifications are off, and it may turn them on');
    assert.deepEqual(
      browsers.map(({ name, open }) => ({ name, open })),
      [{ name: 'Work laptop', open: true }],
    );
    const { credential } = phone.facts;
    assert.deepEqual(devices, [
      { credential, name: 'iPhone', added: device()?.added, used: device()?.used, own: true },
    ]);
    assert.deepEqual([t, kinds(page), page.closed], ['home', ['sign', 'home'], undefined]);
    // no install id, no account of the browser's, no email: nothing of them leaves
    const told = JSON.stringify(page.heard);
    for (const secret of ['p1xxxx', 'Brave', ANA]) assert.ok(!told.includes(secret));
    assert.deepEqual(p1.sent('deviceEntered').map(({ hub, credential: of }) => [hub, of])[0], [
      rig.work.id,
      credential,
    ]);
  });

  it('hears nothing for anything it says before that, but the end', async () => {
    const link = { id: 'L'.repeat(22) };
    for (const say of [
      { t: 'open', link },
      { t: 'stop', pairing: link.id },
      { t: 'refuse', link: link.id },
      { t: 'numbers' },
      { t: 'keep', pairing: link.id, site: 'crm.example.com' },
      { t: 'seen' },
      { t: 'push' },
      { t: 'hello', proof: randomSecret() },
      { t: 'nothing' },
    ]) {
      const page = await phone.join();
      await page.say(say);
      assert.equal(await page.ends(), 1000, String(say.t));
      assert.deepEqual(page.heard, []);
      const late = await phone.here();
      await late.say(say);
      await late.ends();
      assert.deepEqual(kinds(late), ['sign'], String(say.t));
    }
    assert.equal(p1.sent('deviceEntered').length, 0);
    assert.equal(p1.sent('deviceHello').length, 1, 'the one it was added with');
  });

  it('is told no for an answer that does not hold, whatever is wrong with it, and closed', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    for (const [what, answer] of [
      ['another channel', () => phone.signs(phone.page, {}, randomSecret())],
      ['another hub', () => phone.signs(phone.page, { host: B })],
      ['another page', () => phone.signs(phone.page, { client: { origin: `https://${B}` } })],
      ['nobody checked', () => phone.signs(phone.page, { flags: 0x01 })],
      ['another passkey', async () => ({ ...(await other.signs(phone.page)), credential: phone.facts.credential })],
      ['a passkey never added', async () => ({ ...(await phone.signs()), credential: 'A'.repeat(32) })],
    ] as const) {
      const page = await phone.here();
      await page.say(await answer());
      assert.equal(await page.ends(what), 1000);
      assert.deepEqual(kinds(page), ['sign', 'no'], what);
    }
    assert.equal(p1.sent('deviceEntered').length, 0);
  });

  it('is told no once it was removed, though it said it was here before', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    const page = await phone.here();
    await rig.send(p1, { remove: { hub: rig.work.id, credential: phone.facts.credential, stop: false } });
    await page.say(await phone.signs());
    await page.ends();
    assert.deepEqual(kinds(page), ['sign', 'no']);
    // removed while the passkey's answer was being checked
    await Phone.added(rig, work, 'Pixel');
    const ipad = await other.here();
    const passkeys = holdPasskeys();
    await ipad.say(await other.signs());
    await said(() => passkeys.held() === 1, 'its answer being checked');
    await rig.send(p1, { remove: { hub: rig.work.id, credential: other.facts.credential } });
    passkeys.release();
    await ipad.ends();
    assert.deepEqual(kinds(ipad), ['sign', 'no']);
  });

  it('is told no once its hub is not saved, before the relay is told so, and one that is in is closed', async () => {
    await phone.enter();
    const inside = phone.page;
    const page = await phone.here();
    removeHub(rig.folder, rig.work.id, () => {});
    await page.say(await phone.signs(page));
    await page.ends();
    assert.deepEqual(kinds(page), ['sign', 'no']);
    await inside.say({ t: 'open', link: { id: 'L'.repeat(22) } });
    await inside.ends();
    assert.deepEqual(kinds(inside), ['sign', 'home']);
  });

  it('lets one in of two connections whose passkey answers with one count at the same moment', async () => {
    phone.passkey.count = 7;
    const pages = [await phone.here(), await phone.here()];
    const passkeys = holdPasskeys();
    for (const page of pages) await page.say(await phone.signs(page));
    await said(() => passkeys.held() === 2, 'both being checked');
    passkeys.release();
    await said(() => pages.every((page) => page.heard.length === 2), 'an answer to each');
    assert.deepEqual(pages.map((page) => kinds(page)[1]).sort(), ['home', 'no']);
  });

  it("keeps the count of its passkey, and takes none that is not above it: a copied passkey's", async () => {
    phone.passkey.count = 5;
    await phone.enter();
    assert.equal(device()?.count, 5);
    for (const count of [5, 4, 0]) {
      const page = await phone.here();
      await page.say(await phone.signs(page, { count }));
      await page.ends();
      assert.deepEqual(kinds(page), ['sign', 'no'], String(count));
    }
    // nothing is written of an answer that does not hold
    const wrong = await phone.here();
    await wrong.say(await phone.signs(wrong, { count: 9, host: B }));
    await wrong.ends();
    assert.equal(device()?.count, 5);
    await rig.restart();
    phone.passkey.count = 5;
    await until(() => rig.a.controls.length > 1 || undefined, 'the room again');
    const page = await phone.here();
    await page.say(await phone.signs());
    await page.ends();
    assert.deepEqual(kinds(page), ['sign', 'no'], 'kept over a restart');
  });

  it('has its last use written the first time, then once an hour at most, and every browser hears it', async () => {
    await rig.later(60_000);
    await phone.enter();
    const before = device()?.used;
    assert.notEqual(before, device()?.added, 'it was used');
    await rig.later(60_000);
    await phone.enter();
    assert.equal(device()?.used, before, 'less than an hour ago');
    await rig.later(USED_MS);
    await phone.enter();
    const used = device()?.used ?? '';
    assert.ok(Date.parse(used) - Date.parse(before ?? '') >= USED_MS);
    await until(() => rig.devices(p1)?.some((each) => each.used === used) || undefined, 'the list with its use');
  });
});

describe('the connections of devices', () => {
  it('are three at most before the passkey, three minutes each', async () => {
    const pages: TestDevice[] = [];
    for (let at = 0; at < UNSIGNED_MAX; at++) pages.push(at === 0 ? await phone.join() : await phone.here());
    await assert.rejects(phone.join());
    assert.notEqual(await phone.page.ends(), undefined, 'one more is closed, and nothing is said to it');
    assert.deepEqual(phone.page.heard, []);
    assert.deepEqual(
      pages.map(({ closed }) => closed),
      [undefined, undefined, undefined],
    );
    await rig.later(ENTER_MS);
    for (const page of pages) await page.ends();
    await phone.enter();
  });

  it('make place, the oldest first, once it waited 30 seconds: pages nobody answers lock nobody out', async () => {
    const pages: TestDevice[] = [];
    for (let at = 0; at < UNSIGNED_MAX; at++) {
      pages.push(await phone.here());
      rig.pass(1_000);
    }
    rig.pass(ENTER_KEPT_MS - 10_000);
    await assert.rejects(phone.join(), 'none waited long enough');
    rig.pass(7_000);
    await phone.enter();
    await pages[0]?.ends();
    assert.deepEqual(
      pages.map(({ closed }) => closed === undefined),
      [false, true, true],
    );
  });

  it('are two at most of one device once in, the oldest closed, and ten minutes each', async () => {
    const pages: TestDevice[] = [];
    for (let at = 0; at <= VISITS_MAX; at++) {
      await phone.enter();
      pages.push(phone.page);
    }
    await pages[0]?.ends();
    assert.deepEqual(
      pages.map(({ closed }) => closed === undefined),
      [false, true, true],
    );
    const other = await Phone.added(rig, work, 'iPad');
    await other.enter();
    assert.equal(pages[1]?.closed, undefined, 'another device counts for itself');
    rig.pass(ENTER_MS);
    await next(other, () => true, 'still told');
    assert.equal(pages[1]?.closed, undefined, 'one that is in stays');
    rig.pass(SOCKET_MS);
    for (const page of [...pages, other.page]) await page.ends();
  });

  it('may have eight messages waiting once in, and one more closes it', async () => {
    await phone.enter();
    const { page } = phone;
    const release = p1.hold('deviceEntered');
    const ask = () => page.say({ t: 'open', link: { id: 'L'.repeat(22) } });
    for (let at = 0; at <= WAITING_MAX; at++) await ask();
    await said(() => p1.sent('deviceEntered').length === 2, 'the first one being read');
    release();
    await said(() => page.heard.filter(({ t }) => t === 'ask').length >= 2 * WAITING_MAX, 'an answer to each');
    assert.equal(page.closed, undefined);
    const again = p1.hold('deviceEntered');
    for (let at = 0; at <= WAITING_MAX + 1; at++) await ask();
    await page.ends();
    again();
  });

  it('close at a message no page sends once in', async () => {
    for (const say of [{ t: 'here' }, { t: 'hello', proof: randomSecret() }, { t: 'open', link: { id: 'short' } }]) {
      await phone.enter();
      await phone.page.say(say);
      await phone.page.ends(String(say.t));
    }
  });

  it('may be those of a device to be added while an invite is open, and of one that was, side by side', async () => {
    const open = await rig.invite(p1);
    await phone.enter();
    const { page, knock } = await rig.knocks(open);
    await rig.saves(open, knock, page.facts.credential);
    await page.told('added');
    assert.equal((await next(phone, ({ devices }) => devices.length === 2, 'both')).devices.length, 2);
  });
});

describe('what a device that is in sees', () => {
  /** A pairing as the relay keeps it, live in the browser of `install`. */
  const pairing = (id: string, changed: Partial<Pairing> = {}): Pairing => ({
    ...{ id: id.repeat(22), agent: `agent-${id}`, forMs: HOUR, created: new Date(rig.now()).toISOString() },
    ...{ codeUntil: new Date(rig.now()).toISOString(), codeHash: 'x', claimHash: '', state: 'allowed', acked: true },
    ...{ install: 'p1xxxxxxxxxxxxxxxxxxxx', browser: 'Brave (p1)', until: new Date(rig.now() + HOUR).toISOString() },
    ...{ tokenHash: 'x', version: '0.22.0', sites: ALL.sites, remote: { host: A, seat: randomSecret(), key: 'K' } },
    ...changed,
  });
  /** The relay starts again with these, their rooms there. */
  async function withPairings(list: Pairing[]): Promise<void> {
    for (const { id, remote } of list)
      if (remote !== undefined) await meeting.create(id, seatHash(randomSecret()), seatHash(remote.seat));
    await rig.restart(() => writeFileSync(`${rig.folder}/pairings.json`, JSON.stringify({ v: 1, pairings: list })));
    p1 = await rig.profile('p1', '0.22.0');
    work = new BrowserPart(rig, p1, 'Work laptop');
    work.holds(phone.facts);
    await until(() => rig.a.controls.length > 1 || undefined, 'the room again');
  }

  it('is the agents that work through its hub in its browsers: six sites of each, and who allowed them', async () => {
    const many = Array.from({ length: 9 }, (_, at) => ({ host: `s${at}.example.com`, write: at === 0 }));
    await withPairings([
      pairing('a', { sites: many, device: { credential: 'c', name: 'iPad' }, knownAs: 'Research bot' }),
      pairing('b'),
      pairing('c', { remote: { host: B, seat: randomSecret(), key: 'K' } }),
      pairing('d', { install: 'other'.padEnd(22, 'x') }),
      (({ remote: _, ...local }) => local)(pairing('e')),
    ]);
    const { working, browsers } = await phone.enter();
    const browser = browsers[0]?.id;
    assert.deepEqual(
      working.map(({ until: _, ...each }) => each),
      [
        ...[
          { pairing: 'a'.repeat(22), agent: 'Research bot', browser, sites: many.slice(0, 6), more: 3, from: 'iPad' },
        ],
        ...[{ pairing: 'b'.repeat(22), agent: 'agent-b', browser, sites: ALL.sites }],
      ],
    );
  });

  it('fits in one message however much there is', async () => {
    const long = (at: number) => ({ host: `${`${at}`.padEnd(40, 'a')}.${'b'.repeat(40)}.example.com`, write: true });
    const many = Array.from({ length: 20 }, (_, at) => long(at));
    // more of them than one message holds with six sites each
    const ids = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'].flatMap((one) => [one, `${one}0`]);
    await withPairings(
      ids.map((id) => ({ ...pairing('a', { sites: many }), id: id.padEnd(22, '_'), agent: `agent-${id}` })),
    );
    const { working } = await phone.enter();
    assert.deepEqual([working.length, phone.page.unread], [100, 0]);
    assert.ok(working.every(({ sites }) => sites.length < 6));
    assert.ok(working.every(({ sites, more }) => sites.length + (more ?? 0) === 20));
  });

  it('is stopped there: one of those, and the person is told which device did it', async () => {
    await withPairings([pairing('a'), pairing('c', { remote: { host: B, seat: randomSecret(), key: 'K' } })]);
    await phone.enter();
    for (const id of ['c', 'z']) await phone.page.say({ t: 'stop', pairing: id.repeat(22) });
    await phone.page.say({ t: 'stop', pairing: 'a'.repeat(22) });
    // its list is told once a second at most: the stop is in before that second passes
    await until(() => pairings(rig).some(({ state }) => state === 'ended'), 'the end');
    await next(phone, ({ working }) => working.length === 0, 'none works');
    await until(() => notes[0], 'the person being told');
    assert.deepEqual(notes, ["Tabrika: agent-a's pairing with Brave (p1) ended: stopped from iPhone. Its tabs close."]);
    assert.deepEqual(
      pairings(rig).map(({ agent, state }) => [agent, state]),
      [
        ['agent-a', 'ended'],
        ['agent-c', 'allowed'],
      ],
    );
  });

  it('is its browsers by the name each says, kept for when one is closed, and never with an account', async () => {
    const p2 = await rig.profile('p2', '0.22.0');
    const home = new BrowserPart(rig, p2, 'Work laptop');
    const p3 = await rig.profile('p3', '0.21.0');
    const old = new BrowserPart(rig, p3, 'never asked');
    await phone.trustedIn(home);
    await phone.trustedIn(old);
    const names = ({ browsers }: TalkHome) => browsers.map(({ name, open }) => `${name} ${open ? 'open' : 'closed'}`);
    assert.deepEqual(names(await phone.enter()), ['Work laptop open', 'Work laptop 2 open', 'A browser closed']);
    const first = (await phone.home()).browsers.map(({ id }) => id);
    p2.close();
    await next(phone, (told) => names(told)[1] === 'Work laptop 2 closed', 'one closed');
    assert.deepEqual(
      (await phone.home()).browsers.map(({ id }) => id),
      first,
      'one id each on one connection',
    );
    p1.close();
    await rig.restart();
    await until(() => rig.a.controls.length > 1 || undefined, 'the room again');
    const again = await phone.enter();
    assert.deepEqual(names(again), ['Work laptop closed', 'Work laptop 2 closed', 'A browser closed']);
    assert.ok(
      again.browsers.every(({ id }) => !first.includes(id)),
      'others on another',
    );
    assert.equal(p3.sent('deviceEntered').length, 0, 'an older extension is asked nothing');
  });

  it('is told once a second at most, whole, and only what is another', async () => {
    await phone.enter();
    const { page } = phone;
    const count = () => page.heard.filter(({ t }) => t === 'home').length;
    const other = await Phone.added(rig, work, 'iPad');
    const third = await Phone.added(rig, work, 'Pixel');
    assert.equal(count(), 1, 'within the second');
    const told = await next(phone, ({ devices }) => devices.length > 1, 'the others');
    assert.deepEqual(
      told.devices.map(({ name, own }) => [name, own]),
      [
        ['iPhone', true],
        ['iPad', false],
        ['Pixel', false],
      ],
    );
    assert.equal(count(), 2);
    await other.enter();
    await third.enter();
    rig.pass(HOME_MS);
    await next(
      phone,
      ({ devices }) => devices.every(({ added, used, own }) => own || used !== added),
      'their first use',
    );
    const heard = count();
    for (let at = 0; at < 3; at++) {
      rig.pass(HOME_MS);
      await other.enter();
      await third.enter();
    }
    assert.equal(count(), heard, 'nothing moved');
  });

  it('says that a browser is out of reach once its hub was switched off there, as the device opens a link', async () => {
    assert.deepEqual(
      (await phone.enter()).browsers.map(({ open }) => open),
      [true],
    );
    rig.pass(HOME_MS);
    work.on = false;
    await phone.open('L'.repeat(22));
    await phone.home(({ browsers }) => browsers[0]?.open === false, 'its browser out of reach');
  });

  it('is nothing of a hub that is off in its browser, or a browser that does not answer', async () => {
    work.on = false;
    assert.deepEqual(
      (await phone.enter()).browsers.map(({ open }) => open),
      [false],
    );
    work.on = true;
    assert.deepEqual(
      (await phone.enter()).browsers.map(({ open }) => open),
      [true],
    );
  });
});

describe('a device that goes', () => {
  it('has its connections closed as it is removed, from the computer, at once', async () => {
    await phone.enter();
    const first = phone.page;
    await phone.enter();
    const { credential } = phone.facts;
    assert.deepEqual(await rig.send(p1, { remove: { hub: rig.work.id, credential } }), {});
    for (const page of [first, phone.page]) {
      await page.ends();
      assert.equal(kinds(page).at(-1), 'no');
    }
  });

  it('is removed from another with its passkey over that very thing, and never by itself', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    await other.enter();
    await phone.enter();
    await phone.removes(phone.facts);
    await phone.removes(other.facts, { host: B });
    // signed for one, sent for another
    const third = await Phone.added(rig, work, 'Pixel');
    const { credential } = third.facts;
    rig.pass(HOME_MS);
    assert.equal((await phone.home(({ devices }) => devices.length === 3, 'all three')).devices.length, 3);
    await phone.removes(other.facts);
    await other.page.ends();
    await next(phone, ({ devices }) => devices.length === 2, 'two left');
    await rig.listed(p1, ['iPhone', 'Pixel']);
    assert.ok(rig.lines.some((line) => line.endsWith(`iPad was removed from ${A}, from iPhone`)));
    assert.equal(phone.page.closed, undefined);
    assert.ok(credential !== other.facts.credential);
  });

  it('closes at the third answer of its passkey that does not hold', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    await phone.enter();
    for (let at = 1; at <= PASSKEY_TRIES; at++) {
      assert.equal(phone.page.closed, undefined);
      await phone.removes(other.facts, { flags: 0x01 });
      if (at < PASSKEY_TRIES) await phone.page.say({ t: 'stop', pairing: 'z'.repeat(22) });
    }
    await phone.page.ends();
    await rig.listed(p1, ['iPhone', 'iPad']);
  });

  it('is dropped once nobody used it for 90 days, and one that was used stays', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    await rig.later(UNUSED_MS - USED_MS);
    await other.enter();
    await rig.listed(p1, ['iPhone', 'iPad']);
    rig.pass(USED_MS);
    await rig.listed(p1, ['iPad']);
    assert.ok(rig.lines.some((line) => line.includes(`iPhone was not used for 90 days, so it was removed from ${A}`)));
    // a clock that jumps, as a computer starts with a wrong one, takes none off; the last one goes with its room
    await rig.later(UNUSED_MS);
    assert.deepEqual(
      rig.kept()?.map(({ devices }) => devices.length),
      [1],
    );
    rig.pass(USED_MS);
    await rig.listed(p1, []);
    await Rig.heard(rig.a, 'end');
  });

  it('is not dropped by a clock that went back', async () => {
    await rig.later(-2 * UNUSED_MS);
    await phone.enter();
    await rig.listed(p1, ['iPhone']);
    assert.ok(Math.abs(Date.parse(device()?.used ?? '') - rig.now()) < HOUR, 'its use is told by the clock there is');
  });

  it('goes with its hub, and the relay that stops closes it too', async () => {
    await phone.enter();
    const { page } = phone;
    const p2 = await rig.profile('p2', '0.22.0');
    const home = new BrowserPart(rig, p2, 'Home', rig.home);
    const there = await Phone.added(rig, home, 'Pixel', rig.home);
    await there.enter();
    p1.send({ event: 'hubChange', ask: 'h', change: { remove: { id: rig.work.id } } } as never);
    await page.ends();
    assert.equal(there.page.closed, undefined);
    const stopped = there.page.ends();
    await rig.restart();
    await stopped;
  });
});

describe('the switch for new agents', () => {
  it('is asked of the computer, in the name of the browser, and only a yes is one', async () => {
    const change = { newAgents: { hub: rig.work.id } };
    const before = rig.verifier.asks().length;
    assert.deepEqual(await rig.send(p1, change), {});
    assert.equal(rig.verifier.asks().length, before + 1);
    assert.ok(JSON.stringify(rig.verifier.asks().at(-1)).includes(words.newAgentsText('Brave (p1)')));
    rig.verifier.answer = 'no';
    assert.deepEqual(await rig.send(p1, change), { why: words.NOT_CONFIRMED_WHY });
    assert.ok((await rig.send(p1, { newAgents: { hub: 'Z'.repeat(22) } })).why);
    const old = await rig.profile('p2', '0.21.0');
    assert.deepEqual(await rig.send(old, change), { why: words.UNKNOWN_WHY });
    assert.equal(rig.verifier.asks().length, before + 2);
  });
});

describe('the file of the devices', () => {
  it('of 0.21.0 is read as it is, and one with a count or a name that is none is set aside', async () => {
    const [home] = rig.kept() as [Home];
    assert.ok(!('names' in home) && !('count' in (home.devices[0] as object)), 'as 0.21.0 writes it');
    await phone.enter();
    assert.deepEqual((rig.kept() as Home[])[0]?.names, { p1xxxxxxxxxxxxxxxxxxxx: 'Work laptop' });
    const write = (changed: object, of: object = {}) => {
      const devices = home.devices.map((each) => ({ ...each, ...of }));
      writeFileSync(devicesPath(rig.folder), JSON.stringify({ v: 1, homes: [{ ...home, ...changed, devices }] }));
    };
    for (const [changed, of] of [
      [{ names: ['x'] }, {}],
      [{ names: { short: 'Work' } }, {}],
      [{ names: { [home.hub]: 'two\nlines' } }, {}],
      [{}, { count: 0 }],
      [{}, { count: '7' }],
    ] as [object, object][]) {
      await rig.restart(() => write(changed, of));
      assert.deepEqual(rig.kept(), undefined, JSON.stringify([changed, of]));
    }
    await rig.restart(() => write({}));
    assert.equal(rig.kept()?.[0]?.devices.length, 1);
  });
});

describe('the log', () => {
  it('holds no email, no install id, no hash of a channel and no answer of a passkey', async () => {
    const other = await Phone.added(rig, work, 'iPad');
    const from = rig.lines.length;
    await phone.enter();
    await phone.removes(other.facts, { host: B });
    await phone.removes(other.facts);
    await other.enter().catch(() => {});
    await rig.listed(p1, ['iPhone']);
    const lines = rig.lines.slice(from).join('\n');
    assert.match(lines, /iPhone signed in on work\.example\.com/);
    for (const secret of [ANA, phone.page.h, phone.facts.credential, 'p1xxxx']) assert.ok(!lines.includes(secret));
  });
});
