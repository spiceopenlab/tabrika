// The meeting point's room: one per remote pairing (ws#14736 part 2). It passes bytes between the two sockets of one
// connection, the agent's and the browser relay's, and nothing else; it never sees a key, only TLS records. A seat
// proves itself with a secret whose SHA-256 the room keeps. The room holds no socket in memory: the platform keeps each
// socket and its role across hibernation (RoomStore.sockets), so an idle pairing costs nothing. No Workers import here,
// so `node --test` runs it; worker.ts is the glue.
//
// Frames: on a connection, binary frames are the bytes passed through, and the room sends the agent's end one text
// frame, `{"joined":true}`, once the browser's end is there (the agent starts TLS then). On the browser relay's control
// socket the room sends `{"open":"<connection id>"}` for each new connection, and takes `{"confirm":<until, ms>}` and
// `{"end":true}`. When both seats re-register, the room closes every socket (4004): a socket opened with the link's
// secrets keeps no right, and the relay reconnects with its new secret; only such a control socket may confirm.

/** A room nobody confirmed ends this long after it was made. */
export const UNCONFIRMED_MS = 10 * 60_000;
/** The longest a confirmed room lives: a pairing's longest, 7 days, and the 10 minutes before it was confirmed. */
export const LONGEST_MS = 7 * 24 * 60 * 60_000 + UNCONFIRMED_MS;
/** Agent connections open at once in one room. */
export const MAX_CONNECTIONS = 64;

const ID = /^[A-Za-z0-9_-]{22}$/;
const HASH = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;

export type Seat = 'agent' | 'browser';
/** A socket's role; a control socket also says whether it was opened with a re-registered secret. */
export type Role = { kind: 'control'; seated: boolean } | { kind: 'connection'; id: string; seat: Seat };

/** One open socket of the room and its role. */
export interface RoomSocket {
  readonly role: Role;
  send(data: string | ArrayBuffer): void;
  close(code: number, reason: string): void;
}

/** What the room keeps between requests: hashes of the seats' secrets, never a secret. */
export interface Kept {
  v: 1;
  created: number;
  /** The hash each seat proves itself with, and the next one it registered after the first handshake. */
  agent: { now: string; next?: string };
  browser: { now: string; next?: string };
  /** Both seats re-registered: the secrets the link gave work no more. */
  seated?: boolean;
  /** The browser's relay confirmed the pairing until then. */
  until?: number;
}

/** The platform under the room (a Durable Object): its storage, its alarm and its sockets. */
export interface RoomStore {
  load(): Promise<Kept | undefined>;
  save(kept: Kept): Promise<void>;
  /** Deletes the room's storage and its alarm. */
  drop(): Promise<void>;
  alarm(at: number): Promise<void>;
  /** The open sockets with this tag (`tagsOf`), or all of them. */
  sockets(tag?: string): RoomSocket[];
}

/** Opens the socket a request asked for, with its role, once the room admits it. */
export type Open = (role: Role) => RoomSocket;

/** An HTTP answer. */
export interface Answer {
  status: number;
  body: Record<string, unknown>;
}

/** The tags a socket is kept under: `control`, or its connection and its seat. */
export function tagsOf(role: Role): string[] {
  return role.kind === 'control' ? ['control'] : [`c:${role.id}`, role.seat];
}

const refused = (status: number, error: string): Answer => ({ status, body: { error } });

