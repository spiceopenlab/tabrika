// The hub's home room: one for each computer that adds devices to this hub (0.21.0). It passes sealed bytes between a
// device's page and that computer's relay, and nothing else: it cannot read them, and it never decides that a device is
// the person's. The relay proves itself with a seat's secret, of which the room keeps the SHA-256; a device comes
// through worker.ts alone, which read its email in a token of Cloudflare Access. No Workers import here, so
// `node --test` runs it: the platform (storage, alarm, sockets, clock) is passed in, and every socket and its role
// survive hibernation there, so a quiet room costs nothing.
//
// Frames: binary both ways between the two ends of one connection. The room sends a device's end one text frame,
// `{"joined":true}`, once the relay's end is there. On the relay's control socket the room sends
// `{"open":"<connection>","email":"<email>"}` for each device that joins, and takes `{"own":"<owner hash>"}`,
// `{"drop":"<connection>"}` and `{"end":true}`. The platform itself answers the relay's text `ping` with `pong`.
//
// A device's page can read why it may not stay only on a socket: so its socket is opened, then closed with a code.
import { type Answer, seatHash } from './room.ts';

/** A room whose computer added no device ends this long after it was made, whatever is connected. */
export const UNOWNED_MS = 10 * 60_000;
/** A room with a device ends this long after its computer was last there. */
export const UNSEEN_MS = 90 * 24 * 60 * 60_000;
/** A control socket silent for this long is a computer that sleeps: its socket stays open for hours. */
export const SILENT_MS = 90_000;
/** The longest a device's socket lives; its sign-in may end sooner. */
export const DEVICE_MS = 10 * 60_000;
/** Device sockets open at once in one room. The computer closes what is one too many for it, and can only do that for a
 * socket this room let in: so this holds all it may keep, 2 for each of 10 devices, 3 that did not enter yet and the 6
 * of an open invite (0.22.0), with a few to spare. */
export const MAX_DEVICES = 32;
/** The longest frame passed on, in bytes. */
export const MAX_FRAME = 64 * 1024;
/** The longest text taken from a control socket, in characters: a connection's id or a hash, and its name. */
const MAX_TEXT = 256;

/** The codes a socket closes with. A device's page reads the first five; the relay, `noRoom` on its control socket. */
export const CLOSE = {
  /** No such room, or it has just ended. */
  noRoom: 4404,
  /** The devices of this room came with another email. */
  otherEmail: 4403,
  /** The computer is not there, or no longer. */
  away: 4503,
  tooMany: 4429,
  /** A device's socket at its time, or a control socket silent too long. */
  time: 4408,
  /** A new control socket took this one's place. */
  replaced: 4000,
  /** The computer closed this connection. */
  dropped: 4001,
  /** A frame came while the other end was not there. */
  alone: 4003,
  tooLarge: 1009,
  /** The other end closed. */
  otherEnd: 1000,
} as const;

const ID = /^[A-Za-z0-9_-]{22}$/;
const HASH = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** A socket's role, kept on the socket itself. A device's holds its owner hash and never its email, and until when it
 * may live. `refused`: opened only to be closed with a code. */
export type HomeRole =
  | { kind: 'control'; opened: number }
  | { kind: 'device'; id: string; owner: string; until: number }
  | { kind: 'relay'; id: string }
  | { kind: 'refused' };

/** One open socket of the room and its role. */
export interface HomeSocket {
  readonly role: HomeRole;
  /** When the platform last answered a `ping` on it by itself, in ms; undefined when it never did. */
  readonly answered: number | undefined;
  send(data: string | ArrayBuffer): void;
  close(code: number, reason: string): void;
}

/** What the room keeps between requests: hashes alone, never a secret or an email. */
export interface HomeKept {
  v: 1;
  created: number;
  /** SHA-256 of the seat's secret. */
  seat: string;
  /** SHA-256 of `<room>\n<email>` of the first device added: written once, on the relay's word. */
  owner?: string;
  /** When the relay's control socket was last known to be there; `created` until its first. */
  seen: number;
}

