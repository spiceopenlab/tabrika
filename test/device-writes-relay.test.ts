// An agent's first change on a site, answered on the device whose passkey allowed that agent (0.23.0;
// src/relay/device-writes.ts): which device is shown the ask, which answer counts and is recorded, what the agent hears,
// and what each place is told once it ended. Answers that come together, and the computer's own check, are
// device-writes-check.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NONCE_MS, newNonce } from '../extension/src/device-allow.ts';
import type { AllowState } from '../src/relay/allow-state.ts';
import { homeView } from '../src/relay/device-home.ts';
import { TALK_MAX, type TalkWrite, toDevice } from '../src/relay/device-talk.ts';
import type { Placed, Visit } from '../src/relay/device-visit.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import { ENDED_MAX, NUMBERS_KEPT } from '../src/relay/device-writes.ts';
import { A } from './device-rig.ts';
import { ALL, BrowserPart, holdPasskeys, homeKept, Link, Phone, pairings } from './device-side.ts';
import {
  agentOf,
  allows,
  cameBack,
  eachTest,
  ended,
  failed,
  homes,
  keeps,
  kept,
  logged,
  meeting,
  methods,
  type Open,
  open,
  p1,
  paired,
  phone,
  rig,
  told,
  work,
  writesOn,
} from './device-writes-phone.ts';
import { ASK_MS, CRM } from './device-writes-side.ts';
import { until } from './helpers.ts';

eachTest();

