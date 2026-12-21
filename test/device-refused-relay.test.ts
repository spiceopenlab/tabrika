// An Allow from a device that is not recorded (0.22.0; src/relay/device-links.ts): each part of it that may be wrong, a
// number that is old or used, a passkey that is another's, copied or wrong three times, and a browser that does not take
// it, is out of reach or says nothing. The link waits on each time, no agent works, and the device hears why. The clock is
// the test's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NONCE_MS } from '../extension/src/device-allow.ts';
import { PASSKEY_TRIES } from '../src/relay/device-visits.ts';
import type { RelayOptions } from '../src/relay/relay.ts';
import { A, B, Rig } from './device-rig.ts';
import {
  ALL,
  type Allowing,
  type AskIn,
  BrowserPart,
  HOUR,
  holdPasskeys,
  Link,
  Phone,
  pairings,
} from './device-side.ts';
import { type FakeExtension, until } from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let notes: string[];
let p1: FakeExtension;
let work: BrowserPart;
let phone: Phone;
async function start(options: RelayOptions = {}): Promise<void> {
  notes = [];
  meeting = new MemoryMeetingPoint(A);
  rig = await Rig.start({ meetingPoint: meeting, notify: (text) => notes.push(text), ...options });
  p1 = await rig.profile('p1', '0.22.0');
  work = new BrowserPart(rig, p1, 'Work laptop');
  phone = await Phone.added(rig, work);
}
beforeEach(() => start());
afterEach(() => rig.stop());

const state = (link: Link) => pairings(rig).find(({ id }) => id === link.id)?.state;

/** The person opens the link of an agent this browser knows on the phone, and its agent comes. */
async function opened(link: Link, name = 'Research bot'): Promise<AskIn<'open'>> {
  work.knows(link.signer, name);
  await phone.enter();
  await phone.open(link);
  await phone.ask(link, 'checking');
  await link.arrives(true);
  return phone.ask(link, 'open');
}