/** SHA-256 of a secret, base64url. */
export async function seatHash(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  let text = '';
  for (const byte of new Uint8Array(digest)) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function same(a: string | undefined, b: string): boolean {
  if (a === undefined || a.length !== b.length) return false;
  let diff = 0;
  for (let at = 0; at < a.length; at++) diff |= a.charCodeAt(at) ^ b.charCodeAt(at);
  return diff === 0;
}

function fields(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

export class Room {
  private readonly store: RoomStore;
  private readonly now: () => number;
  private kept: Kept | undefined;
  private loaded = false;

  constructor(store: RoomStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private async state(): Promise<Kept | undefined> {
    if (!this.loaded) {
      this.kept = await this.store.load();
      this.loaded = true;
    }
    return this.kept;
  }

  /** `POST /v1/pairings` `{"id","agentSeat","browserSeat"}`: a room for a new pairing, which ends in 10 minutes unless
   * the browser's relay confirms it. */
  async create(body: unknown): Promise<Answer> {
    const { agentSeat, browserSeat } = fields(body);
    if (
      typeof agentSeat !== 'string' ||
      typeof browserSeat !== 'string' ||
      !HASH.test(agentSeat) ||
      !HASH.test(browserSeat)
    ) {
      return refused(400, 'agentSeat and browserSeat are SHA-256 hashes, base64url');
    }
    if (agentSeat === browserSeat) return refused(400, 'the two seats need two secrets');
    if ((await this.state()) !== undefined) return refused(409, 'this pairing id is taken');
    const created = this.now();
    // The alarm first: a room saved without one would never end.
    await this.store.alarm(created + UNCONFIRMED_MS);
    this.kept = { v: 1, created, agent: { now: agentSeat }, browser: { now: browserSeat } };
    await this.store.save(this.kept);
    return { status: 201, body: { created: new Date(created).toISOString() } };
  }

  /** The seat a secret proves, if any: its current hash, or the next one it registered. */
  async seatOf(secret: string | undefined): Promise<Seat | undefined> {
    const kept = await this.state();
    if (kept === undefined || secret === undefined || !SECRET.test(secret)) return undefined;
    const hash = await seatHash(secret);
    for (const seat of ['agent', 'browser'] as const) {
      if (same(kept[seat].now, hash) || same(kept[seat].next, hash)) return seat;
    }
    return undefined;
  }

  /** The browser relay's control socket. A relay that reconnects with its secret takes the place of its old socket and
   * hears of every connection still waiting for it. */
  async openControl(secret: string | undefined, open: Open): Promise<Answer | RoomSocket> {
    const kept = await this.state();
    if (kept === undefined) return refused(404, 'no such pairing');
    if ((await this.seatOf(secret)) !== 'browser') return refused(403, 'not the browser seat');
    const old = this.store.sockets('control');
    const socket = open({ kind: 'control', seated: kept.seated === true });
    for (const replaced of old) replaced.close(4000, 'replaced by a new control socket');
    for (const agent of this.store.sockets('agent')) {
      if (agent.role.kind !== 'connection') continue;
      const ends = this.store.sockets(`c:${agent.role.id}`);
      if (!ends.some((end) => end.role.kind === 'connection' && end.role.seat === 'browser')) {
        socket.send(JSON.stringify({ open: agent.role.id }));
      }
    }
    return socket;
  }

  /** One end of connection `id`: the agent's opens it (announced on the control socket), the browser's joins it. */
  async join(id: string, secret: string | undefined, open: Open): Promise<Answer | RoomSocket> {
    if (!ID.test(id)) return refused(400, 'a connection id is 22 base64url characters');
    if ((await this.state()) === undefined) return refused(404, 'no such pairing');
    const seat = await this.seatOf(secret);
    if (seat === undefined) return refused(403, 'no seat');
    const ends = this.store.sockets(`c:${id}`);
    if (seat === 'agent') {
      if (ends.length > 0) return refused(409, 'this connection id is in use');
      const controls = this.store.sockets('control');
      if (controls.length === 0) return refused(503, 'the browser is not connected');
      if (this.store.sockets('agent').length >= MAX_CONNECTIONS) return refused(429, 'too many connections');
      const socket = open({ kind: 'connection', id, seat });
      for (const control of controls) control.send(JSON.stringify({ open: id }));
      return socket;
    }
    const agent = ends.find((end) => end.role.kind === 'connection' && end.role.seat === 'agent');
    if (agent === undefined || ends.length > 1) return refused(409, 'no agent waits on this id');
    const socket = open({ kind: 'connection', id, seat });
    agent.send(JSON.stringify({ joined: true }));
    return socket;
  }

  /** A frame on one of the room's sockets. */
  async message(socket: RoomSocket, data: string | ArrayBuffer): Promise<void> {
    const { role } = socket;
    if (role.kind === 'control') {
      await this.controlMessage(role.seated, data);
      return;
    }
    if (typeof data === 'string') return;
    const other = this.store
      .sockets(`c:${role.id}`)
      .find((end) => end.role.kind === 'connection' && end.role.seat !== role.seat);
    if (other === undefined) {
      socket.close(4003, 'the other end is not there');
      return;
    }
    other.send(data);
  }

  private async controlMessage(seated: boolean, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== 'string') return;
    let message: Record<string, unknown>;
    try {
      message = fields(JSON.parse(data));
    } catch {
      return;
    }
    const kept = await this.state();
    if (kept === undefined) return;
    if (message.end === true) {
      await this.finish('the browser ended the pairing');
      return;
    }
    const until = message.confirm;
    if (typeof until !== 'number' || !Number.isFinite(until)) return;
    const control = (answer: Record<string, unknown>) => {
      for (const socket of this.store.sockets('control')) socket.send(JSON.stringify(answer));
    };
    if (kept.seated !== true || !seated) {
      control({ unconfirmed: 'both ends must re-register their seats, and the relay reconnect with its new one' });
      return;
    }
    if (until <= this.now()) {
      control({ unconfirmed: 'until must be in the future' });
      return;
    }
    // A pairing allowed late in its link's 10 minutes may ask a few minutes past the room's longest life: it gets the
    // room's end, and the relay ends the pairing when the room goes.
    const bounded = Math.min(until, kept.created + LONGEST_MS);
    kept.until = bounded;
    await this.store.save(kept);
    await this.store.alarm(bounded);
    control({ confirmed: bounded });
  }

  /** A socket closed: the other end of its connection closes too, and the agent's tunnel opens a new connection. */
  closed(socket: RoomSocket): void {
    const { role } = socket;
    if (role.kind !== 'connection') return;
    for (const end of this.store.sockets(`c:${role.id}`)) {
      if (end.role.kind === 'connection' && end.role.seat !== role.seat) end.close(1000, 'the other end closed');
    }
  }

  /** `POST /seat` `{"next":"<hash>"}` with a seat's secret: the seat's next secret, after the first handshake. Once both
   * seats registered theirs, only the new ones work. A seat that registers the same hash again (a retry) is answered
   * again. */
  async reseat(secret: string | undefined, body: unknown): Promise<Answer> {
    const kept = await this.state();
    if (kept === undefined) return refused(404, 'no such pairing');
    const seat = await this.seatOf(secret);
    if (seat === undefined) return refused(403, 'no seat');
    const { next } = fields(body);
    if (typeof next !== 'string' || !HASH.test(next)) return refused(400, 'next is a SHA-256 hash, base64url');
    if (kept.seated === true) {
      return same(kept[seat].now, next) ? { status: 200, body: { seated: true } } : refused(409, 'already seated');
    }
    const other = seat === 'agent' ? 'browser' : 'agent';
    if (same(kept[other].now, next) || same(kept[other].next, next) || same(kept[seat].now, next)) {
      return refused(400, 'a new secret, other than both seats');
    }
    kept[seat].next = next;
    if (kept.agent.next !== undefined && kept.browser.next !== undefined) {
      kept.agent = { now: kept.agent.next };
      kept.browser = { now: kept.browser.next };
      kept.seated = true;
      // Before the save: a socket opened with the link's secrets must not outlive them.
      for (const socket of this.store.sockets()) socket.close(4004, 'seated: reconnect with your new secret');
    }
    await this.store.save(kept);
    return { status: 200, body: { seated: kept.seated === true } };
  }

  /** `POST /end` with either seat's secret: the room ends and every socket closes. */
  async end(secret: string | undefined): Promise<Answer> {
    if ((await this.state()) === undefined) return refused(404, 'no such pairing');
    if ((await this.seatOf(secret)) === undefined) return refused(403, 'no seat');
    await this.finish('a seat ended the pairing');
    return { status: 200, body: { ended: true } };
  }

  /** The alarm: a room nobody confirmed in 10 minutes ends, and a confirmed one at its time. */
  async alarm(): Promise<void> {
    const kept = await this.state();
    if (kept === undefined) return;
    const endsAt = kept.until ?? kept.created + UNCONFIRMED_MS;
    if (this.now() >= endsAt) await this.finish(kept.until === undefined ? 'nobody confirmed it' : 'its time ran out');
    else await this.store.alarm(endsAt);
  }

  private async finish(reason: string): Promise<void> {
    for (const socket of this.store.sockets()) socket.close(4001, reason);
    this.kept = undefined;
    await this.store.drop();
  }
}
