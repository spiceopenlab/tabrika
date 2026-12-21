// What this computer asks a hub for its devices (0.21.0): the hub's `/v1/hub` and `/v1/homes` addresses
// (broker/src/worker.ts), behind an interface so tests run a hub in memory. A hub is a server on the internet: each call
// has one time limit over all of it, no redirect is followed, an answer is read only up to a small size, a frame past
// what a room passes closes its socket, and what a hub says of an error is never read, let alone logged.
import WebSocket from 'ws';
import { type FrameSocket, MeetingPointError, wsFrames } from './remote.ts';

/** How long a call, or a socket's opening, may take in all. */
export const CALL_MS = 15_000;
/** The longest answer read, in bytes. */
const ANSWER_MAX = 1024;
/** The longest frame a room passes (broker/src/home.ts). */
const FRAME_MAX = 64 * 1024;

/** A hub's addresses for this computer's room on it. A call the hub refuses, or does not answer, rejects with a
 * `MeetingPointError`: its HTTP status, or 0. */
export interface HomeHub {
  readonly host: string;
  /** What the hub says of itself: its JSON, whatever it is; undefined when it is none. */
  about(): Promise<unknown>;
  /** Makes a room, for whoever holds the secret of that hash. */
  create(room: string, seatHash: string): Promise<void>;
  /** The room's control socket. Nothing is read of a socket until `resume`, so that what reads it is set first. */
  control(room: string, seat: string): Promise<FrameSocket>;
  /** This computer's end of a device's connection. */
  connection(room: string, connection: string, seat: string): Promise<FrameSocket>;
  end(room: string, seat: string): Promise<void>;
}

/** The hub at a host on the internet. */
export class HttpHomeHub implements HomeHub {
  readonly host: string;
  private readonly origin: string;
  private readonly limitMs: number;

  /** `origin` and `limitMs` are a test's, which runs a hub on this computer. */
  constructor(host: string, origin = `https://${host}`, limitMs = CALL_MS) {
    this.host = host;
    this.origin = origin;
    this.limitMs = limitMs;
  }

  async about(): Promise<unknown> {
    const text = await this.call('GET', '/v1/hub');
    try {
      return JSON.parse(text ?? '');
    } catch {
      return undefined;
    }
  }

  async create(room: string, seat: string): Promise<void> {
    await this.call('POST', '/v1/homes', { id: room, seat });
  }

  async end(room: string, seat: string): Promise<void> {
    await this.call('POST', `/v1/homes/${room}/end`, {}, seat);
  }

  control(room: string, seat: string): Promise<FrameSocket> {
    return this.socket(`/v1/homes/${room}/control`, seat);
  }

  connection(room: string, connection: string, seat: string): Promise<FrameSocket> {
    return this.socket(`/v1/homes/${room}/c/${connection}`, seat);
  }

  /** One request, and its answer as text; undefined for one that is too long. */
  private async call(method: string, path: string, body?: unknown, seat?: string): Promise<string | undefined> {
    let status: number;
    let text: string | undefined;
    try {
      const response = await fetch(`${this.origin}${path}`, {
        method,
        redirect: 'error',
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          // the secret goes in a header, never in the address
          ...(seat === undefined ? {} : { authorization: `Seat ${seat}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.limitMs),
      });
      status = response.status;
      text = await shortText(response);
    } catch {
      throw new MeetingPointError(0, `${this.host} did not answer`);
    }
    if (status < 200 || status > 299) throw new MeetingPointError(status, `${this.host} said ${status}`);
    return text;
  }

  private socket(path: string, seat: string): Promise<FrameSocket> {
    const ws = new WebSocket(`${this.origin.replace(/^http/, 'ws')}${path}`, {
      headers: { authorization: `Seat ${seat}` },
      perMessageDeflate: false,
      maxPayload: FRAME_MAX,
    });
    return new Promise((resolve, reject) => {
      const failed = (status: number, why: string): void => {
        clearTimeout(timer);
        reject(new MeetingPointError(status, `${this.host} ${why}`));
        ws.terminate();
      };
      // over the whole opening: a server that sends its answer a byte at a time never makes the relay wait on
      const timer = setTimeout(() => failed(0, 'did not answer in time'), this.limitMs);
      ws.once('unexpected-response', (_request, response) => {
        response.destroy();
        failed(response.statusCode ?? 0, `said ${response.statusCode}`);
      });
      ws.on('error', () => failed(0, 'could not be reached')); // on, not once: `terminate` may say one more
      ws.once('open', () => {
        clearTimeout(timer);
        ws.pause();
        resolve(wsFrames(ws));
      });
    });
  }
}

/** An answer's text, read no further than `ANSWER_MAX` bytes. */
async function shortText(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_MAX) return undefined; // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
