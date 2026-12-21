// One connection of the hub's page to the person's computer: the hub's socket, the hub's word that the computer is
// there, the channel (src/relay/noise.ts), then the words inside it, each sealed and in its order. talk.ts, which adds a
// device, and visit.ts, for one that was added, each say what to do with it; a connection knows no more than how to stand
// and how to end. It draws nothing, and the socket and the clock are given to it, so Node runs every rule.
import { type Bytes, fromBase64url, toBase64url } from '../../extension/src/bytes.ts';
import { type FromDevice, said, type ToDevice, toDevice } from '../../src/relay/device-talk.ts';
import { type Channel, homePrologue, startChannel } from '../../src/relay/noise.ts';

/** How long a step of a connection may take: the channel and its first word, then the answer to an ask. */
const STEP_MS = 20_000;

/** What a hub says as it closes a device's socket (broker/src/home.ts), and what a browser says of a broken one. */
export const EMAIL = 4403;
export const NO_ROOM = 4404;
export const MANY = 4429;
export const AWAY = 4503;
export const BROKEN = 1006;

/** One end of a socket, as this page uses it. */
export interface Line {
  send(frame: Bytes): void;
  close(): void;
}
export interface Hears {
  text(text: string): void;
  frame(frame: Uint8Array): void;
  closed(code: number): void;
}

/** Who is signed in to the hub; else why nobody is, or `offline` when the hub did not answer. */
export type Who = { email: string } | 'sign-in' | 'not-ready' | 'offline';

/** What both parts of the page take from their browser. */
export interface Browser {
  /** The hub's own address: its host, with no port. */
  host: string;
  signedIn(): Promise<Who>;
  /** Opens the socket of a room of this hub. */
  open(room: string, hears: Hears): Line;
  /** Whether this browser has X25519, which the channel needs. */
  canTalk(): Promise<boolean>;
  now(): number;
  /** Does `work` after `ms`, unless what it gives back is called first. */
  later(ms: number, work: () => void): () => void;
}

/** What is done as the channel stands, at each word of the computer, and once the connection ended: `code` is the
 * socket's, undefined when this page ended it for what it heard. */
export interface Turns {
  up(): Promise<void>;
  heard(message: ToDevice): void | Promise<void>;
  gone(code: number | undefined): void;
}

export class Connection {
  /** The hash of the channel's handshake, base64url; empty before the channel stands. */
  h = '';
  readonly #browser: Pick<Browser, 'host' | 'open' | 'later'>;
  readonly #room: string;
  readonly #key: string;
  readonly #turns: Turns;
  #line: Line | undefined;
  #finish: ((answer: Uint8Array) => Promise<Channel>) | undefined;
  #channel: Channel | undefined;
  #over = false;
  /** What was heard, one after the other: a last word is read before the close that follows it. */
  #turn: Promise<void> = Promise.resolve();
  #noLimit = (): void => undefined;

  /** `room` and `key` are the computer's on this hub, base64url. */
  constructor(
    browser: Pick<Browser, 'host' | 'open' | 'later'>,
    { room, key }: { room: string; key: string },
    turns: Turns,
  ) {
    this.#browser = browser;
    this.#room = room;
    this.#key = key;
    this.#turns = turns;
  }

  get over(): boolean {
    return this.#over;
  }

  /** Opens the socket. The first step's time runs until `inTime`. */
  open(): void {
    if (this.#over) return;
    this.limit();
    this.#line = this.#browser.open(this.#room, {
      text: (text) => void this.take(() => this.#joined(text)),
      frame: (frame) => void this.take(() => this.#heard(frame)),
      closed: (code) => void this.take(() => this.#ended(code)),
    });
  }

  /** Does one thing of the connection after the ones before it, while it stands. Whatever fails ends it and says nothing
   * to the other end: a frame changed on its way, an answer out of its place. */
  take(work: () => void | Promise<void>): Promise<void> {
    this.#turn = this.#turn.then(async () => {
      if (this.#over) return;
      try {
        await work();
      } catch {
        this.#ended(undefined);
      }
    });
    return this.#turn;
  }

  /** Gives the connection its time for the step it is at, and takes that limit away. */
  limit(): void {
    this.#noLimit();
    this.#noLimit = this.#browser.later(STEP_MS, () => this.#ended(BROKEN));
  }
  inTime(): void {
    this.#noLimit();
  }

  async say(message: FromDevice): Promise<void> {
    if (this.#channel === undefined) return;
    const frame = await this.#channel.seal(said(message));
    if (!this.#over) this.#line?.send(frame);
  }

  /** Ends it, for a reason of the page's own: nothing more is said or heard. */
  close(): void {
    if (this.#over) return;
    this.#over = true;
    this.#noLimit();
    this.#line?.close();
  }

  #ended(code: number | undefined): void {
    if (this.#over) return;
    this.close();
    this.#turns.gone(code);
  }

  /** The hub's one word: the computer's end is there too. */
  async #joined(text: string): Promise<void> {
    const key = fromBase64url(this.#key);
    if (this.#finish !== undefined || key === undefined) throw new Error('out of its place');
    if ((JSON.parse(text) as { joined?: unknown } | null)?.joined !== true) throw new Error('not that word');
    const { message, finish } = await startChannel(homePrologue(this.#browser.host, this.#room), key);
    this.#finish = finish;
    if (!this.#over) this.#line?.send(message);
  }

  async #heard(frame: Uint8Array): Promise<void> {
    if (this.#channel === undefined) {
      if (this.#finish === undefined) throw new Error('out of its place');
      this.#channel = await this.#finish(frame);
      this.h = toBase64url(this.#channel.h);
      if (!this.#over) await this.#turns.up();
      return;
    }
    const message = toDevice(await this.#channel.open(frame));
    if (this.#over) return;
    if (message === undefined) throw new Error('not a word of the computer');
    await this.#turns.heard(message);
  }
}
