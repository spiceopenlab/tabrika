// A hub in memory for tests of the devices (0.21.0): broker/src/home.ts behind the addresses the Worker gives it, each
// socket delivering a moment later as a network does, and the platform's own `pong`; and a device that a test plays
// through it, with the same modules as the hub's page (noise.ts, device-talk.ts, device-knock.ts).
import { Home, type HomeKept, type HomeRole, type HomeSocket, homeTags } from '../broker/src/home.ts';
import { fromBase64url, toBase64url } from '../extension/src/bytes.ts';
import {
  type DeviceFacts,
  deviceCode,
  helloHolds,
  helloProof,
  type Invite,
  knockHolds,
  knockProof,
  newSalt,
  newSecret,
} from '../extension/src/device-knock.ts';
import type { DeviceKnock } from '../extension/src/protocol.ts';
import { type FromDevice, said, type ToDevice, toDevice } from '../src/relay/device-talk.ts';
import type { HomeHub } from '../src/relay/home-hub.ts';
import { type Channel, homePrologue, startChannel } from '../src/relay/noise.ts';
import { type FrameSocket, MeetingPointError } from '../src/relay/remote.ts';
import { testKey, until } from './helpers.ts';

interface MemoryRoom {
  home: Home;
  open: Set<HomeSocket>;
  kept: HomeKept | undefined;
  /** What the room does, one thing after another: the platform hands an object nothing while its storage works. */
  turn: Promise<unknown>;
}

/** Does something in a room, once it did what came before. */
function inTurn<T>(room: MemoryRoom, work: () => Promise<T>): Promise<T> {
  const done = room.turn.then(work);
  room.turn = done.catch(() => {});
  return done;
}

export class MemoryHomeHub implements HomeHub {
  readonly host: string;
  /** Everything the computer sent it but sealed bytes: each call with what it was given, and each text. */
  readonly heard: string[] = [];
  /** The sealed frames it passed, both ways. */
  readonly passed: Buffer[] = [];
  /** What `GET /v1/hub` answers; a status stands for a hub that refuses the call, 0 for one that does not answer. */
  about: () => Promise<unknown> = async () => ({ v: 1, devices: 'ready' });
  /** Whether the platform answers `ping` now. */
  answers = true;
  /** The status each of these calls is refused with, while it is set. */
  readonly refuses = new Map<'create' | 'control' | 'connection' | 'end', number>();
  readonly rooms = new Map<string, MemoryRoom>();
  /** The control sockets open now, as the hub holds them, for a hub that says what it likes. */
  readonly controls: HomeSocket[] = [];
  private readonly now: () => number;

  constructor(host: string, now: () => number = Date.now) {
    this.host = host;
    this.now = now;
  }

  private roomOf(id: string): MemoryRoom {
    const known = this.rooms.get(id);
    if (known !== undefined) return known;
    const open = new Set<HomeSocket>();
    const made: MemoryRoom = {
      open,
      kept: undefined,
      turn: Promise.resolve(),
      home: new Home(
        {
          load: async () => structuredClone(made.kept),
          save: async (next) => {
            made.kept = structuredClone(next);
          },
          drop: async () => {
            made.kept = undefined;
          },
          alarm: async () => {},
          sockets: (tag) => [...open].filter(({ role }) => tag === undefined || homeTags(role).includes(tag)),
        },
        this.now,
      ),
    };
    this.rooms.set(id, made);
    return made;
  }

  private refuse(call: 'create' | 'control' | 'connection' | 'end'): void {
    const status = this.refuses.get(call);
    if (status !== undefined) throw new MeetingPointError(status, `${this.host} said ${status}`);
  }

  async create(room: string, seat: string): Promise<void> {
    this.heard.push(`create ${room} ${seat}`);
    this.refuse('create');
    const made = this.roomOf(room);
    const { status } = await inTurn(made, () => made.home.create({ id: room, seat }));
    if (status !== 201) throw new MeetingPointError(status, `${this.host} said ${status}`);
  }

  async control(room: string, seat: string): Promise<FrameSocket> {
    this.heard.push(`control ${room} ${seat}`);
    this.refuse('control');
    return this.socket(room, true, (open) => this.roomOf(room).home.openControl(seat, open));
  }

  async connection(room: string, connection: string, seat: string): Promise<FrameSocket> {
    this.heard.push(`connection ${room} ${connection} ${seat}`);
    this.refuse('connection');
    return this.socket(room, true, (open) => this.roomOf(room).home.answer(connection, seat, open));
  }

