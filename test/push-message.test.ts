// One message to a device's push service (0.24.0; src/relay/push.ts): the addresses it may go to and no other, how it is
// sealed and signed, and how each answer is read. Nothing here leaves this computer; when a device is sent one is
// push.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ttlOf } from '../src/relay/device-notices.ts';
import {
  encrypted,
  isPushAddress,
  newVapid,
  PUSH_MS,
  pushTaken,
  type SendWith,
  sendPush,
  vapidIn,
} from '../src/relay/push.ts';
import { A } from './device-rig.ts';
import { PushService, REFUSED, Subscription, signedBy, WORDS } from './push-side.ts';

describe('the address of a push service', () => {
  it('is one of four companies, compared whole or by its last labels', () => {
    for (const address of [
      'https://web.push.apple.com/QGuR3Kf',
      'https://api.push.apple.com/3/device/x',
      'https://a.b.push.apple.com/x',
      'https://fcm.googleapis.com/fcm/send/dpH5lCsTSSM:APA91bHqjZxM0VImWWqDRN7U',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABY',
      'https://wns2-par02p.notify.windows.com/w/?token=AwYAAABe%2b1',
    ])
      assert.equal(isPushAddress(address), true, address);
    for (const [what, address] of Object.entries(REFUSED)) assert.equal(isPushAddress(address), false, what);
  });

  it('is taken with a key that is a point of the curve alone, so that no message fails to be sealed', () => {
    const { to } = new Subscription();
    assert.deepEqual(pushTaken({ ...to, more: 1 }), to);
    const point = Buffer.from(to.p256dh, 'base64url');
    const other = (at: number, byte: number) => {
      const bytes = Buffer.from(point);
      bytes[at] = byte;
      return bytes.toString('base64url');
    };
    for (const p256dh of [
      other(64, (point[64] ?? 0) ^ 1),
      other(0, 6 + ((point[64] ?? 0) % 2)), // the same point in a form no browser gives
      Buffer.concat([Buffer.of(4), Buffer.alloc(64)]).toString('base64url'),
      point.subarray(0, 64).toString('base64url'),
    ])
      assert.equal(pushTaken({ ...to, p256dh }), undefined, p256dh);
    assert.equal(pushTaken({ ...to, endpoint: REFUSED['another port'] }), undefined);
    assert.equal(pushTaken({ ...to, auth: undefined }), undefined);
  });
});

describe('the key of a hub', () => {
  it('is a pair as it was kept, or none', () => {
    const [mine, other] = [newVapid(), newVapid()];
    assert.deepEqual([mine.key.length, mine.secret.length], [87, 43]);
    assert.notEqual(mine.key, other.key);
    assert.deepEqual(vapidIn({ ...mine, more: 1 }), mine);
    const zero = Buffer.alloc(32).toString('base64url');
    for (const kept of [
      undefined,
      null,
      'x',
      { key: mine.key },
      { ...mine, key: other.key },
      { ...mine, secret: zero },
      { ...mine, secret: mine.key },
      { key: 7, secret: 7 },
    ])
      assert.equal(vapidIn(kept), undefined, JSON.stringify(kept));
  });
});

