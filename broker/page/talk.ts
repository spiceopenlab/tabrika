// How a phone, or another browser, is added to a hub (0.21.0): what its page says to the person's computer, and in what
// order. The page is served by the hub and opened by the invite's link; everything it says to the computer is sealed
// (src/relay/noise.ts), so the hub passes it and cannot read it. The order is what this file is for: who is signed in,
// the socket, the channel, "I hold the invite", and only then the passkey, so that none is made for an invite that is
// over; then the ask to be added, the code both screens show, and the end. A connection that is lost is made again, with
// the same passkey: this page makes one for an invite, and never a second. It draws nothing: the socket, the clock, the
// passkeys and what the tab keeps are given to it, so Node runs every rule (test/device-page.test.ts).
import type { Bytes } from '../../extension/src/bytes.ts';
import {
  type DeviceFacts,
  deviceCode,
  goodName,
  helloProof,
  INVITE_MS,
  type Invite,
  knockProof,
  passkeyChallenge,
  readInvite,
  shownCode,
} from '../../extension/src/device-knock.ts';
import type { OverWhy, ToDevice } from '../../src/relay/device-talk.ts';
import { AWAY, BROKEN, type Browser, Connection, EMAIL, MANY, NO_ROOM } from './connection.ts';
import type { Home } from './kept.ts';
import { type MadePasskey, type NewPasskey, type PasskeyFacts, passkeyFacts, passkeyOptions } from './passkey.ts';

/** Where the tab keeps the part of the link after its `#`: add.ts, which imports nothing, writes it under this name. */
export const KEPT = 'tabrika-invite';

/** The page was opened after the invite was made, so by then the invite is over, whatever the phone's clock says. */
const GRACE_MS = 10_000;
/** The waits before each new try, the last one for every later try; and the one while the computer is away. */
const AGAIN_MS = [1_000, 2_000, 4_000, 8_000];
const AWAY_MS = 5_000;
/** The connections the other end may end before it gave its answer. The second one is no accident. */
const TURNED_AWAY = 2;
/** The longest name of a hub and the longest email shown. */
const HUB_MAX = 40;
const EMAIL_MAX = 254;

/** All this part of the page takes from its browser. */
export interface World extends Browser {
  /** Undefined in a browser that makes no passkey. */
  passkeys: { create(ask: NewPasskey): Promise<MadePasskey | null> } | undefined;
  kept: { getItem(key: string): string | null; removeItem(key: string): void };
  /** Keeps where the computer is, once it added this device. */
  added(home: Home): void;
}

/** Why this device was not added, or not surely. `no-invite`: the tab holds no part of a link; `old-browser`: no X25519;
 * `email`: the devices of this computer use another; `many`: the hub holds too many sockets of this computer;
 * `refused`: the computer does not take this invite; `look`: the code was shown, and how it ended was never heard;
 * `unverified`: the passkey was made with no face, finger or code; `other-key`: a passkey of a kind Tabrika does not
 * take; the rest is what the relay says of an invite that is over. */
export type Stop =
  | 'no-invite'
  | 'no-passkey'
  | 'old-browser'
  | 'sign-in'
  | 'not-ready'
  | 'email'
  | 'many'
  | 'refused'
  | 'look'
  | 'unverified'
  | 'other-key'
  | OverWhy;

/** The ways to stop that the person may undo with this very link: the tab keeps it. */
const KEEPS: readonly Stop[] = ['sign-in', 'email', 'many'];

/** Why no passkey was made at the last click: the person stopped it, or the device has no lock to check them with. */
export type NotMade = 'cancelled' | 'no-lock';

/** Where the page is. `made`: a passkey was made that nothing uses. */
export type Step =
  | { at: 'opening' }
  | { at: 'name'; note?: NotMade }
  | { at: 'making' }
  | { at: 'asking' }
  | { at: 'code'; code: string; again: boolean }
  | { at: 'added' }
  | { at: 'stopped'; why: Stop; made: boolean };

/** All the page draws from. `link`: whether the computer is heard now; `until`: when the invite ends, ISO 8601. */
export interface Shown {
  step: Step;
  link: 'up' | 'lost' | 'away';
  hub: string;
  host: string;
  name: string;
  email?: string;
  until?: string;
}

/** What the page's connection waits for: the channel, the answer to the first word, the person, the answer to the ask,
 * the end. */
type Stage = 'channel' | 'ready' | 'person' | 'code' | 'end';

export class Talk {
  readonly #world: World;
  readonly #draw: (shown: Shown) => void;
  #invite: Invite | undefined;
  #step: Step = { at: 'opening' };
  #link: Shown['link'] = 'up';
  #hub: string;
  #name = '';
  #email: string | undefined;
  #until: string | undefined;
  #connection: Connection | undefined;
  #stage: Stage = 'channel';
  #challenge: Bytes | undefined;
  #passkey: PasskeyFacts | undefined;
  /** A passkey was made: whatever comes next, this page makes no other. */
  #made = false;
  #ask: AbortController | undefined;
  /** A code was shown, so the person may have typed it. */
  #coded = false;
  #turnedAway = 0;
  #tries = 0;
  #over = false;
  #endsAt = 0;
  #noEnd = (): void => undefined;
  #noRetry: (() => void) | undefined;