/** The platform under the room (a Durable Object): its storage, its one alarm and its sockets. */
export interface HomeStore {
  load(): Promise<HomeKept | undefined>;
  save(kept: HomeKept): Promise<void>;
  /** Deletes the room's storage and its alarm. */
  drop(): Promise<void>;
  /** Sets the alarm, in place of the one before. */
  alarm(at: number): Promise<void>;
  /** The open sockets with this tag (`homeTags`), or all of them; one that is closing is not among them. */
  sockets(tag?: string): HomeSocket[];
}

/** Opens the socket a request asked for, with its role. */
export type OpenHome = (role: HomeRole) => HomeSocket;

/** A device whose sign-in the Worker checked: the room it asks for, its email, and until when its sign-in holds (ms). */
export interface SignedDevice {
  room: string;
  email: string;
  until: number;
}

/** The tags a socket is kept under: `control`, or its connection and which end it is. */
export function homeTags(role: HomeRole): string[] {
  if (role.kind === 'control') return ['control'];
  return role.kind === 'refused' ? [] : [`c:${role.id}`, role.kind];
}

/** What a room keeps of the email its devices sign in with. The relay makes the same one. */
export const ownerHash = (room: string, email: string): Promise<string> => seatHash(`${room}\n${email}`);

const refused = (status: number, error: string): Answer => ({ status, body: { error } });

const OTHER_EMAIL = 'the devices of this room use another email';

/** When the room ends by itself. */
const endsAt = ({ created, owner, seen }: HomeKept): number =>
  owner === undefined ? created + UNOWNED_MS : seen + UNSEEN_MS;

/** A new connection's id: 16 random bytes, base64url. */
function newId(): string {
  const text = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)));
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

export class Home {
  private readonly store: HomeStore;
  private readonly now: () => number;
  private kept: HomeKept | undefined;
  private loaded = false;

  constructor(store: HomeStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.kept = await this.store.load();
    this.loaded = true;
  }

  /** `POST /v1/homes` `{"id","seat"}`: a room for a computer about to add its first device. */
  async create(body: unknown): Promise<Answer> {
    const { seat } = fields(body);
    if (typeof seat !== 'string' || !HASH.test(seat)) return refused(400, 'seat is a SHA-256 hash, base64url');
    await this.load();
    if (this.kept !== undefined) return refused(409, 'this room id is taken');
    const created = this.now();
    const kept: HomeKept = { v: 1, created, seat, seen: created };
    this.kept = kept;
    // The alarm first: a room saved without one would never end.
    await this.setAlarm(kept);
    await this.store.save(kept);
    return { status: 201, body: { created: new Date(created).toISOString() } };
  }

  /** The relay's control socket. One that reconnects takes the place of its old one, and the connections it had joined
   * go on. A device still waiting for the relay's end is closed, and its page connects again: the room keeps no email,
   * so it cannot announce that device a second time. */
  async openControl(secret: string | undefined, open: OpenHome): Promise<Answer | HomeSocket> {
    const kept = await this.seated(secret);
    if ('status' in kept) return kept;
    const old = this.store.sockets('control');
    const control = open({ kind: 'control', opened: this.now() });
    for (const replaced of old) replaced.close(CLOSE.replaced, 'replaced by a new control socket');
    for (const device of this.store.sockets('device')) {
      if (device.role.kind === 'device' && this.endOf(device.role.id, 'relay') === undefined) {
        device.close(CLOSE.away, 'the computer connected again: connect again');
      }
    }
    await this.computerSeen(kept);
    return control;
  }

