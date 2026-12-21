// The hub's home room (broker/src/home.ts) on a platform in memory: its storage, its one alarm, its sockets and its
// clock are the test's, so every limit and every end is met with no waiting.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  CLOSE,
  DEVICE_MS,
  Home,
  type HomeKept,
  type HomeRole,
  type HomeSocket,
  type HomeStore,
  homeTags,
  MAX_DEVICES,
  MAX_FRAME,
  ownerHash,
  SILENT_MS,
  UNOWNED_MS,
  UNSEEN_MS,
} from '../broker/src/home.ts';
import type { Answer } from '../broker/src/room.ts';
import { DEVICES_MAX } from '../src/relay/devices.ts';

const SEAT = 's'.repeat(43);
const ROOM = 'R'.repeat(22);
const ANA = 'ana@example.com';
const BEN = 'ben@example.com';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const sha256 = (text: string) => createHash('sha256').update(text).digest('base64url');

class FakeSocket implements HomeSocket {
  readonly role: HomeRole;
  readonly sent: (string | ArrayBuffer)[] = [];
  answered: number | undefined;
  closedWith: number | undefined;
  private readonly open: Set<FakeSocket>;
  constructor(role: HomeRole, open: Set<FakeSocket>) {
    this.role = role;
    this.open = open;
  }
  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }
  close(code: number): void {
    this.closedWith ??= code;
    this.open.delete(this);
  }
  get texts(): unknown[] {
    return this.sent.filter((data): data is string => typeof data === 'string').map((text) => JSON.parse(text));
  }
  /** The bytes it was sent, as text. */
  get bytes(): string[] {
    return this.sent
      .filter((data): data is ArrayBuffer => typeof data !== 'string')
      .map((data) => new TextDecoder().decode(data));
  }
}

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;

async function setup() {
  const clock = { now: Date.parse('2026-12-21T08:00:00Z') };
  const sockets = new Set<FakeSocket>();
  const kept: { home: HomeKept | undefined; alarm: number | undefined } = { home: undefined, alarm: undefined };
  const store: HomeStore = {
    load: async () => structuredClone(kept.home),
    save: async (home) => {
      kept.home = structuredClone(home);
    },
    drop: async () => {
      kept.home = undefined;
      kept.alarm = undefined;
    },
    alarm: async (at) => {
      kept.alarm = at;
    },
    sockets: (tag) => [...sockets].filter(({ role }) => tag === undefined || homeTags(role).includes(tag)),
  };
  const state = { home: new Home(store, () => clock.now) };
  const open = (role: HomeRole) => {
    const socket = new FakeSocket(role, sockets);
    sockets.add(socket);
    return socket;
  };
  const opened = (answer: Answer | HomeSocket): FakeSocket => {
    assert.ok(answer instanceof FakeSocket, JSON.stringify(answer));
    return answer;
  };
  const statusOf = (answer: Answer | HomeSocket) => ('status' in answer ? answer.status : 101);
  const created = await state.home.create({ id: ROOM, seat: sha256(SEAT) });
  assert.equal(created.status, 201);
  const control = async () => opened(await state.home.openControl(SEAT, open));
  /** A device of this email asks to join, signed in for an hour. */
  const join = async (email = ANA, until = clock.now + 60 * MINUTE) =>
    opened(await state.home.join({ room: ROOM, email, until }, open));
  /** The connection a control socket heard of last. */
  const heard = (socket: FakeSocket) => (socket.texts.at(-1) as { open: string }).open;
  const answer = async (id: string) => opened(await state.home.answer(id, SEAT, open));
  /** A device and the relay's end of its connection. */
  const joined = async (socket: FakeSocket, email = ANA) => {
    const device = await join(email);
    return { device, relay: await answer(heard(socket)) };
  };
  /** The computer adds a device of this email. */
  const own = async (socket: FakeSocket, email = ANA) =>
    state.home.message(socket, JSON.stringify({ own: await ownerHash(ROOM, email) }));
  /** A socket's other side goes: the platform lists it no more, then says it closed. */
  const leave = async (socket: FakeSocket, role: HomeRole | null = socket.role) => {
    sockets.delete(socket);
    await state.home.closed(role);
  };
  /** The platform took the room out of memory: it starts again from what it stored. */
  const wake = () => {
    state.home = new Home(store, () => clock.now);
  };
  return { state, clock, sockets, kept, open, statusOf, control, join, heard, answer, joined, own, leave, wake };
}

