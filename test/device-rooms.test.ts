// This computer's room on a hub, and what devices and hubs may make it do (0.21.0; src/relay/home-room.ts, invite.ts,
// home-hub.ts): how many devices an invite takes at once, how long each step may last, a hub that lies, floods or goes
// quiet, and that no secret is ever logged. The clock is the test's: nothing here waits for a limit to pass.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { WebSocketServer } from 'ws';
import { INVITE_MS, KNOCKS, newSecret } from '../extension/src/device-knock.ts';
import * as words from '../src/relay/device-words.ts';
import { HttpHomeHub } from '../src/relay/home-hub.ts';
import { HANDSHAKE_MS, HELLO_MS, HomeRoom, PING_MS, SILENT_MS, SOCKET_MS, TEXTS_MAX } from '../src/relay/home-room.ts';
import { REFUSALS } from '../src/relay/invite.ts';
import { homePrologue } from '../src/relay/noise.ts';
import { MeetingPointError, randomId, randomSecret } from '../src/relay/remote.ts';
import { ANA, type Open, Rig } from './device-rig.ts';
import { type FakeExtension, until } from './helpers.ts';
import { facts, MemoryHomeHub, TestDevice } from './home-hub.ts';

let rig: Rig;
let p1: FakeExtension;
beforeEach(async () => {
  rig = await Rig.start();
  p1 = await rig.profile('p1');
});
afterEach(() => rig.stop());

const joins = (open: Open, email = ANA) => TestDevice.join(open.memory, open.holder.invite, email);
/** A device whose hello was taken. */
async function greeted(open: Open): Promise<TestDevice> {
  const page = await (await joins(open)).shake();
  await page.hello();
  await page.told('ready');
  return page;
}
/** Once the relay told the browser an invite ended, why. */
const ended = async () => (await until(() => p1.sent('inviteOver')[0], 'the end of the invite')).why;