describe('an Allow that is not recorded', () => {
  const beyond = { sites: [...ALL.sites, { host: 'mail.example.com', write: false }], forMs: HOUR };
  const refused: [string, Allowing, string][] = [
    ['a site the agent did not ask', { grant: beyond }, 'grant'],
    [
      'a site it asked to read, to change',
      { grant: { ...ALL, sites: ALL.sites.map((each) => ({ ...each, write: true })) } },
      'grant',
    ],
    ['longer than it asked', { grant: { ...ALL, forMs: 2 * HOUR } }, 'grant'],
    ['a length no page offers', { grant: { ...ALL, forMs: 61_000 } }, 'grant'],
    ['a name for an agent it knows', { name: 'Another' }, 'name'],
    ['a browser that is none', { changed: { browser: 'Z'.repeat(22) } }, 'browser'],
    ['more than was signed', { grant: { ...ALL, forMs: 15 * 60_000 }, changed: { grant: ALL } }, 'passkey'],
    ['a person not checked', { wrong: { flags: 0x01 } }, 'passkey'],
    ['another page', { wrong: { client: { origin: `https://${B}` } } }, 'passkey'],
  ];
  for (const [what, how, why] of refused) {
    it(`is one with ${what}: ${why}, no browser hears of it, and the link still waits`, async () => {
      const link = await Link.made(meeting);
      const ask = await opened(link);
      await phone.allow(link, ask, how);
      const after = await phone.ask(link, 'open', (each) => each.failed !== undefined);
      assert.equal(after.failed, why);
      assert.deepEqual([state(link), p1.sent('deviceAllow').length, notes], ['waiting', 0, []]);
      await phone.allow(link, after);
      await phone.ask(link, 'allowed');
    });
  }

  it('is one whose number is two minutes old, and new ones may be asked before', async () => {
    const link = await Link.made(meeting);
    const ask = await opened(link);
    rig.pass(NONCE_MS - 1000);
    await phone.page.say({ t: 'fresh', link: link.id });
    const fresh = await phone.ask(link, 'open', ({ takers }) => takers[0]?.nonce !== ask.takers[0]?.nonce);
    rig.pass(1000);
    await phone.allow(link, ask);
    const late = await phone.ask(link, 'open', ({ failed }) => failed !== undefined);
    assert.deepEqual([late.failed, p1.sent('deviceAllow').length], ['late', 0]);
    // the one before the last is good while it is young: the page may have signed as the new one came
    assert.equal(late.takers[0]?.nonce, fresh.takers[0]?.nonce);
    await phone.allow(link, fresh);
    await phone.ask(link, 'allowed');
  });

  it('is one its browser does not take, or answer, each said, and its number counts no more', async () => {
    const link = await Link.made(meeting);
    let ask = await opened(link);
    const says = async (why: string) => {
      const before = ask.takers[0]?.nonce;
      await phone.allow(link, ask);
      ask = await phone.ask(link, 'open', (each) => each.failed !== undefined && each.takers[0]?.nonce !== before);
      assert.deepEqual([ask.failed, state(link)], [why, 'waiting']);
    };
    for (const why of ['changed', 'late', 'name', 'grant'] as const) {
      work.says = why;
      await says(why);
    }
    work.says = 'a word of its own' as never;
    await says('browser');
    work.says = undefined;
    const heard = p1.sent('deviceAllow').length;
    // what was signed once is not taken again
    const used = p1.sent('deviceAllow').at(-1);
    const taker = ask.takers[0]?.browser;
    await phone.page.say({ t: 'allow', link: link.id, browser: taker, grant: used?.grant, assertion: used?.assertion });
    await phone.ask(link, 'open', (each) => each.failed === 'passkey');
    assert.deepEqual([p1.sent('deviceAllow').length, notes], [heard, []]);
  });

  it('is one in a browser whose hub was switched off meanwhile: it answered, and it is offered no more', async () => {
    const home = new BrowserPart(rig, await rig.profile('p2', '0.22.0'), 'Home');
    await phone.trustedIn(home);
    const link = await Link.made(meeting);
    home.knows(link.signer, 'Research bot');
    const ask = await opened(link);
    const { browsers } = await phone.home();
    const nameOf = (id?: string) => browsers.find((each) => each.id === id)?.name;
    assert.deepEqual(
      ask.takers.map(({ browser }) => nameOf(browser)),
      ['Home', 'Work laptop'],
    );
    home.on = false;
    await phone.allow(link, ask);
    const left = await phone.ask(link, 'open', ({ failed }) => failed !== undefined);
    assert.deepEqual([left.failed, left.takers.map(({ browser }) => nameOf(browser))], ['changed', ['Work laptop']]);
    // off in the last one too: it is the computer to open it on
    work.on = false;
    await phone.allow(link, left);
    await phone.ask(link, 'computer');
    assert.deepEqual([state(link), notes], ['waiting', []]);
    rig.pass(1000);
    await phone.home((told) => told.browsers.every(({ open }) => !open), 'both said to be out of reach');
  });

  it('is one in a browser that does not answer in time, or that closed: it is said to have not answered', async () => {
    await rig.stop();
    await start({ keyAskMs: 200 }); // five seconds, of the machine's own clock
    const link = await Link.made(meeting);
    const ask = await opened(link);
    const release = p1.hold('deviceAllow');
    await phone.allow(link, ask);
    const silent = await phone.ask(link, 'open', ({ failed }) => failed !== undefined);
    assert.deepEqual([silent.failed, silent.takers.length], ['browser', 1]);
    release();
    const home = new BrowserPart(rig, await rig.profile('p2', '0.22.0'), 'Home');
    home.knows(link.signer, 'Research bot');
    await phone.trustedIn(home);
    await phone.open(link);
    const both = await phone.ask(link, 'open', ({ takers }) => takers.length === 2);
    const mine = both.takers.findIndex(({ browser }) => browser === ask.takers[0]?.browser);
    p1.hold('deviceAllow');
    const before = p1.sent('deviceAllow').length;
    await phone.allow(link, both, { at: mine });
    await until(() => p1.sent('deviceAllow').length > before || undefined, 'the browser being asked');
    p1.close();
    const closed = await phone.ask(link, 'open', ({ failed }) => failed !== undefined);
    assert.deepEqual([closed.failed, closed.takers.length], ['browser', 1]);
    assert.deepEqual([state(link), notes], ['waiting', []]);
  });

  it('is one signed on another connection, for another link, or by another device', async () => {
    const link = await Link.made(meeting);
    const other = await Link.made(meeting, 'other-bot');
    work.knows(other.signer, 'Other bot');
    const ask = await opened(link);
    await phone.open(other);
    await other.arrives(true);
    const second = await phone.ask(other, 'open');
    const { page } = phone;
    // the answer for one link, sent for the other
    await phone.allow(link, ask, { changed: { link: other.id, browser: second.takers[0]?.browser } });
    await phone.ask(other, 'open', ({ failed }) => failed === 'passkey');
    // on another connection of the same device
    await phone.enter();
    const { h } = phone.page;
    await phone.open(link);
    const again = await phone.ask(link, 'open');
    Object.assign(phone.page, { h: page.h });
    await phone.allow(link, again);
    Object.assign(phone.page, { h });
    await phone.ask(link, 'open', ({ failed }) => failed === 'passkey');
    // by another device's passkey
    const ipad = await Phone.added(rig, work, 'iPad');
    await ipad.enter();
    await ipad.open(link);
    const its = await ipad.ask(link, 'open');
    await phone.allow(link, its, {}, ipad.page);
    await ipad.ask(link, 'open', ({ failed }) => failed === 'passkey');
    assert.deepEqual([state(link), state(other), p1.sent('deviceAllow').length], ['waiting', 'waiting', 0]);
  });

  it('closes the connection the third time the passkey does not hold, here or in the browser', async () => {
    const link = await Link.made(meeting);
    let ask = await opened(link);
    for (let at = 1; at < PASSKEY_TRIES; at++) {
      await phone.allow(link, ask, { wrong: { flags: 0x01 } });
      const before = phone.asks(link).length;
      await phone.ask(link, 'open', ({ failed }) => failed === 'passkey' && phone.asks(link).length >= before);
      await phone.page.say({ t: 'fresh', link: link.id });
      ask = await phone.ask(link, 'open', ({ failed }) => failed === undefined);
    }
    work.says = 'passkey';
    await phone.allow(link, ask);
    await phone.page.ends();
    assert.deepEqual([state(link), notes], ['waiting', []]);
    // the link waits for the person, on this device too
    work.says = undefined;
    const { waiting } = await phone.enter();
    assert.deepEqual(
      waiting.map(({ link: id, agent }) => [id, agent]),
      [[link.id, 'Research bot']],
    );
    await phone.open(link.id);
    await phone.allow(link, await phone.ask(link, 'open'));
    await phone.ask(link, 'allowed');
  });

  it('is one of a count that is not above the last one of that passkey', async () => {
    phone.passkey.count = 3;
    const link = await Link.made(meeting);
    const ask = await opened(link);
    await phone.allow(link, ask);
    const again = await phone.ask(link, 'open', ({ failed }) => failed === 'passkey');
    phone.passkey.count = 4;
    work.says = 'changed';
    await phone.allow(link, again);
    const third = await phone.ask(link, 'open', ({ failed }) => failed === 'changed');
    assert.equal(rig.kept()?.[0]?.devices[0]?.count, 3, 'nothing is kept of an Allow that did not count');
    work.says = undefined;
    phone.passkey.count = 5;
    await phone.allow(link, third);
    await phone.ask(link, 'allowed');
    assert.equal(rig.kept()?.[0]?.devices[0]?.count, 5);
  });

  it('is one of two whose passkey answered with one count at the same moment, on two connections', async () => {
    phone.passkey.count = 3;
    const [one, two] = [await Link.made(meeting), await Link.made(meeting, 'other-bot')];
    const first = await opened(one);
    const page = phone.page;
    phone.passkey.count = 4;
    const second = await opened(two, 'Other bot');
    phone.passkey.count = 5;
    const passkeys = holdPasskeys();
    await phone.allow(one, first, {}, page);
    await phone.allow(two, second);
    await until(() => passkeys.held() >= 2 || undefined, 'both being checked');
    passkeys.release();
    const states = () => [phone.asks(one, page).at(-1), phone.asks(two).at(-1)];
    const over = () => states().every((ask) => ask?.state === 'allowed' || (ask?.state === 'open' && ask.failed));
    await until(() => over() || undefined, 'an answer to each', 3000);
    assert.deepEqual(
      states()
        .map((ask) => ask?.state)
        .sort(),
      ['allowed', 'open'],
    );
    assert.deepEqual([notes.length, pairings(rig).filter((each) => each.state === 'allowed').length], [1, 1]);
  });

  it('is one in a browser whose switch went off, or that lost its hub, after the person read the ask', async () => {
    work.newAgents = true;
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    const { code } = await link.arrives();
    await phone.page.say({ t: 'code', link: link.id, typed: code });
    const ask = await phone.ask(link, 'open', (each) => each.code === 'right');
    work.newAgents = false;
    await phone.page.say({ t: 'fresh', link: link.id });
    await phone.ask(link, 'computer');
    await phone.allow(link, ask, { name: 'Mine' });
    await phone.wasRead();
    assert.deepEqual([state(link), p1.sent('deviceAllow').length], ['waiting', 0]);
  });
});