  async end(room: string, seat: string): Promise<void> {
    this.heard.push(`end ${room} ${seat}`);
    this.refuse('end');
    const found = this.roomOf(room);
    const { status } = await inTurn(found, () => found.home.end(seat));
    if (status !== 200) throw new MeetingPointError(status, `${this.host} said ${status}`);
  }

  /** The room is gone, as after its time: the hub closes what was open and answers 404 from then on. */
  async lose(room: string): Promise<void> {
    const found = this.roomOf(room);
    for (const socket of [...found.open]) socket.close(4404, 'this room has ended');
    this.rooms.delete(room);
  }

  /** A device's page opens its socket, signed in with this email. */
  device(room: string, email: string): Promise<FrameSocket> {
    const signed = { room, email, until: this.now() + 3_600_000 };
    return this.socket(room, false, (open) => this.roomOf(room).home.join(signed, open));
  }

  /** One socket: the room's end and the client's, each delivering to the other a moment later. */
  private async socket(
    id: string,
    computer: boolean,
    admit: (open: (role: HomeRole) => HomeSocket) => Promise<unknown>,
  ): Promise<FrameSocket> {
    const room = this.roomOf(id);
    const { home, open } = room;
    let closed = false;
    let answered: number | undefined;
    let server!: HomeSocket;
    const waiting: (() => void)[] = [];
    let reading = false;
    const deliver = (step: () => void): void => {
      setImmediate(() => (reading ? step() : waiting.push(step)));
    };
    const client: FrameSocket = {
      send: (data, done) => {
        if (typeof data === 'string' && computer) this.heard.push(`text ${data}`);
        setImmediate(() => {
          if (closed) return done?.(new Error('closed'));
          if (data === 'ping' && server.role.kind === 'control') {
            answered = this.now();
            if (this.answers) deliver(() => client.onText?.('pong'));
            return;
          }
          if (typeof data !== 'string') this.passed.push(Buffer.from(data));
          const frame = typeof data === 'string' ? data : (new Uint8Array(data).buffer as ArrayBuffer);
          void inTurn(room, () => home.message(server, frame));
          done?.();
        });
      },
      close: () => {
        setImmediate(() => {
          if (closed) return;
          closed = true;
          open.delete(server);
          void inTurn(room, () => home.closed(server.role));
          client.onClose?.(1000, '');
        });
      },
      resume: () => {
        reading = true;
        for (const step of waiting.splice(0)) step();
      },
    };
    const opened = (role: HomeRole): HomeSocket => {
      server = {
        role,
        get answered() {
          return answered;
        },
        send: (data) =>
          deliver(() => {
            if (typeof data === 'string') client.onText?.(data);
            else client.onBytes?.(Buffer.from(data));
          }),
        close: (code, reason) => {
          if (closed) return;
          closed = true;
          open.delete(server);
          deliver(() => client.onClose?.(code, reason));
        },
      };
      open.add(server);
      if (role.kind === 'control') this.controls.push(server);
      return server;
    };
    const answer = await inTurn(room, () => admit(opened));
    if (answer !== server) {
      throw new MeetingPointError((answer as { status: number }).status, `${this.host} refused it`);
    }
    return client;
  }
}

/** What a device says of itself, with a passkey of its own. */
export const facts = (name = 'iPhone'): DeviceFacts => ({
  name,
  credential: toBase64url(crypto.getRandomValues(new Uint8Array(32))),
  alg: -7,
  key: testKey().key,
  shared: false,
});

/** The extension's part of an open invite: the secret it made, the devices it takes, and the code of each. */
export class Holder {
  readonly invite: Invite;
  /** The knocks it took, each with its code. */
  readonly taken: { knock: DeviceKnock; code: string }[] = [];

  constructor(host: string, { room, key }: { room: string; key: string }) {
    this.invite = { host, room, key, secret: newSecret() };
  }

  hello = async ({ hello }: { hello: { h: string; proof: string } }): Promise<{ taken: boolean }> => ({
    taken: await helloHolds(this.invite, hello.h, hello.proof),
  });

  knock = async ({ knock }: { knock: DeviceKnock }): Promise<{ taken: false } | { taken: true; salt: string }> => {
    const { h, proof, email: _, knock: __, ...told } = knock;
    if (!(await knockHolds(this.invite, h, told, proof))) return { taken: false };
    const salt = toBase64url(newSalt());
    this.taken.push({ knock, code: await deviceCode(h, salt) });
    return { taken: true, salt };
  };
}