describe('a device that holds no invite', () => {
  it('is closed at its hello, and what it says of itself is asked of nobody', async () => {
    const open = await rig.invite(p1);
    const page = await (await joins(open)).shake();
    await page.hello(randomSecret());
    assert.equal(await page.ends(), 1000);
    assert.equal(p1.sent('deviceHello').length, 1);
    // hello taken, then a knock that is not its own
    const other = await greeted(open);
    await other.knock({ name: 'Another name' });
    await other.ends();
    assert.deepEqual([page.heard, other.heard.map(({ t }) => t)], [[], ['ready']]);
    assert.deepEqual(open.holder.taken, []);
  });

  it('is closed at anything but what is due, and at a channel of another room', async () => {
    const open = await rig.invite(p1);
    for (const say of [
      (page: TestDevice) => page.knock(), // before its hello
      (page: TestDevice) => page.say({ t: 'hello' }),
      (page: TestDevice) => page.say({ t: 'bye' }),
      (page: TestDevice) => page.say({ t: 'added' }),
      async (page: TestDevice) => page.raw(new Uint8Array(40)), // no frame of its channel
      async (page: TestDevice) => page.raw(new Uint8Array()),
    ]) {
      const page = await (await joins(open)).shake();
      await say(page);
      await page.ends();
      assert.deepEqual(page.heard, []);
    }
    assert.deepEqual([p1.sent('deviceHello'), p1.sent('deviceKnock')], [[], []]);
    await assert.rejects((await joins(open)).shake(homePrologue('other.example.com', open.holder.invite.room)));
  });

  it('knocks once a connection, and not with parts of another shape', async () => {
    const open = await rig.invite(p1);
    for (const wrong of [
      { name: '' },
      { name: 'x'.repeat(41) },
      { name: 'i\nPhone' },
      { credential: 'AAAA' },
      { key: '' },
      { alg: 1.5 },
    ]) {
      const page = await greeted(open);
      await page.knock(wrong);
      await page.ends();
    }
    assert.deepEqual(p1.sent('deviceKnock'), [], 'the browser was asked about none');
    const { page } = await rig.knocks(open);
    await page.knock();
    await page.ends();
    assert.equal(p1.sent('deviceKnock').length, 1);
    const [asked] = p1.sent('deviceKnock');
    assert.deepEqual(Object.keys(asked?.knock ?? {}).sort(), [
      ...['alg', 'credential', 'email', 'h', 'key', 'knock', 'name', 'proof', 'shared'],
    ]);
  });

  it('says one thing at a time: a second frame while the browser is asked about the first closes it', async () => {
    const open = await rig.invite(p1);
    const release = p1.hold('deviceHello');
    const page = await (await joins(open)).shake();
    await page.hello();
    await until(() => p1.sent('deviceHello').length === 1 || undefined, 'the browser being asked');
    await page.hello();
    await page.ends();
    release();
    assert.equal(p1.sent('deviceHello').length, 1, 'the second was not asked about');
    assert.deepEqual(page.heard, []);
  });

  it('is told no code when the browser answers anything but a yes with a salt', async () => {
    const open = await rig.invite(p1);
    for (const answer of [
      undefined,
      null,
      'yes',
      {},
      { taken: true },
      { taken: true, salt: 'c2hvcnQ' },
      { taken: 1 },
    ]) {
      const page = await greeted(open);
      p1.takesKnock = async () => answer;
      await page.knock();
      await page.ends();
      assert.deepEqual(
        page.heard.map(({ t }) => t),
        ['ready'],
      );
    }
    for (const answer of [undefined, null, 'yes', {}, { taken: 1 }]) {
      const page = await (await joins(open)).shake();
      p1.takesHello = async () => answer;
      await page.hello();
      await page.ends();
      assert.deepEqual(page.heard, []);
    }
  });

  it('ends the invite at the 20th refusal, and the devices that wait hear so', async () => {
    const open = await rig.invite(p1);
    const { page: waiting } = await rig.knocks(open);
    for (let at = 0; at < REFUSALS - 1; at++) {
      const page = await (await joins(open)).shake();
      await page.hello(randomSecret());
      await page.ends();
    }
    assert.deepEqual([p1.sent('inviteOver'), waiting.closed], [[], undefined]);
    const last = await (await joins(open)).shake();
    await last.hello(randomSecret());
    assert.equal(await ended(), words.FLOOD_WHY);
    assert.deepEqual(await waiting.told('over'), { t: 'over', why: 'devices' });
    await Rig.heard(rig.a, 'end');
    assert.deepEqual(rig.kept(), undefined);
  });
});

