// The first change of an agent on a site, answered on the device whose passkey allowed that agent (0.23.0). The question is
// the browser's: its rules hold the site at Read, and it knows whose Allow it took. So nothing here says what is open: the
// browsers are asked, and each draws a number for one answer. An Allow is checked over the text this relay builds of its
// own keeping before the browser hears of it, and the browser then checks all of it again by itself (the extension's
// device-writes.ts). It is recorded where a click on the computer is (first-write.ts), on the browser's own word alone.
//
// The computer, a second page of the device and the end of the ask may each come first, at any moment. So what waits reads
// how things stand again after it, one answer about a site is given at a time, and the first one wins: every other place
// hears where it was given. No log holds a number or an answer of a passkey.
import { isNonce, NONCE_MS, writeChallenge } from '../../extension/src/device-allow.ts';
import type { Operations } from '../../extension/src/protocol.ts';
import { assertionHolds } from '../../extension/src/webauthn.ts';
import { KEY_ASK_MS } from './allow.ts';
import type { AllowState, WriteEnd } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { shownName, workingFor } from './device-home.ts';
import type { Drawn } from './device-look.ts';
import { type TalkWrite, WRITE_FAILED } from './device-talk.ts';
import { answersWrites, isLater, keyOf, type Placed, partsOf, signingOf, type Visit } from './device-visit.ts';
import { writeSigned, writeStopped } from './first-write.ts';
import { ago, type Request } from './home-room.ts';
import { ExtensionError } from './link.ts';
import { log } from './log.ts';
import type { Pairing } from './pairing.ts';

/** The most asks a device is told of at once, and the most that ended. */
const OPEN_MAX = 20;
export const ENDED_MAX = 5;
/** How many numbers of one ask are kept, as many as its browser keeps: each time anything moves there a new one comes,
 * and the person may be at their passkey with one of those before. */
export const NUMBERS_KEPT = 16;
/** How long past its end an ask whose browser never said how it ended is still shown. */
const OVER_MS = 5_000;

/** What a page says about a first change. */
export type WriteRequest = Extract<Request, { t: 'write' | 'keep' | 'numbers' }>;
type Answered = Exclude<WriteRequest, { t: 'numbers' }>;
/** What its browser is asked of an answer, beside the device and the ask. */
type Said = { keep: true } | { h: string; nonce: string; assertion: Extract<Answered, { t: 'write' }>['assertion'] };
type Failed = (typeof WRITE_FAILED)[number];

/** What the first changes need of the devices that are in (device-visits.ts). */
export interface WritesHost {
  /** The connections that signed in. */
  readonly inside: Iterable<Visit>;
  allow(): AllowState;
  now(): number;
  /** The device and its home as they are now; none once either is gone. */
  placed(visit: Visit): Placed | undefined;
  /** What it sees may be another now. */
  mark(visit: Visit): void;
  /** The same, for a page that waits to see whether its answer counted: it hears it all again. */
  sayAgain(visit: Visit): void;
  /** An answer of its passkey did not hold. */
  wrong(visit: Visit): void;
  /** Keeps the count its passkey answered with. */
  count(visit: Visit, count: number): void;
}

/** One ask as a connection was last told of it. */
interface Look {
  readonly pairing: string;
  readonly site: string;
  readonly browser: Browser;
  /** Whether its browser still says it waits for the person. */
  open: boolean;
  ends: string;
  /** The last number its browser gave, and those that may still count, the newest first. */
  nonce: string;
  numbers: readonly Drawn[];
  /** Why the last answer did not count, until the device heard so; `fails` counts them, as only the last one's why is
   * said. */
  failed?: Failed;
  fails: number;
}

/** One that ended while the connection was there. */
interface Ended {
  readonly pairing: string;
  readonly site: string;
  readonly state: WriteEnd;
  readonly here: boolean;
}

/** What one connection knows of them. */
interface Seen {
  readonly looks: Map<string, Look>;
  /** The newest first. */
  ended: readonly Ended[];
  /** Counts what each browser was asked: an answer to an ask begun before another says nothing. */
  readonly turns: WeakMap<Browser, number>;
}

/** An ask as it waits now, with the device that may answer it. */
interface Waits extends Placed {
  pairing: Pairing;
  look: Look;
}

/** The first change on `site` of pairing `pairing`, as one text. */
const placeOf = ({ pairing, site }: { pairing: string; site: string }): string => `${pairing} ${site}`;

export class DeviceWrites {
  private readonly host: WritesHost;
  private readonly seen = new WeakMap<Visit, Seen>();
  /** The answers given now, one at a time for each ask. */
  private readonly turns = new Map<string, Promise<void>>();
  /** Of the one its browser is asked about now, how that browser said the ask ended, and whether by this device's answer. */
  private readonly asking = new Map<string, Pick<Ended, 'here'> & { end?: WriteEnd }>();