  constructor(world: World, draw: (shown: Shown) => void) {
    this.#world = world;
    this.#draw = draw;
    this.#hub = world.host;
  }

  // ---- what the page does ------------------------------------------------------------------------------------------

  /** Reads the invite this tab keeps, sees that this browser can do its part, and opens the first connection. */
  async start(): Promise<void> {
    const read = readInvite(this.#world.host, this.#read());
    if (read === undefined) return this.#stop('no-invite');
    this.#invite = read.invite;
    if (read.name !== undefined) this.#hub = [...read.name].slice(0, HUB_MAX).join('');
    if (this.#world.passkeys === undefined) return this.#stop('no-passkey');
    this.#show();
    if (!(await this.#world.canTalk())) return this.#stop('old-browser');
    this.#endsAt = this.#world.now() + INVITE_MS + GRACE_MS;
    this.#noEnd = this.#world.later(INVITE_MS + GRACE_MS, () => this.#ended());
    await this.#connect();
  }

  /** The person's click: makes the one passkey, under the name they gave. The browser is asked before anything else
   * happens, since some ask for a passkey only in the click itself. */
  async create(name: string): Promise<void> {
    const challenge = this.#challenge;
    const passkeys = this.#world.passkeys;
    if (this.#step.at !== 'name' || this.#made || this.#over || !goodName(name)) return;
    if (passkeys === undefined || challenge === undefined || this.#invite === undefined) return;
    this.#name = name;
    this.#step = { at: 'making' };
    this.#ask = new AbortController();
    const publicKey = passkeyOptions(this.#invite, this.#hub, challenge, this.#world.now());
    let made: MadePasskey | null;
    try {
      const making = passkeys.create({ publicKey, signal: this.#ask.signal });
      this.#show();
      made = await making;
    } catch (error) {
      return this.#notMade(error);
    }
    if (made === null) return this.#notMade(undefined);
    await this.#haveMade(made);
  }

  /** The person's click after the hub said it had too many sockets of this computer. */
  async again(): Promise<void> {
    if (this.#step.at !== 'stopped' || this.#step.why !== 'many') return;
    this.#step = this.#made ? { at: 'asking' } : { at: 'opening' };
    this.#show();
    await this.#connect();
  }

  /** The page is looked at again, or the network is back: a wait is over at once. A phone that slept may have slept
   * through the invite's end, and through the timer that says so. */
  async wake(): Promise<void> {
    if (this.#over || this.#endsAt === 0) return;
    if (this.#world.now() >= this.#endsAt) return this.#ended();
    if (this.#noRetry === undefined) return;
    this.#noRetry();
    await this.#connect();
  }

  // ---- the passkey -------------------------------------------------------------------------------------------------

  #notMade(error: unknown): void {
    if (this.#over) return;
    const { name } = (error ?? {}) as { name?: unknown };
    if (name === 'NotSupportedError' || name === 'SecurityError') {
      this.#stop('no-passkey');
      return;
    }
    this.#step = { at: 'name', note: name === 'ConstraintError' ? 'no-lock' : 'cancelled' };
    this.#show();
  }

  async #haveMade(made: MadePasskey): Promise<void> {
    this.#made = true;
    // a page opened again would have the link and not the passkey, and would make a second one
    this.#forget();
    if (this.#over) {
      if (this.#step.at === 'stopped') this.#step = { ...this.#step, made: true };
      return this.#show();
    }
    const facts = await passkeyFacts(made).catch(() => 'other-key' as const);
    if (this.#over) return;
    if (typeof facts === 'string') return this.#stop(facts);
    this.#passkey = facts;
    this.#step = { at: 'asking' };
    this.#show();
    const own = this.#connection;
    if (own !== undefined) await own.take(() => this.#knock(own));
  }

  // ---- a connection ------------------------------------------------------------------------------------------------

  async #connect(): Promise<void> {
    this.#noRetry = undefined;
    const invite = this.#invite;
    if (invite === undefined) return;
    const own: Connection = new Connection(this.#world, invite, {
      up: async () => {
        this.#stage = 'ready';
        await own.say({ t: 'hello', proof: await helloProof(invite, own.h) });
      },
      heard: (message) => this.#heard(own, message),
      gone: (code) => this.#closed(code),
    });
    this.#connection = own;
    this.#stage = 'channel';
    this.#challenge = undefined;
    const who = await this.#world.signedIn().catch(() => 'offline' as const);
    if (own.over) return;
    if (who === 'offline') return this.#retry('lost');
    // signed out after the passkey was made, the tab has no link left to come back with
    if (who === 'sign-in' && this.#made) return this.#gone();
    if (typeof who === 'string') return this.#stop(who);
    this.#email = who.email.slice(0, EMAIL_MAX);
    own.open();
    this.#show();
  }

  #heard(own: Connection, message: ToDevice): void | Promise<void> {
    if (message.t === 'over') return this.#stop(message.why);
    if (message.t === 'ready' && this.#stage === 'ready') return this.#ready(own, message.until);
    if (message.t === 'code' && this.#stage === 'code') return this.#code(own, message.salt);
    if (message.t === 'added' && this.#stage === 'end') return this.#added();
    throw new Error('not a word of this place');
  }

  /** The invite stands: a passkey may be made, or the one made already asks. */
  async #ready(own: Connection, until: string): Promise<void> {
    const challenge = await passkeyChallenge(own.h);
    if (own.over) return;
    own.inTime();
    this.#challenge = challenge;
    this.#stage = 'person';
    this.#until = until;
    this.#link = 'up';
    this.#tries = 0;
    if (this.#step.at === 'opening') this.#step = { at: 'name' };
    this.#show();
    await this.#knock(own);
  }

  /** Asks to be added, once a connection, when there is a passkey and the computer took the first word. */
  async #knock(own: Connection): Promise<void> {
    if (this.#passkey === undefined || this.#stage !== 'person' || this.#invite === undefined) return;
    this.#stage = 'code';
    own.limit();
    const facts: DeviceFacts = { ...this.#passkey, name: this.#name };
    await own.say({ t: 'knock', ...facts, proof: await knockProof(this.#invite, own.h, facts) });
  }

  async #code(own: Connection, salt: string): Promise<void> {
    const code = shownCode(await deviceCode(own.h, salt));
    if (own.over) return;
    own.inTime();
    this.#stage = 'end';
    this.#step = { at: 'code', code, again: this.#coded };
    this.#coded = true;
    this.#turnedAway = 0;
    this.#show();
  }

  #added(): void {
    const { room, key } = this.#invite ?? {};
    const credential = this.#passkey?.credential;
    if (room !== undefined && key !== undefined && credential !== undefined)
      this.#world.added({ room, key, credential });
    this.#step = { at: 'added' };
    this.#finish();
  }

  // ---- how it ends, or goes on -------------------------------------------------------------------------------------

  /** A connection ended: `code` is the socket's, undefined when this page ended it for what it heard. */
  #closed(code: number | undefined): void {
    this.#drop();
    // a broken line tells nothing; one that was closed before the answer it owed was this device being turned away
    const owed = this.#stage !== 'person' && this.#stage !== 'end';
    if (code === undefined || (owed && code !== BROKEN && code !== AWAY)) this.#turnedAway += 1;
    if (code === EMAIL) this.#stop('email');
    else if (code === MANY) this.#stop('many');
    else if (code === NO_ROOM || this.#turnedAway >= TURNED_AWAY) this.#gone();
    else this.#retry(code === AWAY ? 'away' : 'lost');
  }

  /** The computer takes this invite no more. Once a code was shown, only the computer knows how it ended. */
  #gone(): void {
    this.#stop(this.#coded ? 'look' : 'refused');
  }

  /** The invite's time is over, and the computer never said so. */
  #ended(): void {
    if (!this.#over) this.#stop(this.#coded ? 'look' : 'late');
  }

  #drop(): void {
    this.#connection?.close();
    this.#connection = undefined;
    this.#challenge = undefined;
  }

  #retry(link: 'lost' | 'away'): void {
    this.#drop();
    this.#link = link;
    const wait = link === 'away' ? AWAY_MS : (AGAIN_MS[Math.min(this.#tries, AGAIN_MS.length - 1)] ?? AWAY_MS);
    this.#tries += 1;
    this.#noRetry = this.#world.later(wait, () => void this.#connect());
    this.#show();
  }

  #stop(why: Stop): void {
    this.#step = { at: 'stopped', why, made: this.#made };
    if (why === 'many')
      this.#show(); // the one the page itself goes on from
    else this.#finish(KEEPS.includes(why));
  }

  /** Nothing more is said or tried, and the tab keeps nothing of the link unless the person may use it again. */
  #finish(keep = false): void {
    this.#over = true;
    if (!keep) this.#forget();
    this.#ask?.abort();
    this.#noEnd();
    this.#noRetry?.();
    this.#drop();
    this.#link = 'up';
    this.#show();
  }

  // ---- what the tab keeps, and what is drawn -----------------------------------------------------------------------

  #read(): string {
    try {
      return this.#world.kept.getItem(KEPT) ?? '';
    } catch {
      return ''; // a browser that keeps nothing for this page
    }
  }

  #forget(): void {
    try {
      this.#world.kept.removeItem(KEPT);
    } catch {}
  }

  #show(): void {
    this.#draw({
      step: this.#step,
      link: this.#link,
      hub: this.#hub,
      host: this.#world.host,
      name: this.#name,
      ...(this.#email === undefined ? {} : { email: this.#email }),
      ...(this.#until === undefined ? {} : { until: this.#until }),
    });
  }
}