describe('an invite', () => {
  it('holds three devices before their hello and three after, and no more', async () => {
    const open = await rig.invite(p1);
    const first = [await joins(open), await joins(open), await joins(open)];
    await Promise.all(first.map((page) => page.shake()));
    assert.equal(await (await joins(open)).ends(), 4001, 'the relay dropped it');
    for (const page of first) await page.hello();
    for (const page of first) await page.told('ready');
    const fourth = await (await joins(open)).shake();
    await fourth.hello();
    await fourth.ends();
    assert.equal(p1.sent('deviceHello').length, 3, 'the browser was not asked');
    first[0]?.leave();
    await first[0]?.ends().catch(() => {});
    await until(async () => (await greeted(open).catch(() => undefined)) || undefined, 'a place that is free again');
  });

  it('closes a device that takes too long: 20 seconds to shake hands, 10 to say hello, 10 minutes in all', async () => {
    const open = await rig.invite(p1);
    const mute = await joins(open);
    const shaken = await (await joins(open)).shake();
    rig.pass(HELLO_MS);
    await shaken.ends();
    assert.equal(mute.closed, undefined);
    rig.pass(HANDSHAKE_MS - HELLO_MS);
    await mute.ends();
    // a browser that does not answer about a hello
    const release = p1.hold('deviceHello');
    const asked = await (await joins(open)).shake();
    await asked.hello();
    await until(() => p1.sent('deviceHello').length === 1 || undefined, 'the browser being asked');
    rig.pass(HELLO_MS);
    await asked.ends();
    release();
    assert.ok(SOCKET_MS >= INVITE_MS, 'a device of an open invite reaches its end first');
  });

  it('ends after five minutes, and its room with it', async () => {
    const open = await rig.invite(p1);
    const { page, knock } = await rig.knocks(open);
    rig.pass(INVITE_MS - 1_000);
    await Rig.heard(rig.a, 'control', 2); // the hub answered nothing in all that time: its socket is another one
    const late = await greeted(open);
    rig.pass(1_000);
    assert.equal(await ended(), words.LATE_WHY);
    for (const each of [page, late]) assert.deepEqual(await each.told('over'), { t: 'over', why: 'late' });
    assert.deepEqual(await rig.send(p1, { save: { hub: rig.work.id, knock } }), { why: words.NO_INVITE_WHY });
    await Rig.heard(rig.a, 'end');
    assert.equal(p1.sent('inviteOver').length, 1, 'said once');
  });

  it('ends as its person says, and its devices hear why; the browser that said so is told nothing', async () => {
    for (const why of ['stopped', 'tries', 'devices'] as const) {
      const { page } = await rig.knocks(await rig.invite(p1));
      assert.deepEqual(await rig.send(p1, { end: { hub: rig.work.id, why } }), {});
      assert.deepEqual(await page.told('over'), { t: 'over', why });
    }
    assert.deepEqual(p1.sent('inviteOver'), []);
  });

  it('gives way to a new one of the same hub, and not to one of another hub', async () => {
    const p2 = await rig.profile('p2');
    const [first, other] = [await rig.invite(p1), await rig.invite(p1, rig.home)];
    // one browser holds two invites here: each hub's own answers what is asked
    p1.takesHello = (request) => (request.hub === rig.work.id ? first : other).holder.hello(request);
    p1.takesKnock = (request) => (request.hub === rig.work.id ? first : other).holder.knock(request);
    const [{ page }, { page: elsewhere }] = [await rig.knocks(first), await rig.knocks(other)];
    const second = await rig.invite(p2);
    assert.equal(await ended(), words.REPLACED_WHY);
    assert.equal(p1.sent('inviteOver')[0]?.hub, rig.work.id);
    assert.deepEqual(await page.told('over'), { t: 'over', why: 'stopped' });
    assert.equal(elsewhere.closed, undefined);
    assert.notEqual(second.holder.invite.room, first.holder.invite.room);
    // the link of the first opens nothing now
    assert.equal(await (await joins(first)).ends(), 4404);
  });

  it('takes a passkey that asks again in place of its first ask', async () => {
    const open = await rig.invite(p1);
    const device = facts();
    const first = await rig.knocks(open, ANA, device);
    first.page.leave();
    const again = await rig.knocks(open, ANA, device);
    const save = (knock: string) => rig.send(p1, { save: { hub: rig.work.id, knock } });
    assert.deepEqual(await save(first.knock), { why: words.NO_KNOCK_WHY });
    assert.deepEqual(await save(again.knock), {});
  });
});

describe('the knocks of an invite', () => {
  it('are six at most in the relay too, whatever the browser takes', async () => {
    const open = await rig.invite(p1);
    for (let at = 0; at < KNOCKS; at++) (await rig.knocks(open)).page.leave();
    const page = await greeted(open);
    await page.knock();
    await page.ends();
    assert.equal(p1.sent('deviceKnock').length, KNOCKS + 1);
    assert.deepEqual(
      page.heard.map(({ t }) => t),
      ['ready'],
    );
  });
});

