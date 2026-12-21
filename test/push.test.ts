// The notification a device gets when an agent waits (0.24.0; src/relay/device-notices.ts, push.ts): which device is told,
// when and how often, what it is told, what the log says of it, and that an address of no push service is refused when the
// device gives it. The relay is the real one and its clock the test's; the push service is push-side.ts's, so nothing
// here leaves this computer. Each time is written out: a rule that moves fails here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { saveOsCheck } from '../src/relay/config.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import { A } from './device-rig.ts';
import { Phone } from './device-side.ts';
import { cameBack, ended, keeps, logged, open, p1, paired, phone, prompts, rig, work } from './device-writes-phone.ts';
import { CRM } from './device-writes-side.ts';
import { until } from './helpers.ts';
import {
  changes,
  eachTest,
  held,
  later,
  leaves,
  MAIL,
  ready,
  relay,
  sees,
  sent,
  service,
  turnsOn,
  went,
} from './push-rig.ts';
import { REFUSED, Subscription, signedBy, WORDS } from './push-side.ts';

eachTest();

describe('an agent that waits', () => {
  it('has the device told once, with no agent and no site in it, whether or not its page is open', async () => {
    const { link, mine } = await ready();
    const from = rig.lines.length;
    await changes(link);
    later(10_000);
    await went(1);
    const [request] = service.sent;
    assert.ok(request);
    assert.equal(request.url, mine.to.endpoint);
    const text = mine.open(request.body);
    assert.deepEqual(JSON.parse(text), WORDS);
    const { key, claims } = signedBy(request.headers.get('authorization'));
    assert.equal(key, rig.kept()?.[0]?.vapid?.key);
    assert.deepEqual([claims.aud, claims.sub], ['https://web.push.apple.com', `https://${A}`]);
    assert.ok(Math.abs(Number(claims.exp) * 1000 - rig.now() - 12 * 3_600_000) < 60_000);
    // the time the ask has left is how long the service keeps it
    const ttl = Number(request.headers.get('ttl'));
    assert.ok(ttl <= 290 && ttl >= 288, String(ttl));
    // what leaves names nobody, and the log says who was told and nothing else
    const open = `${request.url} ${JSON.stringify([...request.headers])} ${text}`;
    for (const name of ['research-bot', 'Mr research-bot', CRM, 'iPhone', 'Work laptop'])
      assert.ok(!open.includes(name), name);
    const lines = rig.lines.slice(from).join('\n');
    assert.match(lines, / iPhone was told that an agent waits$/m);
    const { endpoint, p256dh, auth } = mine.to;
    for (const secret of [endpoint, 'web.push.apple.com', p256dh, auth, key, rig.kept()?.[0]?.vapid?.secret ?? ''])
      assert.ok(!lines.includes(secret), secret);
    // it is told of that ask once, however long it waits
    later(30_000);
    later(30_000);
    assert.equal(sent(), 1);
  });

  it('is not told of before 10 seconds, nor once it was answered', async () => {
    const { link } = await ready({ stays: true });
    await changes(link);
    later(8_000);
    assert.equal(sent(), 0);
    later(2_000);
    await went(1);
    // answered on the page, on the computer, or by nobody, within those 10 seconds
    await keeps(await open());
    await ended('kept', true);
    for (const end of ['late', 'kept', 'allowed'] as const) {
      await changes(link, MAIL);
      const before = logged(MAIL);
      work.changes.end(link.id, end, MAIL);
      await until(() => logged(MAIL) > before || undefined, `the end: ${end}`);
      later(30_000);
      assert.equal(sent(), 1, end);
    }
  });

  it('within 30 seconds of the last message sends nothing, and is told at their end if it waits still', async () => {
    const { link } = await ready();
    await changes(link);
    later(10_000);
    await went(1);
    await changes(link, MAIL);
    later(15_000);
    assert.equal(sent(), 1, 'due, and too soon');
    later(13_000);
    assert.equal(sent(), 1, '28 seconds after the first');
    later(2_000);
    await went(2);
  });

  it('within 30 seconds of the last message, and answered before their end, is never told', async () => {
    const { link } = await ready();
    await changes(link);
    later(10_000);
    await went(1);
    await changes(link, MAIL);
    later(10_000);
    const before = logged(MAIL);
    work.changes.end(link.id, 'kept', MAIL);
    await until(() => logged(MAIL) > before || undefined, 'its end');
    later(30_000);
    assert.equal(sent(), 1);
  });

  it('with another is one message for both, kept as long as the longest has left', async () => {
    const { link } = await ready();
    await changes(link);
    rig.pass(4_000);
    await changes(link, MAIL);
    // both came due in one look: the relay looks every second, and here it slept
    rig.pass(286_000);
    relay().devices.sweep();
    await went(1);
    // 10 seconds are left of one and 14 of the other: a service is given 30 at least
    assert.equal(service.sent[0]?.headers.get('ttl'), '30');
    later(30_000);
    assert.equal(sent(), 1, 'and both were told');
  });

  it('is told each device whose passkey allowed it, on that very device', async () => {
    const ipad = await Phone.added(rig, work, 'iPad');
    await ipad.enter();
    const theirs = await turnsOn(ipad);
    const { link, mine } = await ready();
    await changes(link);
    later(10_000);
    await went(1);
    assert.deepEqual(
      [service.sent[0]?.url === mine.to.endpoint, theirs.to.endpoint === mine.to.endpoint],
      [true, false],
    );
    later(30_000);
    assert.equal(sent(), 1, 'and never on the other, which cannot answer it');
  });
});

