// This computer's room on one hub (0.21.0), and one connection a device opens through it. The room is made for a first
// device, and its control socket is kept while the relay has a device there or an invite is open: a lost one is opened
// again, as a remote pairing's is (remote.ts). Inside a connection is the channel of noise.ts, so the hub passes sealed
// frames alone; what a device says in it is read by device-talk.ts, one thing at a time and each in its turn: hello,
// then one knock, on a device to be added (invite.ts); here, then its passkey's answer, on one that was (0.22.0,
// device-visits.ts), which then says what it likes, read in order. Anything else, a frame that comes out of turn
// included, closes the connection and says nothing.
//
// Nothing here keeps a timer: `sweep`, called every second (relay.ts), reads how long each thing took, so a computer that
// slept finds what ran out as it wakes. No error holds a secret, nor a word of the hub's.
import { toBase64url } from '../../extension/src/bytes.ts';
import type { Assertion } from '../../extension/src/webauthn.ts';
import { type FromDevice, fromDevice, said, type ToDevice } from './device-talk.ts';
import type { HomeHub } from './home-hub.ts';
import { answerChannel, type Channel, homePrologue, type KeyPair } from './noise.ts';
import { type FrameSocket, MeetingPointError, seatHash } from './remote.ts';

/** How often the control socket says `ping`, which the hub's platform answers by itself; a hub that hears none for 90
 * seconds counts this computer as away. */
export const PING_MS = 25_000;
/** With no `pong` for this long the socket is dead, whatever it looks like: another is opened. */
export const SILENT_MS = 60_000;
/** How long before a lost control socket is opened again: twice as long after each try, up to the second. */
const WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;
/** How many texts a hub may send between two pings: a `pong`, and one for each device that joins the room, which holds
 * 32 at once: each place may be taken anew six times in those 25 seconds. A hub that sends more is cut off. */
export const TEXTS_MAX = 200;

/** From a connection's announcement to the end of its handshake. */
export const HANDSHAKE_MS = 20_000;
/** From the handshake to the device's hello, and from a message to the browser's answer about it. */
export const HELLO_MS = 10_000;
/** How long a device may take to sign in with its passkey (0.22.0). */
export const ENTER_MS = 3 * 60_000;
/** How long a connection may live. */
export const SOCKET_MS = 10 * 60_000;
/** The most messages of a device that entered that wait to be read. */
export const WAITING_MAX = 8;

/** How long ago `then` was. A clock that went back says for ever: what waits on it is over, never longer. */
export const ago = (now: number, then: number): number => (now >= then ? now - then : Number.POSITIVE_INFINITY);

const CONNECTION = /^[A-Za-z0-9_-]{22}$/;

/** What the relay does as its room lives (relay-devices.ts). */
export interface RoomHooks {
  /** A device joined: its connection, and the email the hub says signed in, whatever that is. */
  opened(connection: string, email: unknown): void;
  /** The hub has no such room: it is asked for it no more. */
  lost(): void;
  /** The control socket opened again after it was said to be down, or cannot be opened. Said once each. */
  reached(up: boolean): void;
}

export class HomeRoom {
  readonly id: string;
  private readonly hub: HomeHub;
  private readonly seat: string;
  private readonly hooks: RoomHooks;
  private readonly now: () => number;
  /** The hash of its devices' email, once it holds one. */
  private owner: string | undefined;
  private control: FrameSocket | undefined;
  private opening: Promise<void> | undefined;
  private ending: Promise<void> | undefined;
  private over = false;
  private down = false;
  private waitMs = WAIT_MS;
  /** When the control socket was lost, when it last said `ping`, and when it last heard `pong` (or opened). */
  private lostAt = 0;
  private pingedAt = 0;
  private heardAt = 0;
  private texts = 0;

  constructor(
    hub: HomeHub,
    home: { room: string; seat: string; owner?: string },
    hooks: RoomHooks,
    now: () => number = Date.now,
  ) {
    this.id = home.room;
    this.seat = home.seat;
    this.owner = home.owner;
    this.hub = hub;
    this.hooks = hooks;
    this.now = now;
  }

