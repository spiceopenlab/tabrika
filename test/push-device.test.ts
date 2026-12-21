// More of a device's notifications (0.24.0; src/relay/device-notices.ts): a link that waits for it, a message that does not
// go, and where the device takes them, kept, changed and turned off. As in push.test.ts, the relay is the real one, its
// clock the test's, and nothing leaves this computer.
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { describe, it } from 'node:test';
import { pushId } from '../src/relay/device-talk.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import { devicesPath } from '../src/relay/devices.ts';
import { Link, Phone } from './device-side.ts';
import { logged, meeting, p1, phone, rig, work } from './device-writes-phone.ts';
import { until } from './helpers.ts';
import {
  changes,
  eachTest,
  held,
  later,
  leaves,
  locked,
  MAIL,
  ready,
  relay,
  sent,
  service,
  swept,
  TOLD,
  turnsOn,
  went,
} from './push-rig.ts';
import { Subscription, WORDS } from './push-side.ts';

eachTest();

describe('a link that waits', () => {
  /** The person opens the link of an agent in a tab of their browser, and its agent comes. */
  async function inTab(known = true, agent = 'research-bot'): Promise<Link> {
    const link = await Link.made(meeting, agent);
    if (known) work.knows(link.signer, 'Research bot');
    link.openIn(p1);
    await link.arrives(known);
    await link.page(p1, known ? 'known' : 'new');
    return link;
  }
  /** What its browsers said of themselves, asked for a device with no page open. */
  const asked = () => p1.sent('deviceEntered').length;

  it('is told a device whose page is closed, once its browser said that it may take it from there', async () => {
    await phone.enter();
    const mine = await turnsOn();
    await leaves();
    const before = asked();
    later(10_000);
    assert.equal(asked(), before, 'nothing is asked while nothing waits');
    const link = await inTab();
    later(8_000);
    assert.equal(sent(), 0);
    later(2_000);
    await went(1);
    const [request] = service.sent;
    assert.deepEqual(JSON.parse(mine.open(request?.body ?? Buffer.alloc(0))), WORDS);
    const ttl = Number(request?.headers.get('ttl'));
    assert.ok(ttl <= 590 && ttl >= 588, String(ttl));
    // once told, no browser is asked about it again, and the device is told no more
    const then = asked();
    assert.ok(then > before);
    later(30_000);
    later(30_000);
    assert.deepEqual([sent(), asked()], [1, then]);
    // the page that opens now lists that very link
    const { waiting } = await phone.enter();
    assert.deepEqual(
      waiting.map(({ link: id }) => id),
      [link.id],
    );
  });

  it('and a first change are told in one message, kept as long as the longer of them has left', async () => {
    const { link } = await ready({ stays: true });
    await inTab(true, 'helper-bot');
    rig.pass(4_000);
    await changes(link);
    later(10_000);
    await went(1);
    // a link waits 10 minutes from when it was opened, a first change 5 from its ask
    const ttl = Number(service.sent[0]?.headers.get('ttl'));
    assert.ok(ttl <= 586 && ttl >= 584, String(ttl));
    later(30_000);
    assert.equal(sent(), 1, 'and both were told');
  });

  it('is told a device whose page is open but not looked at', async () => {
    await phone.enter();
    await turnsOn();
    await inTab();
    const before = asked();
    later(10_000);
    await went(1);
    assert.equal(asked(), before, 'its connection knows its browsers already');
  });

  it('is not told a device that may not take it: a new agent, a browser that is away or does not say', async () => {
    await phone.enter();
    await turnsOn();
    await leaves();
    await inTab(false);
    for (let looks = 1; looks < 4; looks += 1) {
      const before = asked();
      rig.pass(10_000);
      await until(() => asked() > before || undefined, 'its browser asked');
      await swept();
    }
    assert.equal(sent(), 0);
    const before = asked();
    // the person lets a device allow new agents there: the link waits for it from then on
    work.newAgents = true;
    rig.pass(10_000);
    await until(() => asked() > before || undefined, 'its browser asked again');
    await swept();
    assert.equal(sent(), 0, 'it begins to wait now');
    later(10_000);
    await went(1);
  });

  it('is told in no message once its hub is off in that browser, or it was answered', async () => {
    await phone.enter();
    await turnsOn();
    await leaves();
    work.on = false;
    const link = await inTab();
    const before = asked();
    later(10_000);
    await until(() => asked() > before || undefined, 'its browser asked');
    await swept();
    assert.equal(sent(), 0);
    work.on = true;
    p1.send({ event: 'pairAnswer', id: link.id, code: link.talk.code, allow: false });
    await link.page(p1, 'refused');
    later(30_000);
    assert.equal(sent(), 0);
  });
});

