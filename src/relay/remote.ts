// Remote pairing: an agent on another computer and this browser's relay meet at the meeting point
// (broker/), which passes bytes between them and nothing else. Inside, Node's own TLS 1.2 with a pre-shared key: the
// link's code (bound to the agent's name and the pairing's length) for the first connection, then the key K both ends
// export from it. From 0.12.0 the first connection also proves the agent's key and the browser's before the person's
// Allow (key-proof.ts, ALPN `tabrika-keys/1`), and the person types a code made from both nonces at first contact; an
// end older than 0.12.0 shows the 6-digit number both ends export instead, which the person compares or types: a
// meeting point in the middle would make two handshakes and two numbers. Both ends of the protocol are here: the
// relay's (BrowserEnd) and the agent's (agentConnection); the meeting point behind an interface, so tests run it in
// memory.
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import { TLSSocket, type TLSSocketOptions, type TlsOptions, connect as tlsConnect } from 'node:tls';
import type WebSocket from 'ws';
import { HTTP_ALPN, KEYS_ALPN } from './key-proof.ts';

const TLS_OPTIONS = {
  ciphers: 'ECDHE-PSK-CHACHA20-POLY1305',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
} as const;

/** How long a TLS handshake, or the browser joining a new connection, may take. */
const HANDSHAKE_MS = 20_000;

/** Which key a connection uses: the link's (the first connection) or the pairing's, K. */
export type Identity = 'link' | 'pairing';

export type Seat = 'agent' | 'browser';

export const randomId = (): string => randomBytes(16).toString('base64url');
export const randomSecret = (): string => randomBytes(32).toString('base64url');

/** What the meeting point keeps of a seat's secret: its SHA-256, as broker/src/room.ts computes it. */
export const seatHash = (secret: string): string => createHash('sha256').update(secret).digest('base64url');

const hkdf = (key: Buffer, info: string): Buffer => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), info, 32));

/** A seat's secret from a key: from the link's code before the first handshake, from K after it. */
export const seatSecret = (key: Buffer, seat: Seat): string => hkdf(key, `${seat}-seat`).toString('base64url');

/** The browser seat's secret before the first handshake: from the link's code, which both ends hold. */
export const linkBrowserSeat = (code: string): string => seatSecret(Buffer.from(code, 'base64url'), 'browser');

/** What the relay answers every request of a tunnelled connection with until the person allowed the pairing: 403,
 * `{"error": UNCONFIRMED, "unconfirmed": true}`, the body of 0.11.0, which an agent of 0.11.0 waits on. The agent's end
 * waits by asking `GET /status`. */
export const UNCONFIRMED = 'tabrika: the person has not allowed this pairing yet';

/** The first connection's key: the link's code bound to the agent's name, the pairing's length and its sites part
 * (0.11.0, exactly as it stands in the fragment; none in a link of the older form) the link names, so a link edited to
 * show another name, length or site list fails the handshake and never pairs. */
export const linkKey = (code: string, agent: string, forMs: number, sites?: string): Buffer =>
  hkdf(
    Buffer.from(code, 'base64url'),
    sites === undefined ? `tabrika link ${agent} ${forMs}` : `tabrika link ${agent} ${forMs} ${sites}`,
  );

/** The pairing's key K, the same at both ends of the first handshake. */
export const pairingKey = (socket: TLSSocket): Buffer =>
  socket.exportKeyingMaterial(32, 'tabrika pairing', Buffer.alloc(0));