  /** Makes the room on the hub, once: a room that is gone is never made again. */
  make(): Promise<void> {
    return this.hub.create(this.id, seatHash(this.seat));
  }

  /** Whether its control socket is open: tried now when it is not, whatever it was waiting for. */
  async up(): Promise<boolean> {
    if (this.control === undefined && !this.over) {
      this.opening ??= this.connect().finally(() => {
        this.opening = undefined;
      });
      await this.opening;
    }
    return this.control !== undefined;
  }

  /** The room holds a device whose email has this hash, which the hub hears now and at every control socket: it keeps
   * the first one it hears, and lets no other email in. */
  own(owner: string): void {
    this.owner = owner;
    this.control?.send(JSON.stringify({ own: owner }));
  }

  /** Closes a device's connection the relay does not take. */
  drop(connection: string): void {
    this.control?.send(JSON.stringify({ drop: connection }));
  }

  join(connection: string): Promise<FrameSocket> {
    return this.hub.connection(this.id, connection, this.seat);
  }

  /** Says `ping` when it is time, opens a lost or silent control socket again. */
  sweep(): void {
    if (this.over || this.opening !== undefined) return;
    const now = this.now();
    if (this.control === undefined) {
      if (ago(now, this.lostAt) >= this.waitMs) this.again();
      return;
    }
    if (ago(now, this.heardAt) >= SILENT_MS) {
      this.cut();
      this.again();
      return;
    }
    if (ago(now, this.pingedAt) < PING_MS) return;
    this.pingedAt = now;
    this.texts = 0;
    this.control.send('ping');
  }

  /** Closes its sockets here and leaves the room on the hub, for the relay's next start. */
  stop(): void {
    this.over = true;
    this.cut();
  }

  /** Ends the room, on the hub too, once; a hub that does not answer ends it by itself later. */
  end(): Promise<void> {
    this.stop();
    this.ending ??= this.hub.end(this.id, this.seat).catch(() => {});
    return this.ending;
  }

  private again(): void {
    this.waitMs = Math.min(this.waitMs * 2, LONGEST_WAIT_MS);
    void this.up();
  }

  private cut(): void {
    const { control } = this;
    this.control = undefined;
    this.lostAt = this.now();
    control?.close(1000, 'done');
  }

  private async connect(): Promise<void> {
    let control: FrameSocket;
    try {
      control = await this.hub.control(this.id, this.seat);
    } catch (error) {
      this.lostAt = this.now();
      if (this.over) return;
      if (error instanceof MeetingPointError && error.status === 404) this.lose();
      else this.reached(false);
      return;
    }
    if (this.over) {
      control.close(1000, 'done');
      return;
    }
    const now = this.now();
    this.control = control;
    this.heardAt = now;
    this.pingedAt = now;
    this.texts = 0;
    control.onText = (text) => {
      if (this.control === control) this.hear(text);
    };
    control.onClose = (code) => {
      if (this.control !== control) return;
      this.control = undefined;
      this.lostAt = this.now();
      if (code === 4404) this.lose();
    };
    control.resume?.();
    this.reached(true);
    if (this.owner !== undefined) this.own(this.owner);
  }

  private reached(up: boolean): void {
    if (up !== this.down) return;
    this.down = !up;
    this.hooks.reached(up);
  }

  private lose(): void {
    this.over = true;
    this.hooks.lost();
  }