describe('a message that does not go', () => {
  it('is tried three times for one ask, 30 seconds apart, and the log says why without the address', async () => {
    const { link, mine } = await ready();
    service.answers = () => new Response(null, { status: 503 });
    await changes(link);
    later(10_000);
    const failed = 'iPhone could not be told (503)';
    await went(1, failed);
    later(28_000);
    assert.equal(sent(), 1, 'a failed one counts among the 30 seconds');
    later(2_000);
    await went(2, failed);
    later(30_000);
    await went(3, failed);
    later(30_000);
    later(30_000);
    assert.equal(sent(), 3);
    // another ask has tries of its own
    const fetching = Object.assign(new Error(mine.to.endpoint), { code: 'ECONNRESET' });
    service.answers = () => Promise.reject(new TypeError(mine.to.endpoint, { cause: fetching }));
    await changes(link, MAIL);
    later(10_000);
    await until(() => logged('iPhone could not be told (ECONNRESET)') || undefined, 'the reason');
    service.answers = () => new Response(null, { status: 201 });
    later(30_000);
    await until(() => logged(TOLD) || undefined, 'told at last');
    assert.equal(logged(mine.to.endpoint), 0);
  });

  it('that its service sends elsewhere goes no further, and counts as one that failed', async () => {
    const { link, mine } = await ready();
    const elsewhere = 'https://127.0.0.1/x';
    service.answers = () => new Response(null, { status: 302, headers: { location: elsewhere } });
    await changes(link);
    later(10_000);
    await went(1, 'iPhone could not be told (302)');
    assert.deepEqual(
      service.sent.map(({ url, init }) => [url, init.redirect]),
      [[mine.to.endpoint, 'manual']],
    );
    service.answers = () => new Response(null, { status: 201 });
    later(30_000);
    await until(() => (sent() === 2 && logged(TOLD) === 1) || undefined, 'its second try');
    assert.ok(service.sent.every(({ url }) => url === mine.to.endpoint));
  });

  it('is sent to nobody once its device is removed while an ask waits', async () => {
    const { link } = await ready();
    await changes(link);
    later(5_000);
    await rig.send(p1, { remove: { hub: rig.work.id, credential: phone.facts.credential, stop: false } });
    assert.deepEqual(rig.kept(), []);
    later(10_000);
    later(30_000);
    assert.deepEqual([sent(), relay().devices.visits.notices.devices.size], [0, 0]);
  });

  it('as its address is over turns them off, in the file and on a page that is there', async () => {
    const { link } = await ready({ stays: true });
    service.answers = () => new Response(null, { status: 410 });
    await changes(link);
    later(10_000);
    await went(1, 'iPhone could not be told (410)');
    rig.pass(HOME_MS);
    await phone.home(({ push }) => push !== undefined && !('id' in push), 'they are off');
    assert.equal(held()?.push, undefined);
    later(30_000);
    assert.equal(sent(), 1);
  });

  it('leaves an address the page gave meanwhile, and a device that was removed', async () => {
    const { link } = await ready({ stays: true });
    const answer = service.holds();
    await changes(link);
    later(10_000);
    assert.equal(sent(), 1);
    const next = await turnsOn();
    answer(410);
    await until(() => logged('(410)') || undefined, 'the answer');
    assert.deepEqual(held()?.push, next.to);
    const again = service.holds();
    later(30_000);
    assert.equal(service.sent.at(-1)?.url, next.to.endpoint);
    await rig.send(p1, { remove: { hub: rig.work.id, credential: phone.facts.credential, stop: false } });
    again(410);
    await until(() => logged('(410)') === 2 || undefined, 'the answer');
    assert.deepEqual(rig.kept(), []);
    later(30_000);
    assert.equal(sent(), 2);
  });

  it('that no service answers holds back the next, no newer code, and stops as the relay closes', async () => {
    const { link } = await ready();
    service.holds();
    await changes(link);
    later(10_000);
    assert.equal(sent(), 1);
    await changes(link, MAIL);
    later(30_000);
    later(30_000);
    assert.equal(sent(), 1, 'one at a time for a device');
    assert.equal(relay().devices.busy, false);
    const signal = service.sent[0]?.init.signal;
    assert.equal(signal?.aborted, false);
    await rig.relay.close();
    assert.equal(signal?.aborted, true);
    assert.equal(logged('could not be told'), 0);
  });
});

