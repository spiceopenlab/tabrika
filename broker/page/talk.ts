// How a phone, or another browser, is added to a hub (0.21.0): what its page says to the person's computer, and in what
// order. The page is served by the hub and opened by the invite's link; everything it says to the computer is sealed
// (src/relay/noise.ts), so the hub passes it and cannot read it. The order is what this file is for: who is signed in,
// the socket, the channel, "I hold the invite", and only then the passkey, so that none is made for an invite that is
// over; then the ask to be added, the code both screens show, and the end. A connection that is lost is made again, with
// the same passkey: this page makes one for an invite, and never a second. It draws nothing: the socket, the clock, the
// passkeys and what the tab keeps are given to it, so Node runs every rule (test/device-page.test.ts).
import { type Bytes, fromBase64url, joined, toBase64url } from '../../extension/src/bytes.ts';
import {
  type DeviceFacts,
  deviceCode,
  ES256,
  goodKey,
  goodName,
  helloProof,
  INVITE_MS,
  type Invite,
  isCredential,
  knockProof,
  passkeyChallenge,
  RS256,
  readInvite,
  shownCode,
} from '../../extension/src/device-knock.ts';
import { type FromDevice, type OverWhy, said, toDevice } from '../../src/relay/device-talk.ts';
import { type Channel, homePrologue, startChannel } from '../../src/relay/noise.ts';

/** Where the tab keeps the part of the link after its `#`: add.ts, which imports nothing, writes it under this name. */
export const KEPT = 'tabrika-invite';

/** How long a step of a connection may take: the channel and its first word, then the answer to the ask. */
const STEP_MS = 20_000;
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

/** What a hub says as it closes a device's socket (broker/src/home.ts), and what a browser says of a broken one. */
const EMAIL = 4403;
const NO_ROOM = 4404;
const MANY = 4429;
const AWAY = 4503;
const BROKEN = 1006;

/** One end of a connection: a WebSocket, as this page uses it. */
export interface Line {
  send(frame: Bytes): void;
  close(): void;
}
export interface Hears {
  text(text: string): void;
  frame(frame: Uint8Array): void;
  closed(code: number): void;
}

/** What a browser made as a passkey, as far as this page reads it. */
export interface MadePasskey {
  rawId: ArrayBuffer;
  response: {
    getPublicKey(): ArrayBuffer | null;
    getPublicKeyAlgorithm(): number;
    getAuthenticatorData(): ArrayBuffer;
  };
}

/** What is asked of the browser for a passkey. `signal` takes the ask back when the invite is over. */
export interface PasskeyAsk {
  publicKey: PublicKeyCredentialCreationOptions;
  signal: AbortSignal;
}

/** Who is signed in to the hub; else why nobody is, or `offline` when the hub did not answer. */
export type Who = { email: string } | 'sign-in' | 'not-ready' | 'offline';

