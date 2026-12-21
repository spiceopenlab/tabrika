// The notifications of this device (0.24.0): the person's computer sends one as an agent waits and nobody looks, and this
// page switches them on and off, and tells the computer what the person has in front of them. They are on when this
// browser holds an address for the computer the page is connected to, made with the key that computer says, and the
// computer holds that very one. When the two differ (a new key, an address that ended) the page makes a new one without
// asking the person, who said yes before; never after they switched them off in this browser. A computer that says
// nothing of them is older than 0.24.0, and is told nothing: it would close on a word it does not know. It draws
// nothing, so Node runs every rule.
import type { Signing } from '../../extension/src/device-allow.ts';
import { type FromDevice, pushId, type TalkHome, type TalkPush } from '../../src/relay/device-talk.ts';
import type { NoticesBrowser } from './notices-browser.ts';

/** How long the browser may take: the person's answer, an address from its push service, and anything else. */
const ASK_MS = 120_000;
const SUBSCRIBE_MS = 30_000;
const STEP_MS = 5_000;
/** How long the computer may take to say that it holds the address, or none. */
const ANSWER_MS = 15_000;

/** Why they are not as the person asked. `no-yes`: they gave the browser no yes; `browser`: it gave no address;
 * `refused`: the computer does not send to that push service; `silent`: the computer did not answer; `left`: the browser
 * kept its address, though the computer sends nothing to it. */
export type NoticesFailed = 'no-yes' | 'browser' | 'refused' | 'silent' | 'left';

/** How they stand. `blocked`: the person, or the browser, refuses them to this page; `doing`: what is on its way. */
export type Noticed =
  | { can: 'home-screen' }
  | { can: 'update' }
  | {
      can: 'yes';
      on: boolean;
      blocked: boolean;
      doing?: 'on' | 'off' | undefined;
      failed?: NoticesFailed | undefined;
    };

/** What they need of the page (visit.ts, entry.ts). */
export interface NoticesDesk {
  /** Undefined where the page is given none. */
  browser: NoticesBrowser | undefined;
  later(ms: number, work: () => void): () => void;
  seen(): boolean;
  /** The channel the computer hears this page on; undefined while it does not. */
  signing(): Signing | undefined;
  touch(): void;
  /** Whether the person switched them off for that computer in this browser, on this page or another (kept.ts). */
  unwanted(room: string): boolean;
  /** Keeps what the person switched them to, for that computer, in this browser. */
  wanted(room: string, on: boolean): void;
  /** Says one thing, and waits for no answer: `seen` has none, and the connection outlives one that does not come. */
  tell(message: FromDevice): void;
  show(): void;
}

export class Notices {
  readonly #desk: NoticesDesk;
  /** The computer's last word of them on this connection. */
  #push: TalkPush | undefined;
  /** An agent waits for this person, by the computer's last word. */
  #waits = false;
  /** What this browser holds was looked at on this connection, and whether they were on then. */
  #known = false;
  #on = false;
  /** This browser holds the very address the computer sends to, whatever it lets the page do now. */
  #mine = false;
  #doing: 'on' | 'off' | undefined;
  #failed: NoticesFailed | undefined;
  /** The address the computer was told of, or none, until it says that it holds it. */
  #told: { id: string | undefined } | undefined;
  #noAnswer = (): void => undefined;
  /** A new address was made without a click on this connection: once is enough. */
  #renewed = false;
  /** The computers the person switched them off for on this page, should the browser keep nothing: they come back at a
   * click alone. */
  readonly #unwanted = new Set<string>();
  /** The browser is asked one thing after the other, across connections too: two at once would undo each other. */
  #turn: Promise<void> = Promise.resolve();
  /** A look at what the browser holds waits its turn. */
  #looks = false;

  constructor(desk: NoticesDesk) {
    this.#desk = desk;
  }