  constructor(host: WritesHost) {
    this.host = host;
  }

  // ---- who may answer ----------------------------------------------------------------------------------------------

  /** The live pairings this device's own passkey allowed: no other is shown there, or answered from there. */
  private its(visit: Visit): Pairing[] {
    const placed = this.host.placed(visit);
    if (placed === undefined) return [];
    return workingFor(placed, this.host.allow()).filter(({ device }) => device?.credential === visit.credential);
  }

  private one(visit: Visit, id: unknown): Pairing | undefined {
    return this.its(visit).find((pairing) => pairing.id === id);
  }

  /** The ask this device may answer, as it waits now: listed for it by a browser that is there. */
  private read(visit: Visit, { pairing: id, site }: { pairing: string; site: string }): Waits | undefined {
    const placed = this.host.placed(visit);
    const pairing = this.one(visit, id);
    const look = this.seenBy(visit).looks.get(placeOf({ pairing: id, site }));
    if (placed === undefined || pairing === undefined || look?.open !== true) return undefined;
    if (!visit.connection.reading || !this.isHere(visit, look.browser)) return undefined;
    return { ...placed, pairing, look };
  }

  /** Whether that browser is connected and answers this device. */
  private isHere(visit: Visit, browser: Browser): boolean {
    return visit.facts.has(browser) && this.host.allow().host.browsers.includes(browser);
  }

  private seenBy(visit: Visit): Seen {
    const known = this.seen.get(visit);
    if (known !== undefined) return known;
    const seen: Seen = { looks: new Map(), ended: [], turns: new WeakMap() };
    this.seen.set(visit, seen);
    return seen;
  }

  // ---- what waits --------------------------------------------------------------------------------------------------

  /** Asks these browsers, or each of the device's, for the first changes it may answer. `visits`: connections of one
   * device, which share the numbers. Asked only of a browser that knows the request and works for an agent this device
   * allowed. */
  async look(visits: readonly Visit[], browsers?: readonly Browser[]): Promise<void> {
    const [visit] = visits;
    const placed = visit && this.host.placed(visit);
    if (visit === undefined || placed === undefined) return;
    const its = this.its(visit);
    const args = { hub: placed.home.hub, credential: placed.device.credential };
    await Promise.all(
      (browsers ?? [...visit.facts.keys()])
        .filter((browser) => this.isHere(visit, browser) && answersWrites(browser))
        .filter(({ install }) => its.some((pairing) => pairing.install === install))
        .map((browser) => this.ask(visits, browser, args)),
    );
  }

  private async ask(
    visits: readonly Visit[],
    browser: Browser,
    args: Operations['deviceWrites']['request'],
  ): Promise<void> {
    const at = this.host.now();
    const begun = visits.map((visit) => ({ visit, turn: this.next(visit, browser) }));
    const answer: unknown = await browser.link
      .request('deviceWrites', args, this.askMs)
      // it answered: its hub was switched off, or it holds the device no more; else what it said before stands
      .catch((error: unknown) => (error instanceof ExtensionError ? { writes: [] } : undefined));
    const { writes } = partsOf(answer);
    if (!Array.isArray(writes)) return;
    for (const { visit, turn } of begun)
      if (this.seenBy(visit).turns.get(browser) === turn) this.listed(visit, browser, writes, at);
  }

  private next(visit: Visit, browser: Browser): number {
    const { turns } = this.seenBy(visit);
    const turn = (turns.get(browser) ?? 0) + 1;
    turns.set(browser, turn);
    return turn;
  }

  /** What a browser says waits, all of it: of what it names, only the Write sites of pairings this device allowed in
   * that very browser, with a number and an end. */
  private listed(visit: Visit, browser: Browser, writes: readonly unknown[], at: number): void {
    const seen = this.seenBy(visit);
    for (const look of seen.looks.values()) if (look.browser === browser) look.open = false;
    for (const each of writes.slice(0, OPEN_MAX)) {
      const { pairing: id, site, until, nonce } = partsOf(each);
      const pairing = this.one(visit, id);
      if (pairing === undefined || pairing.install !== browser.install || typeof site !== 'string') continue;
      if (pairing.sites?.some(({ host, write }) => host === site && write) !== true || !isNonce(nonce)) continue;
      // an ask ends with its pairing at the latest
      const ends = Math.min(Date.parse(typeof until === 'string' ? until : ''), Date.parse(pairing.until ?? ''));
      if (!(ends > at)) continue;
      const place = placeOf({ pairing: pairing.id, site });
      const known = seen.looks.get(place);
      const look: Look = known?.browser === browser ? known : newLook(pairing.id, site, browser);
      Object.assign(look, { open: true, ends: new Date(ends).toISOString(), nonce });
      look.numbers = [{ nonce, at }, ...look.numbers].slice(0, NUMBERS_KEPT);
      seen.looks.set(place, look);
      seen.ended = seen.ended.filter((one) => placeOf(one) !== place);
    }
    this.host.mark(visit);
  }