describe('where a device takes its notifications', () => {
  it('is kept for that device alone, with a key made once for its hub, and said to no browser', async () => {
    const ipad = await Phone.added(rig, work, 'iPad');
    const { push: first } = await phone.enter();
    const { push: other } = await ipad.enter();
    const vapid = rig.kept()?.[0]?.vapid;
    assert.deepEqual([first, other], [{ key: vapid?.key }, { key: vapid?.key }]);
    const mine = await turnsOn();
    assert.deepEqual([held(0)?.push, held(1)?.push], [mine.to, undefined]);
    assert.equal((await phone.home()).push?.id, await pushId(mine.to.endpoint));
    // the same again writes nothing
    const path = devicesPath(rig.folder);
    const { ino } = statSync(path);
    await phone.page.say({ t: 'push', to: mine.to });
    await phone.wasRead();
    assert.equal(statSync(path).ino, ino);
    const all = JSON.stringify([p1.requests, ipad.page.heard]);
    for (const secret of [mine.to.endpoint, mine.to.p256dh, mine.to.auth, vapid?.secret ?? 'none'])
      assert.ok(!all.includes(secret));
    assert.ok(!JSON.stringify(p1.requests).includes(vapid?.key ?? 'none'));
    // a relay that starts again goes on with both
    await rig.restart();
    assert.deepEqual([rig.kept()?.[0]?.vapid, held(0)?.push], [vapid, mine.to]);
  });

  it('goes as its page turns them off, 5 seconds after they were turned on at the soonest', async () => {
    const { link, mine } = await ready({ stays: true });
    await changes(link);
    await phone.page.say({ t: 'push' });
    await phone.wasRead();
    later(2_000);
    assert.deepEqual(held()?.push, mine.to, '3 seconds after');
    later(2_000);
    await phone.home(({ push }) => push !== undefined && !('id' in push), 'they are off');
    assert.equal(held()?.push, undefined);
    later(10_000);
    assert.equal(sent(), 0);
  });

  it('changes once each 5 seconds at most, whatever its page says meanwhile, and the last word is kept', async () => {
    await phone.enter();
    const first = await turnsOn();
    const { ino } = statSync(devicesPath(rig.folder));
    const [second, last] = [new Subscription(), new Subscription()];
    const from = phone.page.heard.length;
    for (const to of [second.to, undefined, last.to])
      await phone.page.say(to === undefined ? { t: 'push' } : { t: 'push', to });
    await phone.wasRead();
    later(2_000);
    assert.deepEqual([statSync(devicesPath(rig.folder)).ino, held()?.push], [ino, first.to], '3 seconds after');
    const [two, three] = [await pushId(second.to.endpoint), await pushId(last.to.endpoint)];
    later(2_000);
    await phone.home(({ push }) => push?.id === three, 'the last word');
    assert.deepEqual(held()?.push, last.to);
    const ids = phone.page.heard.slice(from).flatMap((each) => (each.t === 'home' ? [each.push?.id] : []));
    assert.ok(!ids.includes(two), 'nor did its page hear of the others');
    // the next waits as long, from that change
    await phone.page.say({ t: 'push' });
    await phone.wasRead();
    later(3_000);
    assert.deepEqual(held()?.push, last.to);
    later(2_000);
    await phone.home(({ push }) => push !== undefined && !('id' in push), 'they are off');
  });

  it('goes at once though the file cannot be written then, and is written as soon as it can be', async () => {
    const { link } = await ready({ stays: true });
    later(5_000);
    await locked(async () => {
      await phone.page.say({ t: 'push' });
      rig.pass(HOME_MS);
      await phone.home(({ push }) => push !== undefined && !('id' in push), 'they are off');
      await changes(link);
      later(10_000);
      assert.equal(sent(), 0, 'nothing is sent where they are off');
    });
    assert.match(readFileSync(devicesPath(rig.folder), 'utf8'), /"push"/, 'the file as it was');
    later(0);
    assert.equal(held()?.push, undefined);
  });

  it('is nothing a page hears of while the key of its hub cannot be kept, nor on while its address cannot be', async () => {
    const path = devicesPath(rig.folder);
    const page = await phone.here();
    await locked(async () => {
      await page.say(await phone.signs());
      assert.equal((await phone.home()).push, undefined);
      await phone.page.say({ t: 'push', to: new Subscription().to });
      await phone.wasRead();
    });
    assert.ok(!readFileSync(path, 'utf8').includes('"push"'));
    assert.match((await phone.enter()).push?.key ?? '', /^[\w-]{87}$/);
    const from = phone.page.heard.length;
    await locked(async () => {
      await phone.page.say({ t: 'push', to: new Subscription().to });
      rig.pass(HOME_MS);
      const home = () => phone.page.heard.slice(from).find((each) => each.t === 'home');
      const said = await until(home, 'the answer');
      assert.ok(said.t === 'home');
      assert.deepEqual(Object.keys(said.push ?? {}), ['key'], 'the page sees that they are off still');
    });
  });
});