describe('the first change of an agent this device allowed', () => {
  it('is shown there and allowed there: kept with the pairing once, and its agent hears it once', async () => {
    const link = await paired();
    const heard = agentOf(link);
    const from = rig.lines.length;
    work.changes.ask(link.id);
    const ask = await open();
    const [browser] = (await phone.home()).browsers;
    const { ends, nonce, until: end, ...rest } = ask;
    assert.deepEqual(rest, {
      ...{ pairing: link.id, agent: 'research-bot', name: 'Mr research-bot', browser: browser?.id, site: CRM },
      state: 'open',
    });
    assert.ok(Math.abs(Date.parse(ends) - rig.now() - ASK_MS) < 60_000);
    assert.equal(end, pairings(rig)[0]?.until);
    await allows(ask);
    const [done] = await ended('allowed', true);
    assert.deepEqual(done, { ...rest, until: end, state: 'allowed', here: true });
    assert.deepEqual(kept(link), [CRM]);
    assert.deepEqual(heard, [{ method: 'Tabrika.firstWriteAllowed', params: { site: CRM } }]);
    const [took, ...more] = p1.sent('deviceWrite');
    assert.ok(took !== undefined && 'nonce' in took && more.length === 0);
    assert.deepEqual([took.pairing, took.site, took.nonce, took.h], [link.id, CRM, nonce, phone.page.h]);
    assert.deepEqual([took.hub, took.credential], [rig.work.id, phone.facts.credential]);
    // the log names the agent and the site, and none of what was signed
    const lines = rig.lines.slice(from).join('\n');
    assert.match(lines, /research-bot: its first change on crm\.example\.com was allowed from iPhone/);
    for (const secret of [nonce, phone.page.h, took.assertion.sig, took.assertion.client, phone.facts.credential])
      assert.ok(!lines.includes(secret));
  });

  it('is kept at Read there, with no number and no passkey', async () => {
    const link = await paired();
    const heard = agentOf(link);
    work.changes.ask(link.id);
    await keeps(await open());
    await ended('kept', true);
    assert.deepEqual(heard, [{ method: 'Tabrika.firstWriteRefused', params: { site: CRM, reason: 'refused' } }]);
    assert.deepEqual(kept(link), []);
    const [took] = p1.sent('deviceWrite');
    assert.deepEqual(took && { ...took, id: 0 }, {
      ...{ id: 0, op: 'deviceWrite', hub: rig.work.id, credential: phone.facts.credential },
      ...{ pairing: link.id, site: CRM, keep: true },
    });
  });

  it('answered on the computer, or by nobody, ends there too, and says it was not here', async () => {
    const link = await paired();
    for (const end of ['kept', 'late', 'allowed'] as const) {
      work.changes.ask(link.id);
      await open();
      work.changes.end(link.id, end);
      await ended(end, false);
    }
    // one that comes in later hears nothing of what ended before it came
    await phone.enter();
    assert.deepEqual(writesOn(), []);
  });

  it('that waits as the device comes in is in the first it hears, and in what a browser that comes back says', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const { writes } = await phone.enter();
    assert.deepEqual(
      writes?.map(({ state, pairing }) => [state, pairing]),
      [['open', link.id]],
    );
    p1.close();
    await told((all) => all.length === 0, 'nothing of a browser that left');
    await work.back('p1', '0.23.0');
    await open();
  });

  it('are listed the one that ends first before the others', async () => {
    const link = await paired(phone, 'research-bot', 'w:crm.example.com,w:mail.example.com');
    const waits = (site: string, ms: number) => {
      return { pairing: link.id, site, until: new Date(rig.now() + ms).toISOString(), nonce: newNonce() };
    };
    work.changes.lists = () => ({ writes: [waits(CRM, ASK_MS), waits('mail.example.com', ASK_MS / 2)] });
    await phone.page.say({ t: 'numbers' });
    const both = await told((writes) => writes.length === 2, 'the two of them');
    assert.deepEqual(
      both.map(({ site }) => site),
      ['mail.example.com', CRM],
    );
  });

  it('ends with its pairing, and so does what was said of how one ended', async () => {
    const link = await paired(phone, 'research-bot', 'w:crm.example.com,w:mail.example.com');
    work.changes.ask(link.id);
    await keeps(await open());
    work.changes.ask(link.id, { site: 'mail.example.com' });
    await open('mail.example.com');
    assert.equal(writesOn()?.length, 2);
    await phone.page.say({ t: 'stop', pairing: link.id });
    await told((writes) => writes.length === 0, 'nothing of a pairing that ended');
  });

  it('leaves the last five that ended, for as long as the connection is there', async () => {
    const hosts = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `${name}.example.com`);
    const link = await paired(phone, 'research-bot', hosts.map((host) => `w:${host}`).join(','));
    for (const site of hosts) {
      work.changes.ask(link.id, { site });
      await keeps(await open(site));
      await told(([first]) => first?.site === site && first.state === 'kept', `${site} kept`);
    }
    assert.deepEqual(
      writesOn()?.map(({ site }) => site),
      hosts.slice(-ENDED_MAX).reverse(),
    );
  });
});

