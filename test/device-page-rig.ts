// What test/device-page.test.ts runs the page of a device in (broker/page/talk.ts), and test/device-visit-rig.ts the page
// of one that was added: a browser of the test's own, whose clock moves when a test moves it, and the relay's end of
// each connection, played with the relay's own channel (src/relay/noise.ts) and words (device-talk.ts).
import assert from 'node:assert/strict';
import type { Browser, Hears, Who } from '../broker/page/connection.ts';
import type { Home } from '../broker/page/kept.ts';
import type { MadePasskey, NewPasskey } from '../broker/page/passkey.ts';
import { KEPT, type Shown, Talk } from '../broker/page/talk.ts';
import { type Bytes, toBase64url } from '../extension/src/bytes.ts';
import {
  deviceCode,
  helloHolds,
  type Invite,
  inviteLink,
  knockHolds,
  newSalt,
  newSecret,
  shownCode,
} from '../extension/src/device-knock.ts';
import { type FromDevice, fromDevice, said, type ToDevice } from '../src/relay/device-talk.ts';
import { answerChannel, type Channel, homePrologue, newKeyPair } from '../src/relay/noise.ts';

export const HOST = 'tabrika.example.com';
const NOW = Date.parse('2026-12-21T12:00:00Z');
export const UNTIL = '2026-12-21T12:05:00.000Z';
export const TEST = { timeout: 20_000 };

/** The computer's key on this hub. */
export const own = await newKeyPair();
export const invite: Invite = {
  host: HOST,
  room: toBase64url(crypto.getRandomValues(new Uint8Array(16))),
  key: toBase64url(own.key),
  secret: newSecret(),
};
export const PART = new URL(inviteLink(invite, 'Work')).hash.slice(1);

/** What waits for its first answer: a value that comes before it is asked for is kept. */
class Inbox<T> {
  readonly #kept: T[] = [];
  readonly #asked: ((value: T) => void)[] = [];
  put(value: T): void {
    const next = this.#asked.shift();
    if (next === undefined) this.#kept.push(value);
    else next(value);
  }
  take(): Promise<T> {
    const [first] = this.#kept.splice(0, 1);
    return first === undefined ? new Promise((done) => this.#asked.push(done)) : Promise.resolve(first);
  }
  get size(): number {
    return this.#kept.length;
  }
}

/** The relay's end of one connection of the page. */
export class RelayEnd {
  readonly frames = new Inbox<Bytes>();
  readonly room: string;
  readonly hears: Hears;
  closed = false;
  channel: Channel | undefined;
  constructor(room: string, hears: Hears) {
    this.room = room;
    this.hears = hears;
  }
  get h(): string {
    return toBase64url(this.channel?.h ?? new Uint8Array(0));
  }
  /** The relay's end is there, and answers the page's first message. */
  async shake(): Promise<void> {
    this.hears.text('{"joined":true}');
    const { message, channel } = await answerChannel(homePrologue(HOST, this.room), own, await this.frames.take());
    this.channel = channel;
    this.hears.frame(message);
  }
  async hear(): Promise<FromDevice | undefined> {
    const frame = await this.frames.take();
    return this.channel === undefined ? undefined : fromDevice(await this.channel.open(frame));
  }
  async sealed(message: ToDevice | { t: string }): Promise<Bytes> {
    if (this.channel === undefined) throw new Error('no channel');
    return this.channel.seal(said(message as ToDevice));
  }
  async say(message: ToDevice | { t: string }): Promise<void> {
    this.hears.frame(await this.sealed(message));
  }
  /** Up to the page's first word, which holds, and the answer that the invite stands. */
  async open(): Promise<void> {
    await this.shake();
    const hello = await this.hear();
    assert.equal(hello?.t, 'hello');
    assert.equal(await helloHolds(invite, this.h, hello?.proof), true);
    await this.say({ t: 'ready', until: UNTIL });
  }
  async knock(): Promise<Extract<FromDevice, { t: 'knock' }>> {
    const knock = await this.hear();
    assert.ok(knock?.t === 'knock');
    const { proof, t: _t, ...facts } = knock;
    assert.equal(await knockHolds(invite, this.h, facts, proof), true);
    return knock;
  }
  async code(): Promise<string> {
    const salt = toBase64url(newSalt());
    await this.say({ t: 'code', salt });
    return shownCode(await deviceCode(this.h, salt));
  }
}

export const UP = 0x01;
export const VERIFIED = 0x04;
export const SHARED = 0x08;

/** A passkey as a browser gives it, with a real key of its own. */
export async function passkey(flags = UP | VERIFIED, curve = 'P-256', alg = -7): Promise<MadePasskey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, true, ['sign', 'verify']);
  const key = await crypto.subtle.exportKey('spki', pair.publicKey);
  const data = new Uint8Array(37);
  data[32] = flags;
  return {
    rawId: crypto.getRandomValues(new Uint8Array(20)).buffer,
    response: { getPublicKey: () => key, getPublicKeyAlgorithm: () => alg, getAuthenticatorData: () => data.buffer },
  };
}

type Answer = MadePasskey | null | Error;

export const named = (name: string): Error => Object.assign(new Error(name), { name });

/** A tab of the test's own, for either half of the page: its clock moves when a test moves it, the relay's end of each of
 * its sockets waits in `lines`, and what the page draws is kept. */