describe('the home room', () => {
  it('is made once for an id, with a seat, and keeps hashes alone', async () => {
    const { state, kept, clock, control, own } = await setup();
    assert.equal((await state.home.create({ id: ROOM, seat: sha256('t'.repeat(43)) })).status, 409);
    const fresh = await setup();
    await fresh.state.home.end(SEAT);
    for (const seat of [undefined, '', SEAT.slice(1), `${SEAT}=`, 7]) {
      assert.equal((await fresh.state.home.create({ seat })).status, 400, String(seat));
    }
    await own(await control());
    assert.deepEqual(kept.home, {
      v: 1,
      created: clock.now,
      seat: sha256(SEAT),
      owner: sha256(`${ROOM}\n${ANA}`),
      seen: clock.now,
    });
  });

  it('opens nothing for a call without its seat, or when there is no room', async () => {
    const { state, sockets, open, statusOf, control, join, heard } = await setup();
    const wrong = 'w'.repeat(43);
    for (const secret of [undefined, '', wrong, sha256(SEAT)]) {
      assert.equal(statusOf(await state.home.openControl(secret, open)), 403);
      assert.equal(statusOf(await state.home.end(secret)), 403);
    }
    assert.equal(sockets.size, 0);
    const socket = await control();
    const device = await join();
    assert.equal(statusOf(await state.home.answer(heard(socket), wrong, open)), 403);
    assert.equal(statusOf(await state.home.answer('short', SEAT, open)), 400);
    assert.equal(statusOf(await state.home.answer('Z'.repeat(22), SEAT, open)), 409, 'no device waits there');
    assert.deepEqual(device.texts, [], 'and the device hears of none of it');
    await state.home.end(SEAT);
    assert.equal(statusOf(await state.home.openControl(SEAT, open)), 404);
    assert.equal(statusOf(await state.home.answer(heard(socket), SEAT, open)), 404);
    assert.equal(statusOf(await state.home.end(SEAT)), 404);
  });

  it('tells the computer who joins, and passes binary frames both ways between the two ends alone', async () => {
    const { state, sockets, open, statusOf, control, join, heard, answer, joined } = await setup();
    const socket = await control();
    const device = await join();
    const id = heard(socket);
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    assert.deepEqual(socket.texts, [{ open: id, email: ANA }]);
    assert.deepEqual(device.texts, [], 'not joined yet');
    const relay = await answer(id);
    assert.deepEqual(device.texts, [{ joined: true }]);
    assert.equal(statusOf(await state.home.answer(id, SEAT, open)), 409, 'one end each');
    const other = await joined(socket, BEN);
    assert.notEqual(heard(socket), id);
    await state.home.message(device, bytes('message one'));
    await state.home.message(relay, bytes('message two'));
    assert.deepEqual(relay.bytes, ['message one']);
    assert.deepEqual(device.bytes, ['message two']);
    assert.deepEqual([other.relay.sent, other.device.bytes], [[], []], 'never to another connection');
    assert.equal(sockets.size, 5);
    assert.ok(!JSON.stringify([...sockets].map(({ role }) => role)).includes('@'), 'no socket carries an email');
  });

  it('drops text from a device, and closes a device that speaks before the computer is there', async () => {
    const { state, control, join, joined } = await setup();
    const socket = await control();
    const { device, relay } = await joined(socket);
    await state.home.message(device, JSON.stringify({ end: true }));
    await state.home.message(device, JSON.stringify({ own: 'o'.repeat(43) }));
    await state.home.message(relay, 'text');
    assert.deepEqual([relay.sent.length, device.sent.length, device.closedWith], [0, 1, undefined]);
    const early = await join();
    await state.home.message(early, bytes('too early'));
    assert.equal(early.closedWith, CLOSE.alone);
  });

  it('closes both ends at a frame over 64 KiB, whichever end sent it', async () => {
    const { state, control, joined } = await setup();
    const socket = await control();
    const first = await joined(socket);
    await state.home.message(first.device, new ArrayBuffer(MAX_FRAME));
    assert.deepEqual([first.relay.sent.length, first.device.closedWith], [1, undefined]);
    await state.home.message(first.device, new ArrayBuffer(MAX_FRAME + 1));
    assert.deepEqual([first.device.closedWith, first.relay.closedWith, first.relay.sent.length], [1009, 1009, 1]);
    const second = await joined(socket);
    await state.home.message(second.relay, new ArrayBuffer(MAX_FRAME + 1));
    assert.deepEqual([second.device.closedWith, second.relay.closedWith], [1009, 1009]);
    assert.equal(socket.closedWith, undefined);
  });

  it('opens the socket of a device that may not stay, then closes it with why', async () => {
    const { state, control, join, own, leave } = await setup();
    assert.equal((await join()).closedWith, 4503, 'the computer never connected');
    const socket = await control();
    await own(socket);
    assert.equal((await join(BEN)).closedWith, 4403);
    assert.equal((await join('ana@example.org')).closedWith, 4403);
    assert.deepEqual(socket.texts, [], 'the computer hears of none of them');
    assert.equal((await join()).closedWith, undefined);
    await leave(socket);
    assert.equal((await join()).closedWith, 4503);
    assert.equal((await join(BEN)).closedWith, 4403, 'who it is comes before whether the computer is there');
    await state.home.end(SEAT);
    assert.equal((await join()).closedWith, 4404);
  });

  it('takes 32 device sockets at once, more than its computer keeps', async () => {
    const { sockets, control, join, leave } = await setup();
    const socket = await control();
    const devices = [];
    for (let at = 0; at < MAX_DEVICES; at += 1) devices.push(await join());
    assert.equal(MAX_DEVICES, 32);
    assert.ok(MAX_DEVICES > 2 * DEVICES_MAX + 3 + 6, 'two for each device, three to enter, six of an invite');
    assert.ok(devices.every(({ closedWith }) => closedWith === undefined));
    assert.equal((await join()).closedWith, 4429);
    assert.equal(socket.sent.length, 32);
    const [first] = devices;
    assert.ok(first);
    await leave(first);
    assert.equal((await join()).closedWith, undefined);
    assert.equal(sockets.size, 33);
  });

  it('writes its owner once, on the control socket alone', async () => {
    const { state, kept, control, joined, own, wake } = await setup();
    const socket = await control();
    const { device, relay } = await joined(socket);
    const hash = await ownerHash(ROOM, ANA);
    assert.equal(hash, sha256(`${ROOM}\n${ANA}`));
    for (const end of [device, relay]) await state.home.message(end, JSON.stringify({ own: hash }));
    for (const said of ['not json', 'null', '{"own":7}', '{"own":"short"}', JSON.stringify({ own: ANA })]) {
      await state.home.message(socket, said);
    }
    await state.home.message(socket, `{"own":"${hash}"${' '.repeat(300)}}`);
    await state.home.message(socket, bytes(JSON.stringify({ own: hash })));
    assert.equal(kept.home?.owner, undefined);
    await own(socket);
    assert.equal(kept.home?.owner, hash);
    await own(socket, BEN);
    assert.equal(kept.home?.owner, hash);
    wake();
    await own(await control(), BEN);
    assert.equal(kept.home?.owner, hash, 'nor after the platform put it to sleep');
  });

  it('lets a device that joined with another email hear its end, and say nothing more', async () => {
    const { state, control, joined, own } = await setup();
    const socket = await control();
    const { device, relay } = await joined(socket, BEN);
    await own(socket);
    await state.home.message(relay, bytes('another device was added'));
    assert.deepEqual(device.bytes, ['another device was added']);
    await state.home.message(device, bytes('hello'));
    assert.deepEqual([device.closedWith, relay.closedWith, relay.bytes], [4403, 4403, []]);
  });

  it('counts a computer with no ping for 90 seconds as away, and closes its control socket', async () => {
    const { clock, control, join, joined, own } = await setup();
    const socket = await control();
    await own(socket);
    clock.now += SILENT_MS;
    const { device } = await joined(socket);
    assert.equal(device.closedWith, undefined, 'its opening counts as a first ping');
    clock.now += 1;
    assert.equal((await join()).closedWith, 4503);
    assert.equal(socket.closedWith, CLOSE.time);
    assert.equal(device.closedWith, 4503, 'with no computer, no device stays');
    const next = await control();
    clock.now += SILENT_MS;
    next.answered = clock.now;
    clock.now += SILENT_MS;
    assert.equal((await join()).closedWith, undefined, 'a ping 90 seconds ago');
    assert.equal(next.closedWith, undefined);
    clock.now += 1;
    assert.equal((await join()).closedWith, 4503);
  });

  it('closes its devices when the computer leaves', async () => {
    const { sockets, control, join, joined, leave } = await setup();
    const socket = await control();
    const { device, relay } = await joined(socket);
    const waiting = await join();
    await leave(socket, null);
    assert.deepEqual([device.closedWith, relay.closedWith, waiting.closedWith], [4503, 4503, 4503]);
    assert.equal(sockets.size, 0);
  });

  it('closes the other end when one goes, and leaves the rest', async () => {
    const { control, joined, leave } = await setup();
    const socket = await control();
    const [first, second] = [await joined(socket), await joined(socket)];
    await leave(first.device);
    assert.equal(first.relay.closedWith, 1000);
    await leave(second.relay);
    assert.equal(second.device.closedWith, 1000);
    assert.equal(socket.closedWith, undefined);
  });

  it('gives a computer that connects again its place, with the connections it had joined', async () => {
    const { state, control, join, joined, leave } = await setup();
    const old = await control();
    const { device, relay } = await joined(old);
    const waiting = await join();
    const socket = await control();
    assert.equal(old.closedWith, 4000);
    assert.equal(waiting.closedWith, 4503, 'the room keeps no email to say it again with');
    await leave(old);
    await state.home.message(device, bytes('still here'));
    assert.deepEqual([relay.bytes, device.closedWith, socket.closedWith], [['still here'], undefined, undefined]);
  });

  it('closes one connection at the computer’s word', async () => {
    const { state, control, joined } = await setup();
    const socket = await control();
    const first = await joined(socket);
    const id = (socket.texts.at(-1) as { open: string }).open;
    const second = await joined(socket);
    await state.home.message(second.device, JSON.stringify({ drop: id }));
    assert.equal(first.device.closedWith, undefined, 'a device closes no other');
    await state.home.message(socket, JSON.stringify({ drop: id }));
    assert.deepEqual([first.device.closedWith, first.relay.closedWith], [4001, 4001]);
    assert.equal(second.device.closedWith, undefined);
  });

  it('closes a device’s socket at 10 minutes, or at the end of its sign-in', async () => {
    const { state, clock, kept, control, join, heard, answer, own, wake } = await setup();
    const socket = await control();
    await own(socket);
    const start = clock.now;
    const long = await join();
    const longRelay = await answer(heard(socket));
    const short = await join(ANA, start + MINUTE);
    assert.equal(kept.alarm, start + MINUTE);
    clock.now = start + MINUTE;
    wake();
    await state.home.alarm();
    assert.deepEqual([short.closedWith, long.closedWith], [4408, undefined]);
    assert.equal(kept.alarm, start + DEVICE_MS);
    clock.now = start + DEVICE_MS;
    await state.home.message(long, bytes('the alarm is late'));
    assert.deepEqual([long.closedWith, longRelay.closedWith, longRelay.bytes], [4408, 4408, []]);
    socket.answered = clock.now; // the computer still pings
    const last = await join();
    clock.now += DEVICE_MS;
    await state.home.alarm();
    assert.equal(last.closedWith, 4408);
    assert.equal(socket.closedWith, undefined);
    assert.equal(kept.alarm, start + UNSEEN_MS, 'then only its own end is left');
  });

  it('passes nothing to a device past its time, though its computer speaks first and the alarm is late', async () => {
    const { state, clock, control, join, heard, answer, own, wake } = await setup();
    const socket = await control();
    await own(socket);
    const start = clock.now;
    const [long, longRelay] = [await join(), await answer(heard(socket))];
    const [short, shortRelay] = [await join(ANA, start + MINUTE), await answer(heard(socket))];
    clock.now = start + MINUTE - 1;
    for (const relay of [longRelay, shortRelay]) await state.home.message(relay, bytes('what waits'));
    clock.now = start + MINUTE;
    wake();
    for (const relay of [longRelay, shortRelay]) await state.home.message(relay, bytes('what is new'));
    assert.deepEqual([short.bytes, short.closedWith, shortRelay.closedWith], [['what waits'], 4408, 4408]);
    assert.deepEqual([long.bytes, long.closedWith], [['what waits', 'what is new'], undefined]);
    clock.now = start + DEVICE_MS;
    await state.home.message(longRelay, bytes('too late'));
    assert.deepEqual([long.bytes.length, long.closedWith, longRelay.closedWith], [2, 4408, 4408]);
  });

  it('ends after 10 minutes when no device was added, whatever is connected', async () => {
    const { state, clock, kept, control, joined, join } = await setup();
    const start = clock.now;
    assert.equal(kept.alarm, start + UNOWNED_MS);
    clock.now += 9 * MINUTE;
    const socket = await control();
    const { device, relay } = await joined(socket);
    assert.equal(kept.alarm, start + UNOWNED_MS, 'a computer that connects moves nothing');
    clock.now = start + UNOWNED_MS;
    await state.home.alarm();
    assert.deepEqual([kept.home, kept.alarm], [undefined, undefined]);
    assert.deepEqual([socket.closedWith, device.closedWith, relay.closedWith], [4404, 4404, 4404]);
    assert.equal((await join()).closedWith, 4404);
  });

  it('ends 90 days after its computer was last there, and not while it comes back', async () => {
    const { state, clock, kept, control, own, leave, wake } = await setup();
    const first = await control();
    await own(first);
    clock.now += DAY;
    await leave(first);
    const left = clock.now;
    assert.equal(kept.alarm, left + UNSEEN_MS);
    clock.now += 60 * DAY;
    wake();
    const second = await control();
    assert.equal(kept.alarm, clock.now + UNSEEN_MS, 'the end that was coming is taken away');
    clock.now = left + UNSEEN_MS;
    await state.home.alarm();
    assert.notEqual(kept.home, undefined, 'an alarm that comes all the same ends nothing');
    assert.equal(second.closedWith, undefined);
    clock.now += 80 * DAY;
    await state.home.alarm();
    assert.notEqual(kept.home, undefined, 'nor does it while the computer is connected, however long');
    assert.equal(kept.alarm, clock.now + UNSEEN_MS);
    await leave(second);
    clock.now += UNSEEN_MS - 1;
    await state.home.alarm();
    assert.notEqual(kept.home, undefined);
    clock.now += 1;
    await state.home.alarm();
    assert.deepEqual([kept.home, kept.alarm], [undefined, undefined]);
  });

  it('ends even when the platform never said that the control socket closed', async () => {
    const { state, clock, sockets, kept, control, own, wake } = await setup();
    await own(await control());
    sockets.clear();
    wake();
    clock.now = kept.alarm ?? 0;
    await state.home.alarm();
    assert.equal(kept.home, undefined);
  });

  it('ends at the computer’s word, on its control socket or by a call', async () => {
    const { state, kept, control, joined, join } = await setup();
    const socket = await control();
    const { device, relay } = await joined(socket);
    await state.home.message(socket, JSON.stringify({ end: true }));
    assert.deepEqual([kept.home, kept.alarm], [undefined, undefined]);
    assert.deepEqual([socket.closedWith, device.closedWith, relay.closedWith], [4404, 4404, 4404]);
    await state.home.closed(socket.role);
    await state.home.alarm();
    assert.deepEqual([kept.home, kept.alarm], [undefined, undefined], 'what comes after its end changes nothing');
    assert.equal((await join()).closedWith, 4404);

    const other = await setup();
    const second = await other.control();
    assert.deepEqual(await other.state.home.end(SEAT), { status: 200, body: { ended: true } });
    assert.equal(second.closedWith, 4404);
    assert.equal(other.kept.home, undefined);
  });
});