  /** A device's page asks to join. Its socket is always opened: when it may not stay, it is closed at once with why. */
  async join({ room, email, until }: SignedDevice, open: OpenHome): Promise<HomeSocket> {
    const owner = await ownerHash(room, email);
    await this.load();
    const { kept } = this;
    const refuse = (code: number, reason: string): HomeSocket => {
      const socket = open({ kind: 'refused' });
      socket.close(code, reason);
      return socket;
    };
    if (kept === undefined) return refuse(CLOSE.noRoom, 'no such room');
    if (kept.owner !== undefined && kept.owner !== owner) return refuse(CLOSE.otherEmail, OTHER_EMAIL);
    if (this.closeSilent()) await this.computerGone(kept);
    const [control] = this.store.sockets('control');
    if (control === undefined) return refuse(CLOSE.away, 'the computer is not connected');
    if (this.store.sockets('device').length >= MAX_DEVICES) return refuse(CLOSE.tooMany, 'too many connections');
    const id = newId();
    const device = open({ kind: 'device', id, owner, until: Math.min(until, this.now() + DEVICE_MS) });
    control.send(JSON.stringify({ open: id, email }));
    await this.setAlarm(kept);
    return device;
  }

  /** The relay's end of a connection it heard of on its control socket. */
  async answer(id: string, secret: string | undefined, open: OpenHome): Promise<Answer | HomeSocket> {
    if (!ID.test(id)) return refused(400, 'a connection id is 22 base64url characters');
    const kept = await this.seated(secret);
    if ('status' in kept) return kept;
    const device = this.endOf(id, 'device');
    if (device === undefined || this.endOf(id, 'relay') !== undefined) {
      return refused(409, 'no device waits on this id');
    }
    const socket = open({ kind: 'relay', id });
    device.send(JSON.stringify({ joined: true }));
    return socket;
  }

  /** A frame on one of the room's sockets. */
  async message(socket: HomeSocket, data: string | ArrayBuffer): Promise<void> {
    const { role } = socket;
    if (role.kind === 'control') return this.controlMessage(data);
    if (role.kind === 'refused' || typeof data === 'string') return;
    if (data.byteLength > MAX_FRAME) return this.closeBoth(role.id, CLOSE.tooLarge, 'a frame is 64 KiB at most');
    if (role.kind === 'device') await this.load();
    const other = this.endOf(role.id, role.kind === 'device' ? 'relay' : 'device');
    // The alarm may come late. The computer speaks by itself to a device that entered (0.22.0): past its time, neither
    // end is heard.
    const device = role.kind === 'device' ? role : other?.role;
    if (device?.kind === 'device' && this.now() >= device.until) {
      return this.closeBoth(role.id, CLOSE.time, 'its time is up');
    }
    // The owner may have been written since this device joined with another email: it still hears what the computer says
    // of its invite, and says nothing more.
    const owner = this.kept?.owner;
    if (role.kind === 'device' && owner !== undefined && owner !== role.owner) {
      return this.closeBoth(role.id, CLOSE.otherEmail, OTHER_EMAIL);
    }
    if (other === undefined) socket.close(CLOSE.alone, 'the other end is not there');
    else other.send(data);
  }