  private hear(text: string): void {
    this.texts += 1;
    if (this.texts > TEXTS_MAX) {
      this.cut();
      return;
    }
    if (text === 'pong') {
      this.heardAt = this.now();
      this.waitMs = WAIT_MS; // it holds: the next loss waits from the start again
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    const { open, email } = (typeof message === 'object' && message !== null ? message : {}) as Record<string, unknown>;
    if (typeof open === 'string' && CONNECTION.test(open)) this.hooks.opened(open, email);
  }
}

// ---- one connection of a device ------------------------------------------------------------------------------------

/** What a device said in its knock. */
export type Knock = Extract<FromDevice, { t: 'knock' }>;

/** What the relay answers a device with (relay-devices.ts); undefined closes its connection. `h`: the hash of its
 * channel's handshake, base64url. */
export interface DeviceHooks {
  /** Until when the invite stands, when this device holds it. */
  hello(h: string, proof: string): Promise<string | undefined>;
  /** The salt of the code both screens show, when its ask was taken. */
  knock(h: string, knock: Knock): Promise<string | undefined>;
  /** It says it was added already (0.22.0): what takes it from now on, in these hooks' place. */
  here(): VisitHooks | undefined;
  /** What it said in its channel was not taken: a hello or a knock refused, or none of them where one is due. */
  refused(): void;
  /** It closed, by either end. */
  closed(): void;
}

/** What a device that was added says once it is in (0.22.0). */
export type Request = Exclude<FromDevice, { t: 'hello' | 'knock' | 'here' | 'enter' }>;

/** What the relay does with a device that was added (0.22.0, device-visits.ts). */
export interface VisitHooks {
  /** Whether its passkey's answer holds for this channel: one that does not hears `no`. */
  enter(h: string, credential: string, assertion: Assertion): Promise<boolean>;
  /** It is in. */
  entered(): void;
  /** One thing it said, once what it said before was done. */
  asked(request: Request): Promise<void>;
  /** It closed, by either end. */
  closed(): void;
}

/** A device's connection, by what it waits for: the hub's socket, then in turn the device's first message, its hello and
 * its knock; `knocked`: nothing more. `signing`: its passkey's answer; `in`: whatever it asks. */
type Step = 'joining' | 'shaking' | 'hello' | 'ready' | 'knocked' | 'signing' | 'in' | 'over';

export class DeviceConnection {
  readonly id: string;
  /** The email the hub says signed in on it. */
  readonly email: string;
  private readonly hooks: DeviceHooks;
  private readonly now: () => number;
  readonly openedAt: number;
  /** What takes it once it said it was added. */
  private visit: VisitHooks | undefined;
  private step: Step = 'joining';
  /** When its step began, or the message it is at came. */
  private since: number;
  /** A frame of it is being read: another meanwhile is out of turn. */
  private busy = false;
  /** Nothing it sends is read any more: it hears a last thing, then closes. */
  private ending = false;
  /** What a device that is in sent while another message of it was being read, in order. */
  private readonly waiting: Buffer[] = [];
  private socket: FrameSocket | undefined;
  private channel: Channel | undefined;
  private finished: () => void = () => {};
  /** Settles once both ends are closed, all that was sent on it first. */
  readonly ended: Promise<void>;

  constructor(id: string, email: string, hooks: DeviceHooks, now: () => number = Date.now) {
    this.id = id;
    this.email = email;
    this.hooks = hooks;
    this.now = now;
    this.openedAt = now();
    this.since = this.openedAt;
    this.ended = new Promise((resolve) => {
      this.finished = resolve;
    });
  }

  /** Whether it said a hello that was taken. */
  get greeted(): boolean {
    return this.step === 'ready' || this.step === 'knocked';
  }

  get open(): boolean {
    return this.step !== 'over';
  }

  /** Opens this computer's end of it, and answers the device from then on. */
  async join(hub: string, room: HomeRoom, keys: KeyPair): Promise<void> {
    let socket: FrameSocket;
    try {
      socket = await room.join(this.id);
    } catch {
      this.shut();
      return;
    }
    if (!this.open) {
      socket.close(1000, 'done');
      return;
    }
    this.socket = socket;
    this.step = 'shaking';
    const prologue = homePrologue(hub, room.id);
    const read = (frame: Buffer): void => {
      this.busy = true;
      this.since = this.now();
      this.read(frame, prologue, keys).then(
        () => {
          this.busy = false;
          const next = this.waiting.shift();
          if (next !== undefined && this.reading) read(next);
        },
        () => this.refuse(),
      );
    };
    socket.onBytes = (frame) => {
      if (!this.reading) return;
      if (!this.busy) read(frame);
      else if (this.step === 'in' && this.waiting.length < WAITING_MAX) this.waiting.push(frame);
      else this.refuse();
    };
    socket.onClose = () => this.shut();
    socket.resume?.();
  }

