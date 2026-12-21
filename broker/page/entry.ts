// How the hub's page, on a device that was added, comes to be heard by the person's computer (0.22.0): it finds which
// computer, connects, and enters with the passkey. Until then the computer tells it nothing. Each passkey is asked for
// in the person's own click and never by the page itself, since a browser refuses one asked later. A connection that is
// lost is made again, and the person confirms who they are again. What is said once in is visit.ts's. It draws nothing:
// the socket, the clock, the passkeys and what the browser keeps are given to it, so Node runs every rule.
import type { Bytes } from '../../extension/src/bytes.ts';
import { enterChallenge, type Signing } from '../../extension/src/device-allow.ts';
import type { FromDevice, ToDevice } from '../../src/relay/device-talk.ts';
import { AWAY, BROKEN, type Browser, Connection, EMAIL, MANY, NO_ROOM } from './connection.ts';
import type { Home, Kept } from './kept.ts';
import type { NoticesBrowser } from './notices-browser.ts';
import { answerOf, answerOptions, computerIn, type OldPasskey, type PasskeyAnswer } from './passkey.ts';

/** The waits before each new try, the last one for every later try; and those while the computer is away. */
const AGAIN_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const AWAY_MS = [...Array<number>(24).fill(5_000), 15_000];
/** With nothing from the person for this long, the page tries no more by itself. */
const QUIET_MS = 30 * 60_000;
/** The connections the other end may end before it asked who is there. The second one is no accident. */
const TURNED_AWAY = 2;
const EMAIL_MAX = 254;
const RANDOM_BYTES = 32;

/** All this part of the page takes from its browser. */
export interface World extends Browser {
  /** Undefined in a browser that has no passkeys. */
  passkeys: { get(ask: OldPasskey): Promise<PasskeyAnswer | null> } | undefined;
  kept: Kept;
  /** Whether the person looks at the page now. */
  seen(): boolean;
  /** Its notifications (0.24.0), which notices.ts switches on and off. */
  notices?: NoticesBrowser | undefined;
}

/** Why the last passkey did not count: the person, or the device, gave none; or it is none of Tabrika's. */
export type Note = 'none' | 'strange';

/** Why the page goes no further. `unknown`: the computer does not know this device, or no more; `old-relay`: it ends
 * each connection before it asks who is there, as a Tabrika before 0.22.0 does; `old-link`: a link of an agent too old to
 * say its sites; `quiet`: nobody touched the page for a long time; the rest as in talk.ts. */
export type Stop =
  | 'no-passkey'
  | 'old-browser'
  | 'sign-in'
  | 'not-ready'
  | 'email'
  | 'many'
  | 'unknown'
  | 'old-relay'
  | 'old-link'
  | 'quiet';

/** Where the page is. `which`: it asks a passkey to know which computer; `who`: the computer asks who is there, `again`
 * once the person just answered the first; `busy`: the browser asks the person now. */
export type Place =
  | { at: 'opening' }
  | { at: 'which'; busy: boolean; note?: Note }
  | { at: 'who'; busy: boolean; again: boolean; note?: Note }
  | { at: 'entering' }
  | { at: 'in' }
  | { at: 'stopped'; why: Stop };

/** What the computer tells a page that entered. */
export type Told = Extract<ToDevice, { t: 'home' | 'ask' }>;

/** What the page does as its place changes: `told`, at each word once in, the first one its home; `cut`, once a
 * connection is over; `settled`, whether nothing more can come of what it shows, so that it needs no other. */
export interface Desk {
  told(message: Told): void;
  cut(): void;
  settled(): boolean;
  show(): void;
}

/** What the connection waits for: the computer's question who is there, the person, its answer, or nothing more. */
type Stage = 'opening' | 'who' | 'entering' | 'in';

export class Entry {
  place: Place = { at: 'opening' };
  /** Whether the computer is heard now. */
  link: 'up' | 'lost' | 'away' = 'up';
  email: string | undefined;
  readonly #world: World;
  readonly #desk: Desk;
  #computer: Home | undefined;
  /** The person just picked the passkey that says which computer. */
  #found = false;
  #connection: Connection | undefined;
  #stage: Stage = 'opening';
  /** What the passkey signs to enter: made before the click that needs it. */
  #entry: Bytes | undefined;
  #asking: AbortController | undefined;
  #turnedAway = 0;
  #tries = 0;
  #touchedAt = 0;
  #noRetry: (() => void) | undefined;