describe('what the person has in front of them', () => {
  it('stays seen, though its browser leaves and comes back', async () => {
    const { link } = await ready({ stays: true });
    await changes(link);
    await open();
    await sees();
    p1.close();
    await until(() => rig.relay.browserNames().length === 0 || undefined, 'the browser gone');
    later(0);
    await cameBack();
    await open();
    later(10_000);
    later(10_000);
    assert.equal(sent(), 0);
  });

  it('is told in no message, though the page closed since; what comes after it is', async () => {
    const { link } = await ready({ stays: true });
    await changes(link);
    await open();
    await sees();
    await leaves();
    later(10_000);
    later(30_000);
    assert.equal(sent(), 0);
    await changes(link, MAIL);
    later(10_000);
    await went(1);
  });

  it('is told though its page said so before it began, or a page of another device did', async () => {
    const ipad = await Phone.added(rig, work, 'iPad');
    await ipad.enter();
    const { link } = await ready({ stays: true });
    await sees();
    rig.pass(100);
    await changes(link);
    await sees(ipad);
    later(10_000);
    await went(1);
  });

  it('within those 30 seconds is told in no message at their end', async () => {
    const { link } = await ready({ stays: true });
    await changes(link);
    later(10_000);
    await went(1);
    await changes(link, MAIL);
    later(10_000);
    await sees();
    later(30_000);
    assert.equal(sent(), 1);
  });
});

describe('a first change', () => {
  it('is told while its browser is there, and 5 minutes at most', async () => {
    const { link } = await ready();
    await changes(link);
    p1.close();
    await until(() => rig.relay.browserNames().length === 0 || undefined, 'the browser gone');
    later(10_000);
    assert.equal(sent(), 0, 'a browser that is away takes no answer');
    await cameBack();
    later(0);
    assert.equal(sent(), 0, 'it waits again from now on');
    later(10_000);
    await went(1);
    // one whose browser never said how it ended
    await changes(link, MAIL);
    rig.pass(300_000);
    relay().devices.sweep();
    assert.equal(sent(), 1);
  });

  it('is not told for a browser of before 0.23.0, where no device may answer it', async () => {
    const { link } = await ready();
    p1.close();
    await until(() => rig.relay.browserNames().length === 0 || undefined, 'the browser gone');
    await cameBack('0.22.0');
    await changes(link);
    later(10_000);
    assert.equal(sent(), 0);
  });

  it('that the computer is asked about now is not told, nor once the computer allowed it', async () => {
    const { link } = await ready();
    saveOsCheck(rig.folder, true);
    await changes(link);
    const release = rig.verifier.hold();
    work.changes.click(link.id);
    await until(() => prompts().length === 1 || undefined, "the computer's prompt");
    later(10_000);
    assert.equal(sent(), 0, 'its person is at the computer');
    // the browser says it opened the site before it answers what it was told of the check
    const heard = p1.hold('firstWriteConfirmed');
    release();
    await until(() => p1.sent('firstWriteConfirmed')[0]?.result === 'confirmed' || undefined, "the computer's yes");
    work.changes.end(link.id, 'allowed');
    await until(() => logged('the person allowed its first change') || undefined, 'the Allow');
    const asked = p1.sent('deviceWrites').length;
    await phone.enter();
    heard();
    await until(() => p1.sent('deviceWrites').length > asked + 1 || undefined, 'the relay hearing of its answer');
    await leaves();
    later(30_000);
    assert.equal(sent(), 0, 'and that is no new ask');
  });
});

describe('where a device takes its notifications', () => {
  it('is refused when it is no address of a push service, said once to its page, and nothing is kept', async () => {
    const link = await paired();
    const { to } = new Subscription();
    for (const [what, endpoint] of Object.entries(REFUSED)) {
      if (endpoint.length > 1024) continue; // no message at all: device-talk.ts's
      await phone.page.say({ t: 'push' });
      await phone.page.say({ t: 'push', to: { ...to, endpoint } });
      await phone.wasRead();
      const from = phone.page.heard.length;
      rig.pass(HOME_MS);
      const said = () => phone.page.heard.slice(from).find((each) => each.t === 'home' && each.push?.refused === true);
      const home = await until(said, `no to ${what}`);
      assert.ok(home.t === 'home' && home.push?.id === undefined);
    }
    assert.equal(held()?.push, undefined);
    await changes(link);
    later(10_000);
    assert.equal(sent(), 0);
    // its next word on them stands alone, and one refused after leaves what was kept
    const { to: kept } = await turnsOn();
    assert.equal((await phone.home()).push?.refused, undefined);
    await phone.page.say({ t: 'push', to: { ...to, endpoint: REFUSED['this computer'] } });
    rig.pass(HOME_MS);
    await phone.home(({ push }) => push?.refused === true, 'refused again');
    assert.deepEqual(held()?.push, kept);
    for (const secret of [to.endpoint, to.p256dh, to.auth, kept.endpoint]) assert.equal(logged(secret), 0);
  });
});