  /** Closes it once its step, or all of it, took too long. A device that waits for its person, at the passkey or at the
   * code, waits as long as the invite stands (relay-devices.ts); one that was added has its own time to sign in, and one
   * that is in stays: what it asks has its own limits. */
  sweep(): void {
    const now = this.now();
    const shaking = this.step === 'joining' || this.step === 'shaking';
    const late = shaking
      ? ago(now, this.openedAt) >= HANDSHAKE_MS
      : (this.step === 'hello' || (this.busy && this.step !== 'in')) && ago(now, this.since) >= HELLO_MS;
    const unsigned = this.step === 'signing' && ago(now, this.openedAt) >= ENTER_MS;
    if (late || unsigned || ago(now, this.openedAt) >= SOCKET_MS) this.close();
  }

  /** Says a last thing to a device that said hello or here, then closes; nothing it sends is read from now on. */
  async finish(message: ToDevice): Promise<void> {
    const heard = this.greeted || this.visit !== undefined;
    this.ending = true;
    if (heard) await this.tell(message).catch(() => {});
    this.close();
  }

  /** Whether what it sends is still read: not once it closed, or is closing. */
  get reading(): boolean {
    return this.open && !this.ending;
  }

  close(): void {
    if (!this.open) return;
    const { socket } = this;
    this.step = 'over';
    (this.visit ?? this.hooks).closed();
    // the other end closes once it read what was sent before
    if (socket === undefined) this.finished();
    else socket.close(1000, 'done');
  }

  private refuse(): void {
    if (this.open && this.channel !== undefined && this.visit === undefined) this.hooks.refused();
    this.close();
  }

  /** Its socket closed. */
  private shut(): void {
    if (this.open) {
      this.step = 'over';
      (this.visit ?? this.hooks).closed();
    }
    this.finished();
  }

  /** Says something in its channel, sealed in the order it was said. */
  async tell(message: ToDevice): Promise<void> {
    const sealed = await this.channel?.seal(said(message));
    if (sealed !== undefined && this.open) this.socket?.send(Buffer.from(sealed));
  }

  /** Takes one frame of the device's, the only one it may send now; anything else throws, which closes it. */
  private async read(frame: Buffer, prologue: Uint8Array, keys: KeyPair): Promise<void> {
    if (this.step === 'shaking') {
      const { message, channel } = await answerChannel(prologue, keys, frame);
      if (!this.open) return;
      this.channel = channel;
      this.step = 'hello';
      this.since = this.now();
      this.socket?.send(Buffer.from(message));
      return;
    }
    if (this.channel === undefined) throw new Error('no channel');
    const h = toBase64url(this.channel.h);
    const message = fromDevice(await this.channel.open(frame));
    if (this.step === 'hello' && message?.t === 'hello') {
      const until = await this.hooks.hello(h, message.proof);
      if (until === undefined || !this.open) throw new Error('not taken');
      this.step = 'ready';
      await this.tell({ t: 'ready', until });
      return;
    }
    if (this.step === 'hello' && message?.t === 'here') {
      this.visit = this.hooks.here();
      if (this.visit === undefined) throw new Error('not taken');
      this.step = 'signing';
      await this.tell({ t: 'sign' });
      return;
    }
    if (this.visit !== undefined) {
      await this.visited(this.visit, h, message);
      return;
    }
    if (this.step !== 'ready' || message?.t !== 'knock') throw new Error('not what it may say now');
    this.step = 'knocked';
    const salt = await this.hooks.knock(h, message);
    if (salt === undefined || !this.open) throw new Error('not taken');
    await this.tell({ t: 'code', salt });
  }

  /** Takes what a device that was added says: its passkey's answer first, once. */
  private async visited(visit: VisitHooks, h: string, message: FromDevice | undefined): Promise<void> {
    if (this.step === 'signing' && message?.t === 'enter') {
      const entered = await visit.enter(h, message.credential, message.assertion);
      if (!this.reading) return;
      if (!entered) {
        await this.finish({ t: 'no' });
        return;
      }
      this.step = 'in';
      visit.entered();
      return;
    }
    if (this.step !== 'in' || message === undefined || !isRequest(message)) throw new Error('not what it may say now');
    await visit.asked(message);
  }
}

const isRequest = (message: FromDevice): message is Request =>
  message.t !== 'hello' && message.t !== 'knock' && message.t !== 'here' && message.t !== 'enter';