describe('a message to one browser', () => {
  it('is sealed as RFC 8291 says, by the example of its Appendix A', () => {
    const sender = {
      key: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
      secret: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    };
    const to = {
      p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    };
    const salt = Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url');
    const sealed = encrypted('When I grow up, I want to be a watermelon', to, { sender, salt });
    assert.equal(
      sealed.toString('base64url'),
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK' +
        '6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('opens for that browser alone, and is sealed anew each time', () => {
    const [mine, other] = [new Subscription(), new Subscription()];
    const [first, second] = [encrypted('one text', mine.to), encrypted('one text', mine.to)];
    assert.deepEqual([mine.open(first), mine.open(second)], ['one text', 'one text']);
    assert.notDeepEqual(first.subarray(0, 86), second.subarray(0, 86), 'neither its salt nor its key comes twice');
    assert.throws(() => other.open(first));
    assert.throws(() => encrypted('x'.repeat(4096), mine.to), /longer than one record/);
  });

  const sender = newVapid();
  const by = (service: PushService, more: Partial<SendWith> = {}): SendWith => {
    return {
      ...{ host: A, ttl: 60, now: 1_800_000_000_500, fetch: service.fetch, signal: new AbortController().signal },
      ...more,
    };
  };

  it('is signed for its service alone, for 12 hours, in the name of the hub', async () => {
    const service = new PushService();
    const mine = new Subscription('https://fcm.googleapis.com/fcm/send/x:y');
    assert.deepEqual(await sendPush(mine.to, sender, by(service)), { how: 'sent', why: '201' });
    const [request] = service.sent;
    assert.ok(request);
    assert.deepEqual([request.url, request.init.method, request.init.redirect], [mine.to.endpoint, 'POST', 'manual']);
    const { authorization, ...headers } = Object.fromEntries(request.headers);
    assert.deepEqual(headers, {
      ...{ ttl: '60', urgency: 'high', topic: 'tabrika-waits' },
      ...{ 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream' },
    });
    assert.deepEqual(signedBy(authorization ?? null), {
      key: sender.key,
      claims: { aud: 'https://fcm.googleapis.com', exp: 1_800_000_000 + 12 * 3600, sub: `https://${A}` },
    });
    assert.deepEqual(JSON.parse(mine.open(request.body)), WORDS);
  });

  it('is taken, over or failed by the status alone: no redirect is followed, and no word of the answer is read', async () => {
    const service = new PushService();
    const { to } = new Subscription();
    for (const [status, how] of [
      ...[200, 201, 202].map((each) => [each, 'sent'] as const),
      ...[404, 410].map((each) => [each, 'gone'] as const),
      ...[301, 302, 307, 308, 400, 403, 413, 429, 500, 503].map((each) => [each, 'failed'] as const),
    ]) {
      let cancelled = false;
      const body = new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      });
      service.answers = () => new Response(body, { status, headers: { location: 'https://evil.example/x' } });
      assert.deepEqual(await sendPush(to, sender, by(service)), { how, why: String(status) });
      assert.ok(cancelled, `the body of ${status}`);
    }
    assert.ok(service.sent.every(({ url }) => url === to.endpoint));
    service.answers = () => Response.error(); // as a browser's own fetch says a redirect it did not follow
    assert.deepEqual(await sendPush(to, sender, by(service)), { how: 'failed', why: 'redirect' });
  });

  it('that cannot be sent says so by a short code, never with its address', async () => {
    const service = new PushService();
    const { to } = new Subscription();
    const fails = (error: unknown) => {
      service.answers = () => Promise.reject(error);
      return sendPush(to, sender, by(service));
    };
    const cause = Object.assign(new Error(`getaddrinfo ENOTFOUND ${to.endpoint}`), { code: 'ENOTFOUND' });
    assert.equal((await fails(new TypeError('fetch failed', { cause }))).why, 'ENOTFOUND');
    assert.equal((await fails(Object.assign(new Error(to.endpoint), { code: to.endpoint }))).why, 'no answer');
    assert.equal((await fails(to.endpoint)).why, 'no answer');
    assert.equal((await fails(undefined)).why, 'no answer');
    // a service that never answers is given up
    service.answers = ({ init: { signal } }) => {
      assert.ok(signal);
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    };
    assert.deepEqual(await sendPush(to, sender, by(service, { limitMs: 5 })), {
      ...{ how: 'failed', why: 'no answer in time' },
    });
    assert.ok(PUSH_MS <= 10_000);
    // a key that was never checked is a failure too, and an address off the list is never asked for anything
    service.answers = () => new Response(null, { status: 201 });
    const { length } = service.sent;
    assert.equal((await sendPush({ ...to, p256dh: 'AAAA' }, sender, by(service))).how, 'failed');
    for (const endpoint of Object.values(REFUSED))
      assert.equal((await sendPush({ ...to, endpoint }, sender, by(service))).how, 'failed');
    assert.equal(service.sent.length, length);
  });
});

describe('how long a push service keeps a message', () => {
  it('is as long as the longest of its asks has left, 30 seconds at least and 10 minutes at most', () => {
    const now = 1_800_000_000_000;
    assert.equal(ttlOf([now + 90_999, now + 45_000], now), 90);
    assert.equal(ttlOf([now + 45_000, now + 90_999], now), 90);
    assert.equal(ttlOf([now + 30_999], now), 30);
    assert.equal(ttlOf([now + 29_000, now - 5_000], now), 30);
    assert.equal(ttlOf([now + 600_999], now), 600);
    assert.equal(ttlOf([now + 3_600_000, now + 60_000], now), 600);
    // an ask whose end is not known is kept the longest, and a sum that turned into nothing the shortest
    assert.equal(ttlOf([Number.POSITIVE_INFINITY], now), 600);
    assert.equal(ttlOf([Number.NaN], now), 30);
  });
});