  /** How they stand, for the page's card: undefined with nothing to say of them, or not yet. */
  get stands(): Noticed | undefined {
    const { browser } = this.#desk;
    if (this.#push === undefined || browser === undefined || browser.can === 'no') return undefined;
    if (browser.can === 'home-screen' || browser.can === 'update') return { can: browser.can };
    const blocked = browser.permission() === 'denied';
    if (!this.#known && !blocked) return undefined;
    // blocked, the browser may still hold the address the computer sends to: the switch turns that off
    const on = blocked ? this.#mine : this.#on;
    return { can: 'yes', on, blocked, doing: this.#doing, failed: this.#failed };
  }

  // ---- what the computer says --------------------------------------------------------------------------------------

  /** Its whole word, each time. */
  heard({ push, waiting, writes }: TalkHome): void {
    this.#push = push;
    this.#waits = waiting.length > 0 || (writes ?? []).some(({ state }) => state === 'open');
    if (push === undefined) return;
    this.#sees();
    if (this.#told !== undefined) this.#answered(push);
    else if (this.#doing === undefined) this.#look();
  }

  /** The connection is over, and what was on its way with it: the next one starts from what the browser holds. */
  cut(): void {
    this.#noAnswer();
    this.#push = this.#told = this.#doing = this.#failed = undefined;
    this.#waits = this.#known = this.#on = this.#mine = this.#renewed = this.#looks = false;
  }

  /** The page is looked at again: the person may come from their settings. */
  wake(): void {
    if (this.#push === undefined) return;
    this.#sees();
    if (this.#doing === undefined) this.#look();
  }

  /** The person has in front of them what waits, so the computer sends no notification of it. */
  #sees(): void {
    if (this.#waits && this.#desk.seen()) this.#desk.tell({ t: 'seen' });
  }

  #answered(push: TalkPush): void {
    const told = this.#told;
    if (told === undefined) return;
    if (push.id === told.id) {
      this.#on = this.#mine = told.id !== undefined;
      this.#end(this.#failed);
    } else if (told.id !== undefined && push.refused === true) {
      this.#end('refused');
      // nothing will ever be sent there, and it would be offered again on each connection
      this.#next(({ room }) => this.#drop(room));
    }
  }

  // ---- the person's click ------------------------------------------------------------------------------------------

  /** The switch: the browser asks the person in the click itself, since Safari refuses it later. */
  turn(on: boolean): void {
    const { browser } = this.#desk;
    const now = this.#desk.signing();
    if (browser?.can !== 'yes' || this.#push === undefined || now === undefined || this.#doing !== undefined) return;
    // blocked, they only turn off
    if (on && browser.permission() === 'denied') return;
    const asking = on ? browser.ask() : undefined;
    this.#desk.touch();
    this.#doing = on ? 'on' : 'off';
    this.#failed = undefined;
    if (on) this.#unwanted.delete(now.room);
    else this.#unwanted.add(now.room);
    this.#desk.wanted(now.room, on);
    if (asking === undefined) this.#next((at) => this.#off(at));
    else void this.#allowed(asking, browser, now);
    this.#desk.show();
  }

  async #allowed(asking: Promise<void>, browser: NoticesBrowser, at: Signing): Promise<void> {
    await this.#within(asking, ASK_MS);
    if (!this.#isNow(at)) return;
    const permission = browser.permission();
    // refused for good, the page says how to take that back; with no answer, only that there was none
    if (permission !== 'granted') return this.#end(permission === 'denied' ? undefined : 'no-yes');
    this.#next((now) => this.#subscribe(now));
  }

  /** The browser's address goes first: a computer that still holds one that ended hears so as it sends, and another page
   * of this browser that finds one would keep it. */
  async #off(at: Signing): Promise<void> {
    await this.#drop(at.room);
    const left = await this.#ask((browser) => browser.held(at.room));
    if (this.#isNow(at)) this.#say({ t: 'push' }, undefined, left === undefined ? undefined : 'left');
  }

  // ---- this browser's address ----------------------------------------------------------------------------------------

  #isUnwanted(room: string): boolean {
    return this.#unwanted.has(room) || this.#desk.unwanted(room);
  }

  /** Whether a connection is the one of now still. */
  #isNow(at: Signing): boolean {
    return this.#desk.signing()?.h === at.h;
  }

  /** Does one thing for the computer of now, after the ones before it. The connection may be over by then: what the
   * person switched off goes all the same. */
  #next(work: (at: Signing) => Promise<void>): void {
    const at = this.#desk.signing();
    if (at === undefined) return;
    this.#turn = this.#turn.then(async () => {
      try {
        await work(at);
      } catch {
        if (this.#isNow(at)) this.#end('browser');
      }
    });
  }

  /** What the browser gives in time; undefined when it fails, or never says. */
  #within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    return new Promise((done) => {
      const noLimit = this.#desk.later(ms, () => done(undefined));
      const ends = (value?: T): void => {
        noLimit();
        done(value);
      };
      work.then(ends, () => ends());
    });
  }