describe('a hub that is not to be trusted', () => {
  const hubSays = (text: string) => rig.a.controls.at(-1)?.send(text);

  it('has every device with no email, or one of another shape, dropped', async () => {
    await rig.invite(p1);
    for (const email of [
      undefined,
      null,
      7,
      '',
      'ana',
      'Ana@example.com',
      ' ana@example.com',
      'a@b\n',
      'a@b@c',
      `${'a'.repeat(250)}@b.co`,
    ]) {
      const id = randomId();
      hubSays(JSON.stringify({ open: id, email }));
      await until(() => rig.a.heard.includes(`text {"drop":"${id}"}`) || undefined, `the drop of ${email}`);
    }
    assert.equal(Rig.count(rig.a, 'connection'), 0);
  });

  it('that lets another email in the room of a device has it dropped, with an invite open or none', async () => {
    await rig.adds(p1);
    const dropped = async (email: string) => {
      const id = randomId();
      hubSays(JSON.stringify({ open: id, email }));
      await until(() => rig.a.heard.includes(`text {"drop":"${id}"}`) || undefined, `the drop of ${email}`);
    };
    await dropped('eve@example.com');
    const open = await rig.invite(p1);
    assert.equal(await (await joins(open, 'eve@example.com')).ends(), 4403, 'the hub refuses it itself');
    await dropped('eve@example.com');
    assert.equal(p1.sent('deviceHello').length, 1, 'the device it was added with');
  });

  it('has the right email dropped too while the room holds no device and its invite takes no more', async () => {
    const open = await rig.invite(p1);
    const { knock } = await rig.knocks(open);
    // saved in the relay, and its browser did not say that it holds the key: it may not come back yet
    assert.deepEqual(await rig.send(p1, { save: { hub: rig.work.id, knock } }), {});
    const id = randomId();
    hubSays(JSON.stringify({ open: id, email: ANA }));
    await until(() => rig.a.heard.includes(`text {"drop":"${id}"}`) || undefined, 'the drop');
  });

  it('with no invite open, a device that says it holds one is closed, and no browser is asked', async () => {
    const page = await rig.adds(p1);
    const [home] = rig.kept() ?? [];
    assert.ok(home !== undefined && page.closed !== undefined);
    const { host, room, key }: { host: string; room: string; key: string } = home;
    for (const say of [
      (each: TestDevice) => each.hello(randomSecret()),
      (each: TestDevice) => each.knock(),
      (each: TestDevice) => each.say({ t: 'enter' }),
    ]) {
      const again: TestDevice = await (
        await TestDevice.join(rig.a, { host, room, key, secret: newSecret() }, ANA)
      ).shake();
      await say(again);
      await again.ends();
      assert.deepEqual(again.heard, []);
    }
    assert.deepEqual([p1.sent('deviceHello').length, p1.sent('deviceKnock').length], [1, 1]);
  });

  it('may say anything on the control socket, and is cut off when it says too much', async () => {
    const open = await rig.invite(p1);
    for (const text of ['', 'null', '[]', '7', '{', '{"open":1}', '{"open":"short"}', `{"open":"${'a'.repeat(5000)}"}`])
      hubSays(text);
    hubSays(JSON.stringify({ open: randomId(), email: ANA })); // no device waits on it
    await rig.knocks(open);
    const sockets = Rig.count(rig.a, 'control');
    for (let at = 0; at <= TEXTS_MAX; at++) hubSays('{}');
    rig.pass(5_000);
    await Rig.heard(rig.a, 'control', sockets + 1);
    await until(() => rig.a.controls.length === sockets + 1 || undefined, 'a new control socket');
    await rig.knocks(open);
  });
});