/** The number both ends show after the first handshake, as "123 456". */
export function checkNumber(socket: TLSSocket): string {
  const digits = String(
    socket.exportKeyingMaterial(4, 'tabrika check', Buffer.alloc(0)).readUInt32BE(0) % 1_000_000,
  ).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** A TLS handshake with the other end failed: with the link's key, the browser read the link otherwise (edited, or a
 * Tabrika there older than the link's form). */
export class HandshakeError extends Error {}

/** The meeting point refused or could not be reached; `status` is its HTTP status, or 0 when nothing answered. */
export class MeetingPointError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** One WebSocket to the meeting point: text frames are the room's own messages, binary frames the bytes passed. */
export interface FrameSocket {
  send(data: string | Buffer, done?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  pause?(): void;
  resume?(): void;
  onText?: (text: string) => void;
  onBytes?: (bytes: Buffer) => void;
  onClose?: (code: number, reason: string) => void;
}

/** The meeting point's routes (broker/src/worker.ts). */
export interface MeetingPoint {
  readonly host: string;
  create(id: string, agentSeatHash: string, browserSeatHash: string): Promise<void>;
  /** Registers a seat's next secret; true once both seats have. */
  reseat(id: string, secret: string, nextHash: string): Promise<boolean>;
  end(id: string, secret: string): Promise<void>;
  control(id: string, secret: string): Promise<FrameSocket>;
  connection(id: string, connection: string, secret: string): Promise<FrameSocket>;
}

/** A meeting point, or the meeting point at each host (tests pass either, in memory). */
export type MeetingPointSource = MeetingPoint | ((host: string) => MeetingPoint);

/** The meeting point at a host, from a source; the one on the internet when none is given. */
export function meetingPointFrom(source: MeetingPointSource | undefined, host: string): MeetingPoint {
  if (source === undefined) return new HttpMeetingPoint(host);
  return typeof source === 'function' ? source(host) : source;
}

/** What a meeting point said, as a log or a terminal may show it: one short line, with nothing that moves the cursor. */
const heard = (said: unknown): string =>
  String(said)
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .slice(0, 200);

/** The meeting point on the internet. */
export class HttpMeetingPoint implements MeetingPoint {
  readonly host: string;

  constructor(host: string) {
    this.host = host;
  }

  private async post(path: string, body: unknown, secret?: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetch(`https://${this.host}${path}`, {
        method: 'POST',
        // a meeting point answers itself: one that sends the request elsewhere is not one
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(secret === undefined ? {} : { authorization: `Seat ${secret}` }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new MeetingPointError(0, `the meeting point ${this.host} did not answer: ${(error as Error).message}`);
    }
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new MeetingPointError(response.status, `the meeting point said ${response.status}: ${heard(answer.error)}`);
    }
    return answer;
  }

  async create(id: string, agentSeat: string, browserSeat: string): Promise<void> {
    await this.post('/v1/pairings', { id, agentSeat, browserSeat });
  }

  async reseat(id: string, secret: string, next: string): Promise<boolean> {
    return (await this.post(`/v1/pairings/${id}/seat`, { next }, secret)).seated === true;
  }

  async end(id: string, secret: string): Promise<void> {
    await this.post(`/v1/pairings/${id}/end`, {}, secret);
  }

  control(id: string, secret: string): Promise<FrameSocket> {
    return this.socket(`/v1/pairings/${id}/control`, secret);
  }

  connection(id: string, connection: string, secret: string): Promise<FrameSocket> {
    return this.socket(`/v1/pairings/${id}/c/${connection}`, secret);
  }

  private async socket(path: string, secret: string): Promise<FrameSocket> {
    // Loaded here, not with this file: the `tabrika` command must start without any package, to finish an update that
    // left none (src/update/unfinished.ts).
    const { default: Client } = await import('ws');
    // The secret goes in a header, never in the address.
    const ws = new Client(`wss://${this.host}${path}`, {
      headers: { authorization: `Seat ${secret}` },
      perMessageDeflate: false,
      handshakeTimeout: 15_000,
      maxPayload: 64 * 1024 * 1024,
    });
    return new Promise((resolve, reject) => {
      ws.once('unexpected-response', (_request, response) => {
        const status = response.statusCode ?? 0;
        response.resume();
        ws.terminate();
        reject(new MeetingPointError(status, `the meeting point said ${status}`));
      });
      ws.once('error', (error) => reject(new MeetingPointError(0, `the meeting point ${this.host}: ${error.message}`)));
      ws.once('open', () => resolve(wsFrames(ws)));
    });
  }
}

/** An open WebSocket as the relay's code reads it. */
export function wsFrames(ws: WebSocket): FrameSocket {
  const frames: FrameSocket = {
    send: (data, done) => ws.send(data, { binary: typeof data !== 'string' }, done),
    close: (code, reason) => ws.close(code, reason),
    pause: () => ws.pause(),
    resume: () => ws.resume(),
  };
  ws.on('message', (data, isBinary) => {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (isBinary) frames.onBytes?.(bytes);
    else frames.onText?.(bytes.toString('utf8'));
  });
  ws.on('close', (code, reason) => frames.onClose?.(code, reason.toString('utf8')));
  ws.on('error', () => {}); // a close follows
  return frames;
}

/** A connection's binary frames as a byte stream, for TLS to run over. */
export function frameStream(frames: FrameSocket): Duplex {
  const stream = new Duplex({
    read() {
      frames.resume?.();
    },
    write(chunk: Buffer, _encoding, done) {
      frames.send(chunk, done);
    },
    final(done) {
      frames.close(1000, 'done');
      done();
    },
    destroy(error, done) {
      frames.close(1000, 'done');
      done(error);
    },
  });
  frames.onBytes = (bytes) => {
    if (!stream.push(bytes)) frames.pause?.();
  };
  frames.onClose = () => {
    stream.push(null);
  };
  return stream;
}

/** Waits for a TLS handshake: its socket, or the reason it failed. */
function handshake(socket: TLSSocket, event: 'secure' | 'secureConnect'): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error('the TLS handshake took too long')), HANDSHAKE_MS);
    const closed = () => fail(new Error('the connection closed during the TLS handshake'));
    const fail = (error: Error) => {
      clearTimeout(timer);
      socket.removeListener('close', closed);
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('close', closed);
    socket.once(event, () => {
      clearTimeout(timer);
      socket.removeListener('error', fail);
      socket.removeListener('close', closed);
      resolve(socket);
    });
  });
}