export class Tab<Drawn> {
  readonly lines = new Inbox<RelayEnd>();
  readonly drawn: Drawn[] = [];
  opened = 0;
  now = NOW;
  who: Who = { email: 'ana@example.com' };
  #timers: { at: number; work: () => void }[] = [];
  #waiting: { when: (drawn: Drawn) => boolean; done: (drawn: Drawn) => void }[] = [];

  /** What the page takes from its browser, but the passkeys and what is kept. */
  browser(canTalk = true): Browser {
    return {
      host: HOST,
      signedIn: async () => this.who,
      open: (room, hears) => {
        this.opened += 1;
        const end = new RelayEnd(room, hears);
        this.lines.put(end);
        return { send: (frame) => end.frames.put(frame), close: () => (end.closed = true) };
      },
      canTalk: async () => canTalk,
      now: () => this.now,
      later: (ms, work) => {
        const timer = { at: this.now + ms, work };
        this.#timers.push(timer);
        return () => {
          this.#timers = this.#timers.filter((each) => each !== timer);
        };
      },
    };
  }

  readonly draw = (drawn: Drawn): void => {
    this.drawn.push(drawn);
    for (const each of this.#waiting) if (each.when(drawn)) each.done(drawn);
    this.#waiting = this.#waiting.filter(({ when }) => !when(drawn));
  };

  get shown(): Drawn {
    const last = this.drawn.at(-1);
    if (last === undefined) throw new Error('nothing drawn');
    return last;
  }

  /** The page as it is once it is like this. */
  until(when: (drawn: Drawn) => boolean): Promise<Drawn> {
    const last = this.drawn.at(-1);
    if (last !== undefined && when(last)) return Promise.resolve(last);
    return new Promise((done) => this.#waiting.push({ when, done }));
  }

  /** Moves the clock, and runs what was due by then, in its order. */
  pass(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      const [next] = this.#timers.filter(({ at }) => at <= until).sort((a, b) => a.at - b.at);
      if (next === undefined) break;
      this.#timers = this.#timers.filter((each) => each !== next);
      this.now = Math.max(this.now, next.at);
      next.work();
    }
    this.now = until;
  }

  /** The next connection, after its wait. */
  async again(ms = 1_000): Promise<RelayEnd> {
    this.pass(ms);
    return this.lines.take();
  }
}

/** The page of a device being added, in a browser of the test's own. */
export class Page extends Tab<Shown> {
  readonly kept = new Map<string, string>([[KEPT, PART]]);
  readonly asks: NewPasskey[] = [];
  /** Where the page kept the computer, once it was added. */
  readonly homes: Home[] = [];
  readonly talk: Talk;
  /** What the browser answers the next ask for a passkey with. */
  answer: () => Answer | Promise<Answer> = () => passkey();

  constructor(can: { passkeys?: boolean; talk?: boolean } = {}) {
    super();
    this.talk = new Talk(
      {
        ...this.browser(can.talk !== false),
        passkeys:
          can.passkeys === false
            ? undefined
            : {
                create: async (ask) => {
                  this.asks.push(ask);
                  const answer = await this.answer();
                  if (answer instanceof Error) throw answer;
                  return answer;
                },
              },
        kept: { getItem: (key) => this.kept.get(key) ?? null, removeItem: (key) => void this.kept.delete(key) },
        added: (home) => this.homes.push(home),
      },
      this.draw,
    );
  }

  at = (step: Shown['step']['at']): Promise<Shown> => this.until((shown) => shown.step.at === step);
  link = (link: Shown['link']): Promise<Shown> => this.until((shown) => shown.link === link);

  /** Up to the name and the button, on a first connection. */
  async ready(): Promise<RelayEnd> {
    void this.talk.start();
    const end = await this.lines.take();
    await end.open();
    await this.at('name');
    return end;
  }

  /** Up to the code on the page. */
  async coded(): Promise<{ end: RelayEnd; code: string; credential: string }> {
    const end = await this.ready();
    void this.talk.create('iPhone');
    const { credential } = await end.knock();
    const code = await end.code();
    await this.at('code');
    return { end, code, credential };
  }
}

/** How many of the page's seals, signatures and digests are under way: they run on other threads, so no count of turns
 * says that they ended. */
let sealing = 0;
const subtle = Object.getPrototypeOf(crypto.subtle) as Record<string, (...given: unknown[]) => Promise<unknown>>;
for (const name of ['decrypt', 'deriveBits', 'deriveKey', 'digest', 'encrypt', 'importKey', 'sign', 'verify']) {
  const real = subtle[name];
  if (real === undefined) throw new Error(`no ${name}`);
  subtle[name] = function (this: SubtleCrypto, ...given) {
    sealing += 1;
    return real.apply(this, given).finally(() => {
      sealing -= 1;
    });
  };
}

/** Whatever the page still does by itself is done: its own steps are promises and what `sealing` counts, and no timer.
 * A test that says "nothing was sent" is worth what this waits for. */
export const settled = async (): Promise<void> => {
  for (let quiet = 0; quiet < 5; quiet = sealing === 0 ? quiet + 1 : 0) await new Promise((done) => setImmediate(done));
};

export const stoppedFor = ({ step }: Shown): string => (step.at === 'stopped' ? step.why : step.at);