  /** The ask about the first change on `site` of pairing `id` was opened in this browser, moved on, or ended (`end`):
   * the device that allowed the pairing hears it (`here`: its own answer ended it), and its browser is asked what waits
   * now. How one ended that the browser is asked about at this moment is told once it answered. */
  async moved(browser: Browser, id: string, site: string, end?: WriteEnd, here = false): Promise<void> {
    const asking = this.asking.get(placeOf({ pairing: id, site }));
    if (end !== undefined && asking !== undefined) Object.assign(asking, { end, here });
    else if (end !== undefined) this.ended({ pairing: id, site, state: end, here });
    await this.look(
      [...this.host.inside].filter((visit) => this.one(visit, id) !== undefined),
      [browser],
    );
  }

  /** It ended: each page of the device that was told of it hears how. */
  private ended(end: Ended): void {
    const place = placeOf(end);
    for (const visit of this.host.inside) {
      const seen = this.seenBy(visit);
      if (!seen.looks.delete(place)) continue;
      seen.ended = [end, ...seen.ended.filter((one) => placeOf(one) !== place)].slice(0, ENDED_MAX);
      this.host.mark(visit);
    }
  }

  // ---- what it is told ---------------------------------------------------------------------------------------------

  /** The first changes that wait for this device, the one that ends first before the others, then the last that ended,
   * the newest first. One it answers now stays until its browser said how that went. */
  told(visit: Visit): TalkWrite[] {
    const { looks, ended } = this.seenBy(visit);
    const its = new Map(this.its(visit).map((pairing) => [pairing.id, pairing]));
    const what = (one: { pairing: string; site: string }): What | undefined => {
      const pairing = its.get(one.pairing);
      if (pairing === undefined) return undefined;
      const { id, agent, knownAs, install = '', until = '' } = pairing;
      const name = shownName(knownAs ?? agent);
      return { pairing: id, agent, name, browser: visit.idOf(install), site: one.site, until };
    };
    const open = [...looks.values()]
      .filter((look) => (look.open || this.asking.has(placeOf(look))) && this.isHere(visit, look.browser))
      .sort((a, b) => Date.parse(a.ends) - Date.parse(b.ends))
      .slice(0, OPEN_MAX);
    return [
      ...open.flatMap((look): TalkWrite[] => {
        const [asks, { ends, nonce, failed }] = [what(look), look];
        if (asks === undefined) return [];
        return [{ ...asks, state: 'open', ends, nonce, ...(failed === undefined ? {} : { failed }) }];
      }),
      ...ended.flatMap((one): TalkWrite[] => {
        const asked = what(one);
        return asked === undefined ? [] : [{ ...asked, state: one.state, here: one.here }];
      }),
    ];
  }

  /** The device was told: why an answer did not count is said once, so that it is never taken for how the next went. */
  heard(visit: Visit): void {
    for (const look of this.seenBy(visit).looks.values()) delete look.failed;
  }

  /** Lets go of the asks that are past their end though their browser never said so: whether there were any. */
  over(visit: Visit): boolean {
    const { looks } = this.seenBy(visit);
    const now = this.host.now();
    const past = [...looks].filter(([place, { ends }]) => now >= Date.parse(ends) + OVER_MS && !this.asking.has(place));
    for (const [place] of past) looks.delete(place);
    return past.length > 0;
  }

  /** Whether one waits for this device. */
  waits(visit: Visit): boolean {
    return this.told(visit).some(({ state }) => state === 'open');
  }

  // ---- the person's answer -----------------------------------------------------------------------------------------

  async asked(visit: Visit, request: WriteRequest): Promise<void> {
    if (request.t === 'numbers') {
      await this.look([visit]);
      return this.host.sayAgain(visit);
    }
    // another device's, one that is over, or no ask at all: nothing changes, and nothing ends
    if (this.read(visit, request) === undefined) return this.host.sayAgain(visit);
    const place = placeOf(request);
    const before = this.turns.get(place) ?? Promise.resolve();
    const done = before.then(() => (request.t === 'keep' ? this.keep(visit, request) : this.allow(visit, request)));
    const turn = done.catch(() => {});
    this.turns.set(place, turn);
    await done.finally(() => {
      if (this.turns.get(place) === turn) this.turns.delete(place);
    });
  }

  /** It stays at Read: that gives nothing, so it takes neither a number nor the passkey. */
  private async keep(visit: Visit, asked: Answered): Promise<void> {
    const waits = this.read(visit, asked);
    if (waits === undefined) return this.host.sayAgain(visit);
    await this.answer(visit, waits, { keep: true }, 0);
  }