/** The agent's end of a connection: TLS client with the key it holds, offering `alpn` (0.12.0: `tabrika-keys/1` beside
 * `http/1.1`, key-proof.ts) when given. A failed handshake is a HandshakeError. */
export function tlsClient(
  stream: Duplex,
  identity: Identity,
  key: Buffer,
  alpn?: readonly string[],
): Promise<TLSSocket> {
  const socket = tlsConnect({
    socket: stream,
    ...TLS_OPTIONS,
    pskCallback: () => ({ psk: key, identity }),
    checkServerIdentity: () => undefined,
    ...(alpn === undefined ? {} : { ALPNProtocols: [...alpn] }),
  });
  return handshake(socket, 'secureConnect').catch((error: unknown) => {
    throw new HandshakeError(error instanceof Error ? error.message : String(error));
  });
}

/** The relay's end of a connection: TLS server, with the key for the identity the agent names (none refuses it). With
 * `keys`, it picks `tabrika-keys/1` when the agent offers it and `keys()` says this connection runs the key proof, else
 * `http/1.1`: TLS 1.2 picks the protocol before the agent names its identity, so the choice is the pairing's. */
export async function tlsServer(
  stream: Duplex,
  keyFor: (identity: Identity) => Buffer | undefined,
  keys?: () => boolean,
): Promise<{ socket: TLSSocket; identity: Identity }> {
  let used: Identity | undefined;
  // Node takes a server's pskCallback and ALPNCallback on a TLSSocket too; its types name them on servers only.
  const options: TLSSocketOptions & Pick<TlsOptions, 'pskCallback' | 'ALPNCallback'> = {
    isServer: true,
    ...TLS_OPTIONS,
    ALPNCallback: ({ protocols }) => {
      if (protocols.includes(KEYS_ALPN) && keys?.() === true) return KEYS_ALPN;
      return protocols.includes(HTTP_ALPN) ? HTTP_ALPN : undefined;
    },
    pskCallback: (_socket, identity) => {
      if (identity !== 'link' && identity !== 'pairing') return null;
      const key = keyFor(identity);
      if (key !== undefined) used = identity;
      return key ?? null;
    },
  };
  const socket = new TLSSocket(stream, options);
  await handshake(socket, 'secure');
  if (used === undefined) throw new Error('no key for this connection');
  return { socket, identity: used };
}

/** Opens one connection as the agent: waits until the browser's end joins, then TLS with its key, offering `alpn`. */
export async function agentConnection(
  meetingPoint: MeetingPoint,
  id: string,
  seat: string,
  identity: Identity,
  key: Buffer,
  alpn?: readonly string[],
): Promise<TLSSocket> {
  const frames = await meetingPoint.connection(id, randomId(), seat);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      frames.close(1000, 'the browser did not join');
      reject(new MeetingPointError(504, 'the browser did not join the connection in time'));
    }, HANDSHAKE_MS);
    frames.onText = (text) => {
      if (text.includes('"joined"')) {
        clearTimeout(timer);
        resolve();
      }
    };
    frames.onClose = (code) => {
      clearTimeout(timer);
      reject(new MeetingPointError(code, `the meeting point closed the connection (${code})`));
    };
  });
  return tlsClient(frameStream(frames), identity, key, alpn);
}

/** What the relay keeps of a remote pairing between restarts (with the pairing, in pairings.json, mode 600). */
export interface BrowserEndState {
  id: string;
  agent: string;
  forMs: number;
  /** The link's sites part, as it stood in the fragment (0.11.0); none for a link of the older form. */
  sites?: string;
  /** The browser seat's secret now. */
  seat: string;
  /** The link's code, until the first handshake: in memory only. */
  code?: string;
  /** K, base64url, after the first handshake. */
  key?: string;
}