describe('whose first change it is', () => {
  it("is never another device's to see or to answer, whatever its browser says", async () => {
    const ipad = await Phone.added(rig, work, 'iPad');
    const link = await paired();
    const heard = agentOf(link);
    // that browser would take any device's answer, and tells each of every ask
    work.changes.forAll = true;
    const theirs = await paired(ipad, 'other-bot');
    work.changes.ask(link.id);
    const ask = await open();
    work.changes.ask(theirs.id, { agent: 'other-bot' });
    assert.equal((await open(CRM, ipad)).pairing, theirs.id);
    assert.deepEqual(
      writesOn(ipad)?.map(({ pairing }) => pairing),
      [theirs.id],
      'its own alone',
    );
    await allows(ask, { of: ipad, by: ipad });
    await allows(ask, { of: ipad, by: phone });
    await keeps(ask, ipad);
    await ipad.wasRead();
    assert.equal(p1.sent('deviceWrite').length, 0);
    assert.deepEqual([methods(heard), work.changes.waits(link.id), kept(link)], [[], true, []]);
    // and the ask goes on where it belongs
    await allows(await open());
    await ended('allowed', true);
    assert.deepEqual(kept(link), [CRM]);
  });

  it("of a pairing the computer allowed is the computer's alone", async () => {
    await phone.enter();
    const link = await Link.made(meeting);
    work.knows(link.signer, 'Research bot');
    link.openIn(p1);
    await link.arrives(true);
    await link.page(p1, 'known');
    p1.send({ event: 'pairAnswer', id: link.id, code: link.talk.code, allow: true, grant: ALL });
    await until(() => pairings(rig)[0]?.state === 'allowed' || undefined, 'the Allow');
    work.changes.forAll = true;
    work.changes.ask(link.id);
    await until(() => logged('asks the person before its first change') || undefined, 'the ask');
    await phone.page.say({ t: 'numbers' });
    await keeps({ pairing: link.id, site: CRM });
    await phone.wasRead();
    assert.deepEqual(writesOn(), []);
    assert.equal(p1.sent('deviceWrites').length + p1.sent('deviceWrite').length, 0);
    assert.ok(work.changes.waits(link.id));
  });

  it('goes a little after its end, though its browser never said how it ended', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const { ends } = await open();
    rig.pass(Date.parse(ends) - rig.now() + 4_000);
    await phone.page.say({ t: 'keep', pairing: link.id, site: 'docs.example.com' }); // told again: it is still there
    await told((writes) => writes.some(({ state }) => state === 'open'), 'an ask whose end may still be said');
    work.changes.lists = () => 'nothing it can read';
    rig.pass(1_000);
    await told((writes) => writes.length === 0, 'no ask');
    assert.equal(p1.sent('deviceWrite').length, 0);
  });

  it('is signed with a number the page had, however many came since', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const ask = await open();
    for (let more = 1; more < NUMBERS_KEPT; more += 1) {
      const before = p1.sent('deviceWrites').length;
      await phone.page.say({ t: 'numbers' });
      await until(() => p1.sent('deviceWrites').length > before || undefined, `number ${more}`);
    }
    await allows(ask);
    await ended('allowed', true);
    assert.deepEqual(kept(link), [CRM]);
  });

  it('is asked of no extension older than 0.23.0, whose device is still told there is none', async () => {
    const link = await paired();
    p1.close();
    await cameBack('0.22.0');
    await told((writes) => writes.length === 0, 'none');
    await until(() => p1.sent('deviceEntered').length > 0 || undefined, 'its name asked');
    work.changes.ask(link.id);
    await until(() => logged('asks the person before its first change') || undefined, 'the ask');
    await phone.page.say({ t: 'numbers' });
    await phone.wasRead();
    assert.equal(p1.sent('deviceWrites').length, 0);
  });

  it('is nothing a browser says of a site at Read, of a pairing of another browser, or of no shape', async () => {
    const link = await paired();
    const right = {
      ...{ pairing: link.id, site: CRM, nonce: newNonce() },
      until: new Date(rig.now() + ASK_MS).toISOString(),
    };
    const second = new BrowserPart(rig, await rig.profile('p2', '0.23.0'), 'Second one');
    await phone.trustedIn(second);
    const theirs = await paired(phone, 'other-bot', undefined, second);
    const says = async (writes: unknown): Promise<TalkWrite[]> => {
      work.changes.lists = () => ({ writes });
      await phone.page.say({ t: 'numbers' });
      await phone.wasRead();
      // the relay heard that by now, so whatever it tells from here on is of that
      const before = homes();
      rig.pass(HOME_MS);
      await phone.page.say({ t: 'numbers' });
      await until(() => homes() > before || undefined, 'the list again', 3000);
      return writesOn() ?? [];
    };
    assert.equal((await says([right])).length, 1);
    for (const wrong of [
      { site: 'docs.example.com' },
      { site: 'mail.example.com' },
      { site: 7 },
      { pairing: 'A'.repeat(22) },
      { pairing: theirs.id },
      { nonce: 'x' },
      { until: 'soon' },
      { until: new Date(rig.now() - 1).toISOString() },
    ])
      assert.deepEqual(await says([{ ...right, ...wrong }, null, 'x']), [], JSON.stringify(wrong));
    assert.equal((await says([right])).length, 1);
    // an ask ends with its pairing at the latest
    const [long] = await says([{ ...right, until: '9999-01-01T00:00:00.000Z' }]);
    assert.equal(long?.state === 'open' && long.ends, long?.until);
    // what is no list says nothing, and what it said before stands
    assert.equal((await says('none')).length, 1);
    assert.equal(phone.page.unread, 0);
  });
});