  private async controlMessage(data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== 'string' || data.length > MAX_TEXT) return;
    let message: Record<string, unknown>;
    try {
      message = fields(JSON.parse(data));
    } catch {
      return;
    }
    await this.load();
    const { kept } = this;
    if (kept === undefined) return;
    const { end, drop, own } = message;
    if (end === true) return this.finish();
    if (typeof drop === 'string' && ID.test(drop)) this.closeBoth(drop, CLOSE.dropped, 'the computer closed it');
    if (typeof own !== 'string' || !HASH.test(own) || kept.owner !== undefined) return;
    kept.owner = own;
    await this.store.save(kept);
    await this.setAlarm(kept);
  }

  /** A socket closed. `role` is null when the platform kept none of it: it may then have been the control socket. */
  async closed(role: HomeRole | null): Promise<void> {
    await this.load();
    const { kept } = this;
    if (kept === undefined || role?.kind === 'refused') return;
    if (role?.kind === 'device' || role?.kind === 'relay') {
      this.closeBoth(role.id, CLOSE.otherEnd, 'the other end closed');
      await this.setAlarm(kept);
    } else if (this.store.sockets('control').length === 0) await this.computerGone(kept);
  }

  /** `POST /end` with the seat's secret: the room ends and every socket closes. */
  async end(secret: string | undefined): Promise<Answer> {
    const kept = await this.seated(secret);
    if ('status' in kept) return kept;
    await this.finish();
    return { status: 200, body: { ended: true } };
  }

  /** The alarm: the room's own end, or the time of a device's socket. */
  async alarm(): Promise<void> {
    await this.load();
    const { kept } = this;
    if (kept === undefined) return;
    const now = this.now();
    if (now >= endsAt(kept)) {
      if (kept.owner === undefined || this.store.sockets('control').length === 0) return this.finish();
      await this.computerSeen(kept);
    }
    for (const { role } of this.store.sockets('device')) {
      if (role.kind === 'device' && now >= role.until) this.closeBoth(role.id, CLOSE.time, 'its time is up');
    }
    await this.setAlarm(kept);
  }

  /** The room, for a call with its seat's secret, or why the call is refused. The two hashes compared are of 32 random
   * bytes: how long that takes says nothing of use. */
  private async seated(secret: string | undefined): Promise<Answer | HomeKept> {
    const hash = secret !== undefined && SECRET.test(secret) ? await seatHash(secret) : undefined;
    await this.load();
    if (this.kept === undefined) return refused(404, 'no such room');
    return hash === this.kept.seat ? this.kept : refused(403, 'not the seat');
  }

  /** One end of a connection, while it is open. */
  private endOf(id: string, kind: 'device' | 'relay'): HomeSocket | undefined {
    return this.store.sockets(`c:${id}`).find(({ role }) => role.kind === kind);
  }

  private closeBoth(id: string, code: number, reason: string): void {
    for (const end of this.store.sockets(`c:${id}`)) end.close(code, reason);
  }

  /** Closes a control socket whose computer went quiet; true when that leaves none. */
  private closeSilent(): boolean {
    const controls = this.store.sockets('control');
    for (const control of controls) {
      const opened = control.role.kind === 'control' ? control.role.opened : 0;
      if (this.now() - Math.max(opened, control.answered ?? 0) > SILENT_MS) {
        control.close(CLOSE.time, 'no ping for 90 seconds');
      }
    }
    return controls.length > 0 && this.store.sockets('control').length === 0;
  }

  /** No control socket is left: the devices' sockets close, and the room's 90 days start. */
  private async computerGone(kept: HomeKept): Promise<void> {
    for (const socket of this.store.sockets()) socket.close(CLOSE.away, 'the computer is not connected');
    await this.computerSeen(kept);
  }

  /** The control socket is there, or was until now. */
  private async computerSeen(kept: HomeKept): Promise<void> {
    kept.seen = this.now();
    await this.store.save(kept);
    await this.setAlarm(kept);
  }

  /** The one alarm, at whichever comes first: the room's end, or a device's time. A room in use moves its own end 90
   * days off each time its computer connects, and never leaves it unset: Cloudflare promises no event when it restarts
   * a room (developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle), so a computer that was gone
   * by then would leave a room that never ends. */
  private async setAlarm(kept: HomeKept): Promise<void> {
    // A room that ended while something else of it was being written keeps no alarm.
    if (this.kept !== kept) return;
    const times = this.store.sockets('device').map(({ role }) => (role.kind === 'device' ? role.until : Infinity));
    await this.store.alarm(Math.min(endsAt(kept), ...times));
  }

  private async finish(): Promise<void> {
    for (const socket of this.store.sockets()) socket.close(CLOSE.noRoom, 'this room has ended');
    this.kept = undefined;
    await this.store.drop();
  }
}