/** What the relay does at each step of a remote pairing. */
export interface BrowserEndHooks {
  /** The first handshake: K is in the state (keep it); the number is what an end older than 0.12.0 shows. */
  first(number: string): void;
  /** Whether this pairing's connections run the key proof now (0.12.0): its first connection's, or every later one's
   * once it was made with a proof. None: no connection runs it. */
  keys?(): boolean;
  /** The first connection, before K is kept (0.12.0): the relay runs the key proof on it, or asks of an agent that
   * showed none, and says whether the pairing goes on. One such connection at a time. */
  firstContact?(socket: TLSSocket, number: string): Promise<boolean>;
  /** The seat's secret changed: keep the state. */
  saved(): void;
  /** A connection with K: the relay serves it (and refuses it, `unconfirmed`, until the person allowed the pairing). */
  stream(socket: TLSSocket): void;
  /** The control socket is up, or the meeting point cannot be reached (it is tried again), or the room is gone. */
  status(state: 'up' | 'down' | 'gone', why: string): void;
}

/** The relay's end of one remote pairing: its control socket to the meeting point, and each connection it announces. */
export class BrowserEnd {
  private readonly meetingPoint: MeetingPoint;
  readonly state: BrowserEndState;
  private readonly hooks: BrowserEndHooks;
  private control: FrameSocket | undefined;
  private readonly streams = new Set<Duplex>();
  private stopped = false;
  private retryMs = 1000;
  private retry: NodeJS.Timeout | undefined;
  /** The seat's re-registration in flight: a control socket reconnects only after it, with the new secret. */
  private reseating: Promise<void> = Promise.resolve();
  /** Until when the person confirmed the pairing: sent to the meeting point on a control socket it takes it from. */
  private confirmUntil: number | undefined;
  private roomConfirmed = false;
  /** A first connection's key proof is running: another one meanwhile is dropped. */
  private firstBusy = false;

  constructor(meetingPoint: MeetingPoint, state: BrowserEndState, hooks: BrowserEndHooks) {
    this.meetingPoint = meetingPoint;
    this.state = state;
    this.hooks = hooks;
  }

  start(): void {
    // A relay that stopped between keeping K and keeping the seat's new secret registers it again first.
    if (this.state.key !== undefined) {
      const key = Buffer.from(this.state.key, 'base64url');
      if (this.state.seat !== seatSecret(key, 'browser')) this.reseating = this.reseat(key);
    }
    this.connect().catch((error: unknown) => this.failed(error));
  }

  /** The person allowed the pairing (its Allow confirms the room): the meeting point keeps the room until `until`. */
  confirm(until: number): void {
    this.confirmUntil = until;
    this.sendConfirm();
  }

  /** Ends the pairing at the meeting point and closes everything. */
  async end(): Promise<void> {
    this.stop();
    await this.meetingPoint.end(this.state.id, this.state.seat).catch(() => {});
  }