  constructor(world: World, desk: Desk) {
    this.#world = world;
    this.#desk = desk;
  }

  /** Whether the computer let this page in and hears it still. */
  get in(): boolean {
    return this.#stage === 'in';
  }

  /** What the passkey signs in: this very channel. Undefined while the page is not in. */
  get signing(): Signing | undefined {
    const [own, computer] = [this.#connection, this.#computer];
    if (own === undefined || computer === undefined || !this.in) return undefined;
    return { host: this.#world.host, ...computer, h: own.h };
  }

  // ---- finding the computer ----------------------------------------------------------------------------------------

  /** Sees that this browser can do its part, and looks for the computer: the one this device was added to, or the one
   * the person's passkey names. */
  async start(): Promise<void> {
    this.touch();
    if (this.#world.passkeys === undefined) return this.stop('no-passkey');
    this.#desk.show();
    if (!(await this.#world.canTalk())) return this.stop('old-browser');
    const [first, ...others] = this.#world.kept.homes();
    if (first === undefined || others.length > 0) return this.#at({ at: 'which', busy: false });
    this.#computer = first;
    await this.connect();
  }

  /** The person's click: any passkey of this hub's says which computer it is of. It gives sight of nothing yet. */
  async find(): Promise<void> {
    if (this.place.at !== 'which' || this.place.busy) return;
    this.touch();
    const asking = this.confirm(crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)));
    this.#at({ at: 'which', busy: true });
    const answer = await asking;
    if (this.place.at !== 'which') return;
    if (answer === undefined) {
      // a device with no passkey of this hub was never added; one that was may have had its question closed by mistake
      if (this.#world.kept.homes().length === 0) this.stop('unknown');
      else this.#at({ at: 'which', busy: false, note: 'none' });
      return;
    }
    const computer = computerIn(answer);
    if (computer === undefined) return this.#at({ at: 'which', busy: false, note: 'strange' });
    this.#world.kept.keep(computer);
    this.#computer = computer;
    this.#found = true;
    this.#at({ at: 'opening' });
    await this.connect();
  }

  /** The person's click: another of their passkeys, for another computer or in place of one that does not count. */
  other(): void {
    if (this.place.at !== 'who' && this.place.at !== 'opening') return;
    this.touch();
    this.#drop();
    this.#noWait();
    this.#at({ at: 'which', busy: false });
  }

  /** The person's click where the page had stopped, or had nothing more to hear. */
  async again(): Promise<void> {
    if (this.#connection !== undefined || (this.place.at !== 'stopped' && this.place.at !== 'in')) return;
    this.touch();
    this.#turnedAway = this.#tries = 0;
    // it never looked for the computer yet, or that one knows this device no more
    if (this.#computer === undefined) return this.start();
    this.#at({ at: 'opening' });
    await this.connect();
  }

  /** The person's click as the computer asks who is there: their passkey signs this very connection. */
  async enter(): Promise<void> {
    const [own, computer, entry] = [this.#connection, this.#computer, this.#entry];
    if (this.place.at !== 'who' || this.place.busy) return;
    if (own === undefined || computer === undefined || entry === undefined) return;
    this.touch();
    const { again } = this.place;
    const { credential } = computer;
    const asking = this.confirm(entry, credential);
    this.#at({ at: 'who', busy: true, again });
    const answer = await asking;
    if (own.over) return;
    const assertion = answer === undefined ? undefined : answerOf(answer);
    if (assertion === undefined) {
      return this.#at({ at: 'who', busy: false, again, note: answer === undefined ? 'none' : 'strange' });
    }
    this.#stage = 'entering';
    this.#at({ at: 'entering' });
    this.say({ t: 'enter', credential, assertion });
  }

  /** Asks the person to confirm. The browser is asked at once, in the click itself. Undefined when it gave nothing: the
   * person closed it, the device did not know them, it has no such passkey, or the connection it was for is over. */
  async confirm(challenge: Bytes, credential?: string): Promise<PasskeyAnswer | undefined> {
    this.forget();
    const own = new AbortController();
    this.#asking = own;
    try {
      const publicKey = answerOptions(this.#world.host, challenge, credential);
      return (await this.#world.passkeys?.get({ publicKey, signal: own.signal })) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Takes the question to the person back: it means nothing any more. */
  forget(): void {
    this.#asking?.abort();
    this.#asking = undefined;
  }

  // ---- the connection ----------------------------------------------------------------------------------------------

  async connect(): Promise<void> {
    const computer = this.#computer;
    if (computer === undefined) return;
    this.#noRetry = undefined;
    const own: Connection = new Connection(this.#world, computer, {
      up: () => own.say({ t: 'here' }),
      heard: (message) => this.#heard(own, message),
      gone: (code) => this.#gone(code),
    });
    this.#connection = own;
    this.#stage = 'opening';
    const who = await this.#world.signedIn().catch(() => 'offline' as const);
    if (own.over) return;
    if (who === 'offline') return this.#retry('lost');
    if (typeof who === 'string') return this.stop(who);
    this.email = who.email.slice(0, EMAIL_MAX);
    own.open();
    this.#desk.show();
  }

  /** Says one thing in its order, and gives the computer its time to answer. */
  say(message: FromDevice): void {
    const own = this.#connection;
    if (own === undefined) return;
    own.limit();
    void own.take(() => own.say(message));
  }

  /** Says one thing the computer may give no answer to: a connection is not ended for want of one. */
  tell(message: FromDevice): void {
    const own = this.#connection;
    if (own !== undefined && this.in) void own.take(() => own.say(message));
  }

  async #heard(own: Connection, message: ToDevice): Promise<void> {
    const stage = this.#stage;
    if (message.t === 'sign' && stage === 'opening') {
      const entry = await enterChallenge(own.h);
      if (own.over) return;
      own.inTime();
      this.#entry = entry;
      this.#stage = 'who';
      this.link = 'up';
      this.#turnedAway = this.#tries = 0;
      return this.#at({ at: 'who', busy: false, again: this.#found });
    }
    if (message.t === 'no' && stage !== 'opening') return this.#unknown();
    if (message.t === 'home' && stage === 'entering') {
      this.#stage = 'in';
      this.#found = false;
      this.place = { at: 'in' };
    }
    if ((message.t !== 'home' && message.t !== 'ask') || !this.in) throw new Error('not a word of this place');
    own.inTime();
    this.#desk.told(message);
  }

  /** The page is looked at again, or the network is back: a wait is over at once. */
  async wake(): Promise<void> {
    if (this.#noRetry === undefined) return;
    this.touch();
    this.#noRetry();
    await this.connect();
  }

  /** The person did something: from here the page tries by itself for a while. */
  touch(): void {
    this.#touchedAt = this.#world.now();
  }

  // ---- how it ends, or goes on -------------------------------------------------------------------------------------

  /** The connection ended: `code` is the socket's, undefined when this page ended it for what it heard. */
  #gone(code: number | undefined): void {
    const early = this.#stage === 'opening';
    this.#drop();
    if (early && code !== BROKEN && code !== AWAY) this.#turnedAway += 1;
    if (code === EMAIL) this.stop('email');
    else if (code === MANY) this.stop('many');
    else if (code === NO_ROOM) this.#unknown();
    else if (this.#turnedAway >= TURNED_AWAY) this.stop('old-relay');
    else if (this.place.at === 'in' && this.#desk.settled()) this.#desk.show();
    else this.#retry(code === AWAY ? 'away' : 'lost');
  }

  #drop(): void {
    this.#connection?.close();
    this.#connection = undefined;
    this.#stage = 'opening';
    this.#entry = undefined;
    this.forget();
    this.#desk.cut();
  }

  /** The computer does not know this device: what the page kept of that computer means nothing. */
  #unknown(): void {
    if (this.#computer !== undefined) this.#world.kept.forget(this.#computer);
    this.#computer = undefined;
    this.stop('unknown');
  }

  #retry(link: 'lost' | 'away'): void {
    this.#drop();
    if (this.#world.now() - this.#touchedAt >= QUIET_MS) {
      this.stop('quiet');
      return;
    }
    const waits = link === 'away' ? AWAY_MS : AGAIN_MS;
    if (link !== this.link) this.#tries = 0;
    this.link = link;
    const wait = waits[Math.min(this.#tries, waits.length - 1)] ?? 0;
    this.#tries += 1;
    // unseen, it waits for the person: `wake`
    this.#noRetry = this.#world.later(wait, () => {
      if (this.#world.seen()) void this.connect();
    });
    this.#at({ at: 'opening' });
  }

  stop(why: Stop): void {
    this.#drop();
    this.#noWait();
    this.#at({ at: 'stopped', why });
  }

  #noWait(): void {
    this.#noRetry?.();
    this.#noRetry = undefined;
    this.link = 'up';
  }

  #at(place: Place): void {
    this.place = place;
    this.#desk.show();
  }
}