describe('the room of a computer', () => {
  let time: number;
  let hub: MemoryHomeHub;
  let said: string[];
  let room: HomeRoom;
  const now = () => time;
  /** Lets the hub hear what was sent and answer it. The hub hashes a seat before it answers, on another thread: so each
   * turn waits for a hash of its own, which on a slow machine takes longer than any number of empty turns. */
  const settle = async () => {
    for (let at = 0; at < 10; at++) {
      await crypto.subtle.digest('SHA-256', new Uint8Array(1));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  /** The relay looks at its rooms this much later. */
  const later = async (ms: number) => {
    time += ms;
    room.sweep();
    await settle();
  };
  const tries = () => Rig.count(hub, 'control');
  const pings = () => hub.heard.filter((line) => line === 'text ping').length;

  beforeEach(async () => {
    time = Date.now();
    said = [];
    hub = new MemoryHomeHub('work.example.com', now);
    const hooks = {
      opened: () => said.push('opened'),
      lost: () => said.push('lost'),
      reached: (up: boolean) => said.push(up ? 'up' : 'down'),
    };
    room = new HomeRoom(hub, { room: randomId(), seat: randomSecret() }, hooks, now);
    await room.make();
    assert.equal(await room.up(), true);
  });
  afterEach(() => room.stop());

  it('is opened again when its socket is lost, less and less often, and that is said once', async () => {
    hub.refuses.set('control', 503);
    hub.controls.at(-1)?.close(1011, 'gone');
    await settle();
    for (const [at, wait] of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000].entries()) {
      await later(wait - 1);
      assert.equal(tries(), at + 1, `not before ${wait}`);
      await later(1);
      assert.equal(tries(), at + 2, `at ${wait}`);
    }
    assert.deepEqual(said, ['down']);
    hub.refuses.clear();
    await later(30_000);
    assert.deepEqual(said, ['down', 'up']);
    // it holds: the next loss waits a second again
    await later(PING_MS);
    hub.controls.at(-1)?.close(1011, 'gone');
    await settle();
    const before = tries();
    await later(1_000);
    assert.equal(tries(), before + 1);
  });

  it('says it is there every 25 seconds, and opens another socket when none answers for 60', async () => {
    await later(PING_MS - 1);
    assert.equal(pings(), 0);
    await later(1);
    assert.equal(pings(), 1);
    await later(PING_MS);
    assert.deepEqual([pings(), tries()], [2, 1]);
    hub.answers = false;
    await later(PING_MS);
    await later(SILENT_MS - PING_MS - 1);
    assert.equal(tries(), 1);
    await later(1);
    assert.equal(tries(), 2, 'silent for 60 seconds');
    hub.answers = true;
    // a clock that went back, as one set right by hand, never makes it wait on
    await later(-3_600_000);
    assert.equal(tries(), 3);
  });

  it('that the hub does not know any more is asked for never again', async () => {
    await hub.lose(room.id);
    await settle();
    assert.deepEqual(said, ['lost']);
    const heard = hub.heard.length;
    for (let at = 0; at < 5; at++) await later(60_000);
    assert.equal(await room.up(), false);
    assert.deepEqual([hub.heard.length, said], [heard, ['lost']]);
  });
});

describe('what the relay logs', () => {
  it('holds no secret, no code and no email of a device, whatever happened', async () => {
    const p2 = await rig.profile('p2');
    const phone = facts('My phone');
    const open = await rig.invite(p1);
    const wrong = await (await joins(open)).shake();
    const badProof = randomSecret();
    await wrong.hello(badProof);
    await wrong.ends();
    const { page, knock } = await rig.knocks(open, ANA, phone);
    await rig.saves(open, knock, phone.credential);
    await page.told('added');
    const of = { hub: rig.work.id, credential: phone.credential };
    await rig.send(p2, { trust: of });
    await rig.send(p2, { held: of });
    const kept = rig.kept()?.[0];
    rig.a.refuses.set('control', 500);
    rig.a.controls.at(-1)?.close(1011, `reason ${kept?.seat}`);
    // the relay hears of the close a moment later, and waits from then: the clock moves until it has tried again
    await until(() => {
      rig.pass(2_000);
      return rig.lines.some((line) => line.includes('cannot be reached now')) || undefined;
    }, 'the line');
    await rig.send(p1, { save: { hub: rig.work.id, knock } });
    await rig.send(p1, { remove: of });
    const [taken] = open.holder.taken;
    assert.ok(kept !== undefined && taken !== undefined);
    const code = taken.code;
    const secrets = {
      ...{ seat: kept.seat, secret: kept.secret, key: kept.key, room: kept.room, owner: kept.owner ?? '' },
      ...{ invite: Buffer.from(open.holder.invite.secret).toString('base64url'), badProof, email: ANA },
      ...{ code, spaced: `${code.slice(0, 3)} ${code.slice(3)}`, h: taken.knock.h, proof: taken.knock.proof },
      ...{ credential: phone.credential, passkey: phone.key, knock },
      ...Object.fromEntries(p1.sent('deviceHello').map(({ hello }, at) => [`hello ${at}`, hello.proof])),
    };
    const all = rig.lines.join('\n');
    assert.match(all, /My phone was added to work\.example\.com/);
    assert.match(all, /My phone was removed from work\.example\.com/);
    for (const [name, value] of Object.entries(secrets)) assert.ok(value !== '' && !all.includes(value), name);
  });
});

describe('a hub on the internet', () => {
  let server: Server;
  let sockets: WebSocketServer;
  let asked: IncomingMessage[];
  let upgrades: Duplex[];
  let answer: { status: number; body: string; location?: string } | 'nothing';
  let hub: HttpHomeHub;
  const [room, seat] = [randomId(), randomSecret()];

  beforeEach(async () => {
    asked = [];
    upgrades = [];
    answer = { status: 200, body: '{}' };
    sockets = new WebSocketServer({ noServer: true });
    server = createServer((request, response) => {
      asked.push(request);
      if (answer === 'nothing') return;
      if (request.url === '/elsewhere') return void response.end('{}');
      const { status, body, location } = answer;
      response.writeHead(status, location === undefined ? {} : { location }).end(body);
    });
    server.on('upgrade', (request, socket, head) => {
      asked.push(request);
      upgrades.push(socket);
      if (answer === 'nothing') return;
      if (answer.status !== 200) return void socket.end(`HTTP/1.1 ${answer.status} No\r\nconnection: close\r\n\r\n`);
      sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    hub = new HttpHomeHub('work.example.com', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 150);
  });
  afterEach(async () => {
    for (const socket of upgrades) socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const fails = async (work: Promise<unknown>, status: number) => {
    const error = await work.then(
      () => assert.fail('it answered'),
      (reason: unknown) => reason,
    );
    assert.ok(error instanceof MeetingPointError);
    assert.equal(error.status, status);
    assert.ok(!error.message.includes('words of the hub') && !error.message.includes(seat), error.message);
  };

  it('that refuses, sends elsewhere, or does not answer in time is an error with none of its words', async () => {
    for (const status of [404, 409, 429, 500]) {
      answer = { status, body: 'words of the hub' };
      await fails(hub.about(), status);
      await fails(hub.create(room, seat), status);
      await fails(hub.end(room, seat), status);
      await fails(hub.control(room, seat), status);
    }
    answer = { status: 302, body: '', location: '/elsewhere' };
    await fails(hub.about(), 0);
    await fails(hub.end(room, seat), 0);
    assert.ok(!asked.some(({ url }) => url === '/elsewhere'), 'nor is it asked there');
    answer = 'nothing';
    await fails(hub.about(), 0);
    await fails(hub.connection(room, randomId(), seat), 0);
  });

  it('says of itself only what fits a short answer, and hears its seat in a header alone', async () => {
    answer = { status: 200, body: '{"v":1,"devices":"ready"}' };
    assert.deepEqual(await hub.about(), { v: 1, devices: 'ready' });
    for (const body of ['<html>', '', `"${'x'.repeat(2000)}"`]) {
      answer = { status: 200, body };
      assert.equal(await hub.about(), undefined);
    }
    await hub.end(room, seat);
    const last = asked.at(-1);
    assert.deepEqual([last?.url, last?.headers.authorization], [`/v1/homes/${room}/end`, `Seat ${seat}`]);
  });

  it('is read on a socket from the first message on, and closed at a frame no room passes', async () => {
    sockets.on('connection', (ws) => {
      ws.send('first'); // with the answer that opens it
      ws.on('message', () => ws.send(Buffer.alloc(64 * 1024 + 1)));
    });
    const socket = await hub.control(room, seat);
    const heard: string[] = [];
    let closed = false;
    socket.onText = (text) => heard.push(text);
    socket.onBytes = () => heard.push('a frame');
    socket.onClose = () => {
      closed = true;
    };
    socket.resume?.();
    await until(() => heard.length === 1 || undefined, 'the first message');
    socket.send('more');
    await until(() => closed || undefined, 'its end');
    assert.deepEqual(heard, ['first']);
    assert.equal(asked.at(-1)?.url, `/v1/homes/${room}/control`);
  });
});