  /** Closes everything, leaving the room at the meeting point (the relay closes; it reconnects when it starts). */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.control?.close(1000, 'stopped');
    for (const stream of this.streams) stream.destroy();
    this.streams.clear();
  }

  /** A step failed in a way nothing above caught (a full disk keeping the state): said, never thrown. */
  private failed(error: unknown): void {
    this.hooks.status('down', `the pairing's link failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  private sendConfirm(): void {
    if (this.confirmUntil === undefined || this.roomConfirmed) return;
    this.control?.send(JSON.stringify({ confirm: this.confirmUntil }));
  }

  private async connect(): Promise<void> {
    await this.reseating;
    if (this.stopped) return;
    let control: FrameSocket;
    try {
      control = await this.meetingPoint.control(this.state.id, this.state.seat);
    } catch (error) {
      const status = error instanceof MeetingPointError ? error.status : 0;
      // 403 with K and the link's seat: the room seated both ends but the reply to our re-registration was lost, so
      // the seat from K is ours now. Tried once; a second 403 means another secret holds the seat.
      const seated =
        this.state.key === undefined ? undefined : seatSecret(Buffer.from(this.state.key, 'base64url'), 'browser');
      if (status === 403 && seated !== undefined && this.state.seat !== seated) {
        this.state.seat = seated;
        this.hooks.saved();
        this.again(0);
        return;
      }
      if (status === 404 || status === 403) {
        this.hooks.status('gone', 'the meeting point no longer holds this pairing');
        return;
      }
      this.hooks.status('down', (error as Error).message);
      this.again();
      return;
    }
    if (this.stopped) {
      control.close(1000, 'stopped');
      return;
    }
    this.control = control;
    this.retryMs = 1000;
    this.hooks.status('up', 'connected to the meeting point');
    // A re-registration that failed (the network) is tried again on each new control socket.
    if (this.state.key !== undefined) {
      const key = Buffer.from(this.state.key, 'base64url');
      if (this.state.seat !== seatSecret(key, 'browser')) this.reseating = this.reseat(key);
    }
    control.onText = (text) => this.controlMessage(text);
    control.onClose = (code) => {
      if (this.control === control) this.control = undefined;
      if (this.stopped) return;
      if (code === 4001) {
        this.hooks.status('gone', 'the meeting point ended this pairing');
        return;
      }
      // 4004: both seats re-registered; reconnect with the new secret. Anything else: the network, or a restart.
      this.again(code === 4004 ? 0 : undefined);
    };
    this.sendConfirm();
  }

  private again(ms = this.retryMs): void {
    if (this.stopped) return;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect().catch((error: unknown) => this.failed(error)), ms);
    this.retry.unref();
  }

  private controlMessage(text: string): void {
    let message: { open?: unknown; confirmed?: unknown };
    try {
      message = JSON.parse(text) as typeof message;
    } catch {
      return;
    }
    if (typeof message.open === 'string' && /^[A-Za-z0-9_-]{22}$/.test(message.open))
      this.open(message.open).catch((error: unknown) => this.failed(error));
    if (typeof message.confirmed === 'number') this.roomConfirmed = true;
  }

  /** The browser's end of a new connection: TLS server, the first one with the link's key, later ones with K. */
  private async open(connection: string): Promise<void> {
    let stream: Duplex;
    try {
      stream = frameStream(await this.meetingPoint.connection(this.state.id, connection, this.state.seat));
    } catch {
      return; // the agent's tunnel opens a new connection
    }
    this.streams.add(stream);
    stream.once('close', () => this.streams.delete(stream));
    let secured: { socket: TLSSocket; identity: Identity };
    try {
      secured = await tlsServer(
        stream,
        (identity) => this.keyFor(identity),
        () => this.hooks.keys?.() === true,
      );
    } catch {
      stream.destroy();
      return;
    }
    // Ended while the handshake ran, or a second first handshake that overlapped the first: it gets nothing.
    if (this.stopped || (secured.identity === 'link' && this.state.key !== undefined)) {
      secured.socket.destroy();
      return;
    }
    if (secured.identity === 'pairing') {
      this.hooks.stream(secured.socket);
      return;
    }
    // The first handshake: keep K, show the number, then re-register the seat with K. Until both seats have, the
    // link's secrets still work, so a crash between two steps loses nothing.
    const key = pairingKey(secured.socket);
    const number = checkNumber(secured.socket);
    secured.socket.on('error', () => {}); // nothing more is read from it once the proof is done
    if (this.hooks.firstContact !== undefined) {
      if (this.firstBusy) {
        secured.socket.destroy();
        return;
      }
      this.firstBusy = true;
      let goOn = false;
      try {
        goOn = await this.hooks.firstContact(secured.socket, number);
      } catch {
        goOn = false;
      } finally {
        this.firstBusy = false;
      }
      if (!goOn || this.stopped || this.state.key !== undefined) {
        secured.socket.destroy();
        return;
      }
    }
    // end, not destroy: the server's last handshake message, or frame, may still be on its way to the agent.
    secured.socket.end();
    this.state.key = key.toString('base64url');
    delete this.state.code;
    this.hooks.first(number);
    this.reseating = this.reseat(key);
    await this.reseating;
  }

  private async reseat(key: Buffer): Promise<void> {
    const next = seatSecret(key, 'browser');
    try {
      await this.meetingPoint.reseat(this.state.id, this.state.seat, seatHash(next));
    } catch (error) {
      // 403: the old secret no longer opens the room, so both seats re-registered and the new one is ours.
      if (!(error instanceof MeetingPointError && error.status === 403)) {
        this.hooks.status('down', `the browser seat was not re-registered: ${(error as Error).message}`);
        return;
      }
    }
    this.state.seat = next;
    this.hooks.saved();
  }

  private keyFor(identity: Identity): Buffer | undefined {
    if (identity === 'pairing')
      return this.state.key === undefined ? undefined : Buffer.from(this.state.key, 'base64url');
    // The link's key works once, before K exists.
    if (this.state.key !== undefined || this.state.code === undefined) return undefined;
    return linkKey(this.state.code, this.state.agent, this.state.forMs, this.state.sites);
  }
}