/** All this page takes from its browser. */
export interface World {
  /** The hub's own address: its host, with no port. */
  host: string;
  signedIn(): Promise<Who>;
  /** Opens the socket of a room of this hub. */
  open(room: string, hears: Hears): Line;
  /** Undefined in a browser that makes no passkey. */
  passkeys: { create(ask: PasskeyAsk): Promise<MadePasskey | null> } | undefined;
  /** Whether this browser has X25519, which the channel needs. */
  canTalk(): Promise<boolean>;
  kept: { getItem(key: string): string | null; removeItem(key: string): void };
  now(): number;
  /** Does `work` after `ms`, unless what it gives back is called first. */
  later(ms: number, work: () => void): () => void;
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

type PasskeyFacts = Omit<DeviceFacts, 'name'>;

/** One connection. `stage` is what it waits for: the hub's word that the computer is there, the channel, the answer to
 * the first word, the person, the answer to the ask, the end. */
interface Connection {
  line?: Line;
  stage: 'joined' | 'channel' | 'ready' | 'person' | 'code' | 'end';
  finish?: (answer: Uint8Array) => Promise<Channel>;
  channel?: Channel;
  h: string;
  challenge?: Bytes;
  /** What was heard, one after the other: a last word is read before the close that follows it. */
  turn: Promise<void>;
  /** Takes the time limit of its step away. */
  inTime: () => void;
}

/** The flags of a passkey's authenticator data (WebAuthn, 6.1): the person was checked; it may be on other devices. */
const FLAGS_AT = 32;
const VERIFIED = 0x04;
const SHARED = 0x08;

const day = (now: number): string =>
  new Date(now).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** What is asked of the browser: a passkey this device keeps and checks its person for, tied to this channel. */
export function passkeyOptions(
  invite: Invite,
  hub: string,
  challenge: Bytes,
  now: number,
): PublicKeyCredentialCreationOptions {
  const [room, key] = [fromBase64url(invite.room), fromBase64url(invite.key)];
  if (room === undefined || key === undefined) throw new Error('not an invite');
  const name = `${hub}, ${day(now)}`;
  return {
    rp: { id: invite.host, name: 'Tabrika' },
    // the 16 random bytes keep a second device of the same person from writing over the first one's passkey
    user: { id: joined(room, key, crypto.getRandomValues(new Uint8Array(16))), name, displayName: name },
    challenge,
    pubKeyCredParams: [
      { type: 'public-key', alg: ES256 },
      { type: 'public-key', alg: RS256 },
    ],
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
  };
}

/** What the computer needs of a passkey, or why it is not one this page may use. */
async function passkeyFacts({ rawId, response }: MadePasskey): Promise<PasskeyFacts | 'unverified' | 'other-key'> {
  const flags = new Uint8Array(response.getAuthenticatorData())[FLAGS_AT] ?? 0;
  if ((flags & VERIFIED) === 0) return 'unverified';
  const credential = toBase64url(new Uint8Array(rawId));
  const [alg, der] = [response.getPublicKeyAlgorithm(), response.getPublicKey()];
  const key = der === null ? '' : toBase64url(new Uint8Array(der));
  if (!isCredential(credential) || !(await goodKey(alg, key))) return 'other-key';
  return { credential, alg, key, shared: (flags & SHARED) !== 0 };
}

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
    const challenge = this.#connection?.challenge;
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
    if (own !== undefined) await this.#take(own, () => this.#knock(own));
  }

  // ---- a connection ------------------------------------------------------------------------------------------------

  async #connect(): Promise<void> {
    this.#noRetry = undefined;
    const own: Connection = { stage: 'joined', h: '', turn: Promise.resolve(), inTime: () => undefined };
    this.#connection = own;
    const who = await this.#world.signedIn().catch(() => 'offline' as const);
    if (this.#connection !== own || this.#invite === undefined) return;
    if (who === 'offline') return this.#retry('lost');
    // signed out after the passkey was made, the tab has no link left to come back with
    if (who === 'sign-in' && this.#made) return this.#gone();
    if (typeof who === 'string') return this.#stop(who);
    this.#email = who.email.slice(0, EMAIL_MAX);
    this.#limit(own);
    own.line = this.#world.open(this.#invite.room, {
      text: (text) => void this.#take(own, () => this.#joined(own, text)),
      frame: (frame) => void this.#take(own, () => this.#heard(own, frame)),
      closed: (code) => void this.#take(own, () => this.#closed(own, code)),
    });
    this.#show();
  }

  /** Does one thing of a connection after the ones before it, while it is still the page's. Whatever fails ends the
   * connection and says nothing to the other end: a frame changed on its way, an answer out of its place. */
  #take(own: Connection, work: () => void | Promise<void>): Promise<void> {
    own.turn = own.turn.then(async () => {
      if (this.#connection !== own) return;
      try {
        await work();
      } catch {
        if (this.#connection !== own) return;
        own.line?.close();
        this.#closed(own, undefined);
      }
    });
    return own.turn;
  }

  /** Gives a connection its time for the step it is at. */
  #limit(own: Connection): void {
    own.inTime();
    own.inTime = this.#world.later(STEP_MS, () => {
      if (this.#connection !== own) return;
      own.line?.close();
      this.#closed(own, BROKEN);
    });
  }

  /** The hub's one word: the computer's end is there too. */
  async #joined(own: Connection, text: string): Promise<void> {
    const invite = this.#invite;
    const relay = fromBase64url(invite?.key);
    if (own.stage !== 'joined' || invite === undefined || relay === undefined) throw new Error('out of its place');
    if ((JSON.parse(text) as { joined?: unknown } | null)?.joined !== true) throw new Error('not that word');
    own.stage = 'channel';
    const { message, finish } = await startChannel(homePrologue(invite.host, invite.room), relay);
    own.finish = finish;
    this.#send(own, message);
  }

  #send(own: Connection, frame: Bytes): void {
    if (this.#connection === own) own.line?.send(frame);
  }

  async #say(own: Connection, message: FromDevice): Promise<void> {
    if (own.channel !== undefined) this.#send(own, await own.channel.seal(said(message)));
  }

  async #heard(own: Connection, frame: Uint8Array): Promise<void> {
    if (this.#invite === undefined) return;
    if (own.channel === undefined) {
      if (own.finish === undefined) throw new Error('out of its place');
      own.channel = await own.finish(frame);
      own.h = toBase64url(own.channel.h);
      own.stage = 'ready';
      return this.#say(own, { t: 'hello', proof: await helloProof(this.#invite, own.h) });
    }
    const message = toDevice(await own.channel.open(frame));
    if (this.#connection !== own) return;
    if (message?.t === 'over') return this.#stop(message.why);
    if (message?.t === 'ready' && own.stage === 'ready') return this.#ready(own, message.until);
    if (message?.t === 'code' && own.stage === 'code') return this.#code(own, message.salt);
    if (message?.t === 'added' && own.stage === 'end') return this.#added();
    throw new Error('not a word of this place');
  }

  /** The invite stands: a passkey may be made, or the one made already asks. */
  async #ready(own: Connection, until: string): Promise<void> {
    own.challenge = await passkeyChallenge(own.h);
    if (this.#connection !== own) return;
    own.inTime();
    own.stage = 'person';
    this.#until = until;
    this.#link = 'up';
    this.#tries = 0;
    if (this.#step.at === 'opening') this.#step = { at: 'name' };
    this.#show();
    await this.#knock(own);
  }

  /** Asks to be added, once a connection, when there is a passkey and the computer took the first word. */
  async #knock(own: Connection): Promise<void> {
    if (this.#passkey === undefined || own.stage !== 'person' || this.#invite === undefined) return;
    own.stage = 'code';
    this.#limit(own);
    const facts: DeviceFacts = { ...this.#passkey, name: this.#name };
    await this.#say(own, { t: 'knock', ...facts, proof: await knockProof(this.#invite, own.h, facts) });
  }

  async #code(own: Connection, salt: string): Promise<void> {
    const code = shownCode(await deviceCode(own.h, salt));
    if (this.#connection !== own) return;
    own.inTime();
    own.stage = 'end';
    this.#step = { at: 'code', code, again: this.#coded };
    this.#coded = true;
    this.#turnedAway = 0;
    this.#show();
  }

  #added(): void {
    this.#step = { at: 'added' };
    this.#finish();
  }

  // ---- how it ends, or goes on -------------------------------------------------------------------------------------

  /** A connection ended: `code` is the socket's, undefined when this page ended it for what it heard. */
  #closed(own: Connection, code: number | undefined): void {
    own.inTime();
    this.#connection = undefined;
    // a broken line tells nothing; one that was closed before the answer it owed was this device being turned away
    const owed = own.stage !== 'person' && own.stage !== 'end';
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

  #retry(link: 'lost' | 'away'): void {
    this.#connection = undefined;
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
    this.#connection?.inTime();
    this.#connection?.line?.close();
    this.#connection = undefined;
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