  /** Allow changes: the passkey signed this very agent, site and pairing, with a number their browser gave for them. */
  private async allow(visit: Visit, asked: Extract<Answered, { t: 'write' }>): Promise<void> {
    const waits = this.read(visit, asked);
    if (waits === undefined) return this.host.sayAgain(visit);
    const { pairing, look, home, device } = waits;
    const { assertion } = asked;
    let signed: { drawn: Drawn; count: number } | undefined;
    for (const drawn of look.numbers) {
      const write = { pairing: pairing.id, agent: pairing.agent, site: look.site, nonce: drawn.nonce };
      const challenge = await writeChallenge(signingOf(visit, home), write);
      const held = await assertionHolds(keyOf(device), home.host, challenge, assertion);
      if (held !== undefined) signed = { drawn, count: held.count };
      if (signed !== undefined) break;
    }
    const now = this.read(visit, asked);
    if (now?.look !== look || now.device.key !== device.key) return this.host.sayAgain(visit);
    if (signed === undefined || !isLater(signed.count, now.device)) {
      this.fail(visit, look, 'passkey');
      return this.host.wrong(visit);
    }
    const { drawn, count } = signed;
    this.spend(drawn);
    if (ago(this.host.now(), drawn.at) >= NONCE_MS) return this.fail(visit, look, 'late');
    await this.answer(visit, now, { h: visit.h, nonce: drawn.nonce, assertion }, count);
  }

  /** A number counts once, on whichever page of the device. */
  private spend({ nonce }: Drawn): void {
    for (const visit of this.host.inside)
      for (const look of this.seenBy(visit).looks.values())
        look.numbers = look.numbers.filter((each) => each.nonce !== nonce);
  }

  /** Its browser is asked to take the answer, once a prompt of the computer's about that ask stopped. */
  private async answer(visit: Visit, { pairing, look, home, device }: Waits, said: Said, count: number): Promise<void> {
    const allow = this.host.allow();
    const { browser, site } = look;
    const what = { pairing: pairing.id, site };
    // the computer confirmed its own Allow first: the browser lifts it now
    if (!(await writeStopped(allow, pairing.id, site))) return this.fail(visit, look, 'changed');
    if (this.read(visit, what)?.look !== look) return this.host.sayAgain(visit);
    const allowed = !('keep' in said);
    const used = allowed ? writeSigned(allow, pairing.id, site) : undefined;
    const asking: Pick<Ended, 'here'> & { end?: WriteEnd } = { here: false };
    this.asking.set(placeOf(what), asking);
    const answer: unknown = await browser.link
      .request('deviceWrite', { hub: home.hub, credential: device.credential, ...what, ...said }, this.askMs)
      // it answered: its hub was switched off, or it holds the device no more; else it closed, or said nothing in time
      .catch((error: unknown) => (error instanceof ExtensionError ? { taken: false, why: 'changed' } : undefined));
    this.asking.delete(placeOf(what));
    const { taken, why } = partsOf(answer);
    const { end, here } = asking;
    // it closed, or its word on the ask is still to come: it may hold the site open, and the agent hears so when it says it
    used?.(taken !== false);
    // its own word that the ask ended comes before its answer to this one
    if (here) {
      if (allowed) this.host.count(visit, count);
      // an earlier Allow of the device's may be what ended it, though it pressed Keep since
      const how = end === 'allowed' ? 'allowed' : 'refused';
      log(`${pairing.agent}: its first change on ${site} was ${how} from ${device.name}`);
    }
    if (end !== undefined) {
      this.ended({ ...what, state: end, here });
      return this.host.sayAgain(visit);
    }
    const reason = taken === true ? 'browser' : (WRITE_FAILED.find((each) => each === why) ?? 'browser');
    this.fail(visit, look, reason);
    if (reason === 'passkey') this.host.wrong(visit);
  }

  /** Nothing was answered: the device hears why, with a new number, or without that ask once its browser says it is over.
   * What the page asks next does not wait for that browser, which may be the one that says nothing. */
  private fail(visit: Visit, look: Look, why: Failed): void {
    look.fails += 1;
    const { fails } = look;
    this.look([visit], [look.browser])
      .then(() => {
        if (look.fails === fails) look.failed = why;
        this.host.sayAgain(visit);
      })
      .catch((error: unknown) => log('why a first change was not answered was not said:', error));
  }

  private get askMs(): number {
    return this.host.allow().host.options.keyAskMs ?? KEY_ASK_MS;
  }
}

/** What every message about an ask names of it. */
type What = Pick<TalkWrite, 'pairing' | 'agent' | 'name' | 'browser' | 'site' | 'until'>;

const newLook = (pairing: string, site: string, browser: Browser): Look => ({
  ...{ pairing, site, browser, open: true, ends: '', nonce: '', numbers: [], fails: 0 },
});