/** A device's page at the hub: one connection, played a step at a time. */
export class TestDevice {
  readonly facts: DeviceFacts;
  /** What the relay said to it in its channel, in order. */
  readonly heard: ToDevice[] = [];
  /** The messages of the relay's that the page could not read: it closes at one. */
  unread = 0;
  /** The code its socket closed with. */
  closed: number | undefined;
  /** The hash of its channel's handshake, base64url. */
  h = '';
  /** The last message that came, once it was read. */
  private reading: Promise<void> = Promise.resolve();
  private readonly invite: Invite;
  private socket: FrameSocket | undefined;
  private channel: Channel | undefined;
  private joined = false;
  private answer: Buffer | undefined;

  private constructor(invite: Invite, device: DeviceFacts) {
    this.invite = invite;
    this.facts = device;
  }

  /** Its socket, as the hub gave it, before anything is said. */
  static async join(
    hub: MemoryHomeHub,
    invite: Invite,
    email = 'ana@example.com',
    device = facts(),
  ): Promise<TestDevice> {
    const page = new TestDevice(invite, device);
    const socket = await hub.device(invite.room, email);
    page.socket = socket;
    socket.onText = (text) => {
      page.joined ||= text === '{"joined":true}';
    };
    socket.onBytes = (bytes) => {
      const { channel } = page;
      if (channel === undefined) page.answer = bytes;
      else
        page.reading = channel.open(bytes).then((message) => {
          const told = toDevice(message);
          if (told !== undefined) page.heard.push(told);
          else page.unread += 1;
        });
    };
    socket.onClose = (code) => {
      // what came before the close is heard first
      const over = () => {
        page.closed = code;
      };
      page.reading.then(over, over);
    };
    socket.resume?.();
    return page;
  }

  /** Its channel with the computer, once the computer's end is there. */
  async shake(prologue = homePrologue(this.invite.host, this.invite.room)): Promise<this> {
    await until(() => this.open(this.joined || undefined), 'the computer joining');
    const key = fromBase64url(this.invite.key) ?? new Uint8Array(32);
    const { message, finish } = await startChannel(prologue, key);
    this.raw(message);
    this.channel = await finish(await until(() => this.open(this.answer), 'the handshake'));
    this.h = toBase64url(this.channel.h);
    return this;
  }

  raw(bytes: Uint8Array): void {
    this.socket?.send(Buffer.from(bytes));
  }

  /** Says something in its channel, of the right shape or not. */
  async say(message: FromDevice | Record<string, unknown>): Promise<void> {
    if (this.channel === undefined) throw new Error('no channel');
    this.raw(await this.channel.seal(said(message as FromDevice)));
  }

  async hello(proof?: string): Promise<void> {
    await this.say({ t: 'hello', proof: proof ?? (await helloProof(this.invite, this.h)) });
  }

  async knock(changed: Partial<DeviceFacts & { proof: string }> = {}): Promise<void> {
    const proof = await knockProof(this.invite, this.h, this.facts);
    await this.say({ t: 'knock', proof, ...this.facts, ...changed });
  }

  told<T extends ToDevice['t']>(t: T): Promise<Extract<ToDevice, { t: T }>> {
    const said = () => this.heard.find((each): each is Extract<ToDevice, { t: T }> => each.t === t);
    return until(() => this.open(said()), `the ${t}`);
  }

  ends(what = 'its socket closing'): Promise<number> {
    return until(() => this.closed, what);
  }

  /** What came, or nothing yet; a closed page hears nothing more, so waiting for it fails at once. */
  private open<V>(came: V | undefined): V | undefined {
    if (came === undefined && this.closed !== undefined) throw new Error(`closed (${this.closed}) before it came`);
    return came;
  }

  leave(): void {
    this.socket?.close(1000, 'gone');
  }

  /** All of it, from its socket to the code it shows. */
  static async asks(
    hub: MemoryHomeHub,
    invite: Invite,
    email = 'ana@example.com',
    device = facts(),
  ): Promise<{ page: TestDevice; code: string }> {
    const page = await TestDevice.join(hub, invite, email, device);
    await page.shake();
    await page.hello();
    await page.told('ready');
    await page.knock();
    const { salt } = await page.told('code');
    return { page, code: await deviceCode(page.h, salt) };
  }
}