  async #ask<T>(work: (browser: NoticesBrowser) => Promise<T>, ms = STEP_MS): Promise<T | undefined> {
    const { browser } = this.#desk;
    return browser === undefined ? undefined : this.#within(work(browser), ms);
  }

  /** Looks at what the browser holds now: another page of this browser, or its settings, may have changed it. */
  #look(): void {
    if (this.#desk.browser?.can !== 'yes' || this.#looks || this.#desk.signing() === undefined) return;
    this.#looks = true;
    this.#next(async (at) => {
      if (!this.#isNow(at)) return;
      this.#looks = false;
      const held = await this.#ask((browser) => browser.held(at.room));
      const id = held === undefined ? undefined : await pushId(held.to.endpoint);
      // a worker with no address: the browser, or its push service, let the address go by itself (push.ts)
      const stands = held !== undefined || (await this.#ask((browser) => browser.registered(at.room))) === true;
      const push = this.#push;
      if (!this.#isNow(at) || push === undefined || this.#doing !== undefined) return;
      const may = stands && this.#desk.browser?.permission() === 'granted';
      this.#known = true;
      this.#mine = held !== undefined && held.key === push.key && id === push.id;
      this.#on = may && this.#mine;
      if (this.#on) this.#failed = undefined;
      const again = may && !this.#on && !this.#renewed && !this.#isUnwanted(at.room);
      if (again) {
        this.#renewed = true;
        this.#doing = 'on';
      }
      this.#desk.show();
      if (again) await this.#subscribe(at);
    });
  }

  /** Makes a new address with the computer's key, in place of any the browser holds, and gives it to the computer. */
  async #subscribe(at: Signing): Promise<void> {
    if (!this.#isNow(at)) return;
    const key = this.#push?.key;
    if (key === undefined) return this.#end(undefined); // it says no more of them
    await this.#ask((browser) => browser.unsubscribe(at.room));
    const held = await this.#ask((browser) => browser.subscribe(at.room, key), SUBSCRIBE_MS);
    const id = held === undefined ? undefined : await pushId(held.to.endpoint);
    // the page was cut off meanwhile: its next connection finds the address, and gives it then
    if (!this.#isNow(at)) return;
    if (held === undefined) this.#end('browser');
    else this.#say({ t: 'push', to: held.to }, id);
  }

  /** Lets the address go, then the worker that shows what comes to it: each ends the address by itself. */
  async #drop(room: string): Promise<void> {
    await this.#ask((browser) => browser.unsubscribe(room));
    await this.#ask((browser) => browser.unregister(room));
  }

  // ---- what the computer is told -----------------------------------------------------------------------------------

  #say(message: Extract<FromDevice, { t: 'push' }>, id: string | undefined, failed?: NoticesFailed): void {
    if (this.#push === undefined) {
      this.#end(failed); // it says no more of them
      return;
    }
    this.#told = { id };
    this.#failed = failed;
    this.#on = this.#mine = false;
    this.#noAnswer = this.#desk.later(ANSWER_MS, () => {
      // with none to hold, nothing comes here whether it heard so or not
      if (id === undefined) return this.#end(failed);
      this.#renewed = true;
      this.#end('silent');
      this.#look(); // another page of this browser may have given it one meanwhile
    });
    this.#desk.tell(message);
    // it held none already
    if (this.#push.id === id) this.#answered(this.#push);
  }

  #end(failed: NoticesFailed | undefined): void {
    this.#noAnswer();
    this.#told = this.#doing = undefined;
    this.#failed = failed;
    this.#desk.show();
  }
}