describe("a passkey's answer to one", () => {
  it('counts for that very agent, site, pairing, number, channel and device alone', async () => {
    const link = await paired(phone, 'research-bot', 'w:crm.example.com,w:mail.example.com');
    const ipad = await Phone.added(rig, work, 'iPad');
    const second = await paired(phone, 'other-bot');
    work.changes.ask(link.id);
    work.changes.ask(link.id, { site: 'mail.example.com' });
    work.changes.ask(second.id, { agent: 'other-bot' });
    const isLink = (each: TalkWrite): each is Open => each.pairing === link.id && each.site === CRM;
    for (const [what, how] of [
      ['another site', { signed: { site: 'mail.example.com' } }],
      ['another pairing', { signed: { pairing: second.id, agent: 'other-bot' } }],
      ['another agent', { signed: { agent: 'Mr research-bot' } }],
      ['another number', { signed: { nonce: newNonce() } }],
      ['another channel', { h: newNonce() }],
      ['another passkey', { by: ipad }],
      ['nobody checked', { wrong: { flags: 0x01 } }],
    ] as const) {
      await phone.enter(); // three that are wrong close a connection
      const ask = (
        await told((writes) => writes.filter(({ state }) => state === 'open').length === 3, 'all three')
      ).find(isLink);
      assert.ok(ask);
      await allows(ask, how);
      const writes = await failed('passkey');
      assert.deepEqual(
        writes.map((each) => 'failed' in each && isLink(each)),
        writes.map(isLink),
        what,
      );
    }
    assert.equal(p1.sent('deviceWrite').length, 0, 'its browser heard of none');
    assert.deepEqual(kept(link), []);
    // it says so once: the next that is told says nothing of it
    await phone.page.say({ t: 'numbers' });
    await told((writes) => writes.length === 3 && !writes.some((each) => 'failed' in each), 'the asks alone');
  });

  it('that is wrong three times closes the connection', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    let nonce: string | undefined;
    for (let tries = 0; tries < 3; tries += 1) {
      const ask = await open(CRM, phone, nonce);
      nonce = ask.nonce;
      await allows(ask, { signed: { site: 'mail.example.com' } });
    }
    assert.equal(await phone.page.ends(), 1000);
    assert.ok(work.changes.waits(link.id));
  });

  it('counts with the number before the last too, and never with one that was used, or that is two minutes old', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const first = await open();
    await phone.page.say({ t: 'numbers' });
    const next = await open(CRM, phone, first.nonce);
    // its browser took the number, and not the answer
    work.changes.says = 'changed';
    await allows(first);
    await failed('changed');
    assert.equal(p1.sent('deviceWrite').length, 1);
    work.changes.says = undefined;
    await allows(first);
    await failed('passkey');
    assert.equal(p1.sent('deviceWrite').length, 1, 'a number counts once');
    rig.pass(NONCE_MS);
    await allows(next);
    await failed('late');
    assert.equal(p1.sent('deviceWrite').length, 1, 'and in time');
    assert.deepEqual(kept(link), []);
    await allows(await open());
    await ended('allowed', true);
  });

  it('whose count goes back does not hold, and the count of one that did is kept', async () => {
    const link = await paired();
    phone.passkey.count = 7;
    work.changes.ask(link.id);
    await allows(await open());
    await ended('allowed', true);
    assert.equal(homeKept(rig, rig.work).devices[0]?.count, 7);
    const second = await paired(phone, 'other-bot').catch(() => undefined);
    assert.equal(second, undefined, 'the same count again signs nobody in');
  });

  it('whose count another page went past, as it was being checked, does not hold', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    const [first, ask] = [phone.page, await open()];
    const next = await phone.here();
    const passkeys = holdPasskeys(1);
    phone.passkey.count = 5;
    await allows(ask, { page: first, h: first.h });
    await until(() => passkeys.held() === 1 || undefined, 'the answer being checked');
    phone.passkey.count = 9;
    await next.say(await phone.signs());
    await phone.home(() => true, 'the other page let in');
    passkeys.release();
    await told(
      (writes) => writes.some((each) => each.state === 'open' && each.failed === 'passkey'),
      'not taken',
      phone,
      first,
    );
    assert.equal(p1.sent('deviceWrite').length, 0);
    assert.equal(homeKept(rig, rig.work).devices[0]?.count, 9);
  });

  it('says why its browser did not take it, and one that said it was wrong counts as such', async () => {
    const link = await paired();
    work.changes.ask(link.id);
    let ask = await open();
    for (const says of ['late', 'changed', 'passkey'] as const) {
      work.changes.says = says;
      await allows(ask);
      await failed(says);
      ask = await open(CRM, phone, ask.nonce);
    }
    work.changes.says = 'something else';
    await allows(ask);
    await failed('browser');
    assert.deepEqual(kept(link), []);
    // one was wrong: two more close it
    for (let tries = 0; tries < 2; tries += 1) {
      ask = await open(CRM, phone, ask.nonce);
      await allows(ask, { h: newNonce() });
    }
    assert.equal(await phone.page.ends(), 1000);
  });
});

describe('what a device is told of all this', () => {
  it('stays inside one message: what ended goes first, then the sites, then the rest, and what waits last', () => {
    const at = '2026-12-21T12:00:00.000Z';
    const id = 'b'.repeat(21).concat('A');
    const sites = Array.from({ length: 6 }, (_, nth) => ({
      host: `${'s'.repeat(60)}.${nth}.example.com`,
      write: true,
    }));
    const works = (count: number) =>
      Array.from({ length: count }, () => ({
        ...{ id, agent: 'research-bot', until: at, sites, install: 'p1', remote: { host: A } },
      }));
    const what = { pairing: id, agent: 'a'.repeat(100), name: 'research-bot', browser: id, site: CRM, until: at };
    const waits = { ...what, state: 'open' as const, ends: at, nonce: newNonce() };
    const over = Array.from({ length: ENDED_MAX }, () => ({ ...what, state: 'kept' as const, here: true }));
    const visit = { facts: new Map(), idOf: () => id } as unknown as Visit;
    const placed = {
      home: { host: A, devices: [] },
      device: { name: 'iPhone', installs: ['p1'] },
    } as unknown as Placed;
    const view = (count: number, writes: TalkWrite[]) => {
      const allow = { host: { pairings: { allowed: () => works(count) } } } as unknown as AllowState;
      const home = homeView(placed, visit, allow, [], writes);
      const text = JSON.stringify({ t: 'home', ...home });
      assert.ok(Buffer.byteLength(text) <= TALK_MAX);
      assert.notEqual(toDevice(Buffer.from(text)), undefined, 'the page can read it');
      const states = home.writes?.map(({ state }) => state) ?? [];
      return { all: home.working.length, sites: home.working[0]?.sites.length, states };
    };
    const [open, ends] = [['open'], Array(ENDED_MAX).fill('kept')];
    assert.deepEqual(view(1, [waits, ...over]), { all: 1, sites: 6, states: [...open, ...ends] });
    let [some, most] = [0, 0];
    for (let count = 2; count <= 100; count += 1) {
      const { all, sites: shown, states } = view(count, [waits, ...over]);
      assert.equal(states[0], 'open');
      if (states.length > 1 && states.length < 1 + ENDED_MAX) some = count;
      if (states.length > 1) assert.deepEqual([all, shown], [count, 6], 'nothing else goes before what ended');
      else most = count;
    }
    assert.ok(some > 0 && most > some);
    assert.deepEqual(view(1, []), { all: 1, sites: 6, states: [] });
  });
});
