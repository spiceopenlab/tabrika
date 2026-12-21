// What waits on the person's Allow, by pairing: the pages that show its link, a remote link's card, the computer's check
// over them (allow-check.ts) and the first changes on its Write sites (first-write.ts). The answers are allow.ts's.
import type { PairCard } from '../../extension/src/protocol.ts';
import type { Agent } from './agent.ts';
import type { Browser } from './browser.ts';
import type { KeyCard } from './key-proof.ts';
import { log } from './log.ts';
import type { Pairing, Pairings, PromptState } from './pairing.ts';
import type { RelayOptions } from './relay.ts';
import type { MeetingPoint } from './remote.ts';

/** A state the check at Allow puts over a link's page while nothing is recorded (0.13.1): the computer asks
 * (`confirming`), or it cannot ask now (`unavailable`, until the person turns the check off). */
export type OsOver = 'confirming' | 'unavailable';

/** How the computer answered a check at Allow: it confirmed, it cannot ask now (nothing was asked), or it did not
 * confirm (a no, a cancel, 60 seconds with no answer, a helper that failed, or a prompt stopped as its ask ended). */
export type OsAnswer = 'confirmed' | 'unavailable' | 'failed';

/** What a link's page shows: its link's state, the check at Allow over it, or `failed` once the computer did not
 * confirm its Allow. */
export type ShownState = PromptState | OsOver | 'failed';

/** What a link's page says besides its state; `why`: the reason a remote link cannot be used, said with `unknown` (a
 * check's own message, which holds no token, code or seat). */
export interface ShownWords {
  agent?: string;
  why?: string;
  card?: PairCard;
}

/** What shows a link and takes the person's answer: a tab of a browser profile (`tabSurface`). */
export interface AllowSurface {
  /** The browser profile the answer comes from, which the Allow pairs. */
  readonly browser: Browser;
  /** Where in that profile it is: a link opened again there shows once. */
  readonly place: string;
  /** Shows link `id` in its state. */
  show(id: string, state: ShownState, pairing: Pairing | undefined, words?: ShownWords): void;
}

/** The card of a remote link while it waits, with the browser that opened it (key-proof.ts): what the key proof found,
 * the code, the tries left. In memory only: a link that waits when the relay restarts ends at load (pairing.ts,
 * `RESTARTED`), and its page says Tabrika restarted. */
export interface RemoteCard {
  card: KeyCard;
  browser: Browser;
}

/** The check at Allow of a first change: the computer is asked now (the answer it waits for, and what stops its
 * prompt), or it confirmed and the Allow is not recorded yet. A confirmation counts once, and goes when its ask ends;
 * only a check that ran leaves one, so a later turn-on reuses none. */
export type WriteCheck = 'confirmed' | { answer: Promise<OsAnswer>; stop: AbortController };

/** What waits on the person's Allow about one pairing. */
export interface PairingAsk {
  /** What shows its link now, to update when it is answered or runs out. */
  surfaces: AllowSurface[];
  /** Its card, for a remote link. */
  remote?: RemoteCard;
  /** What its page shows of the check at Allow, over the link's own state (0.13.1). */
  over?: OsOver;
  /** What stops the computer's prompt about its link, aborted when the link or its card ends. */
  stop?: AbortController;
  /** The checks of its first changes, by Write site. */
  readonly writes: Map<string, WriteCheck>;
}

/** A remote link the relay had not seen, as a browser opened it. */
export interface RemoteLink {
  tabId: number;
  id: string;
  code: string;
  remote: { agent: string; forMs: number; host: string; sites?: string };
}

/** What the Allow flow needs of the relay (relay.ts). */
export interface AllowHost {
  /** Tabrika's folder, whose file says whether the check at Allow is on (config.ts). */
  readonly home: string;
  readonly options: Pick<RelayOptions, 'clock' | 'keyAskMs' | 'notify' | 'osCheck'>;
  readonly pairings: Pairings;
  /** The browsers connected now. */
  readonly browsers: readonly Browser[];
  /** Sends a browser profile its live pairings and how the check at Allow stands. */
  sendPairings(browser: Browser): void;
  endPairing(pairing: Pairing, why: string): Promise<void>;
  /** The browser's rules hold a pairing's sites, or no longer do. */
  rulesHeld(browser: Browser, id: string, held: boolean): void;
  /** Why a pairing's agent may not work now: its browser's rules do not hold its sites; undefined while they do. */
  notHeld(pairing: Pairing): string | undefined;
  /** Starts a remote link the relay had not seen. */
  remoteOpened(browser: Browser, link: RemoteLink): Promise<void>;
  meetingPointAt(host: string): MeetingPoint;
  /** Confirms the room of a remote link the person allowed. */
  confirmRemote(pairing: Pairing): void;
  /** Ends the relay's end of a remote link the person refused, and its room. */
  endRemote(id: string): Promise<void>;
  /** The connections of a live pairing. */
  agentsOf(id: string): Iterable<Agent>;
}

/** The Allow flow's one state. */
export interface AllowState {
  readonly host: AllowHost;
  /** What waits about each pairing, by its id; none once its link was answered, or the pairing ended. */
  readonly asks: Map<string, PairingAsk>;
  /** The pairings whose Allow skipped a second question (0.19.0) and whose agent did not hear so yet, by id
   * (first-write.ts, `pairedCommand`). */
  readonly untold: Set<string>;
  /** Aborted once the relay closes: it cuts the computer's helpers short. */
  readonly closing: AbortController;
  /** The check at Allow (allow-check.ts). */
  readonly check: {
    /** Whether the computer could ask at the last look (os-check.ts), for the icon menu's switch; the look in flight. */
    available: boolean | undefined;
    looking: Promise<boolean | 'failed'> | undefined;
    /** The computer's prompts, one at a time: two Allows never ask at once. */
    turn: Promise<unknown>;
    /** The person's tick or untick of the switch is being settled (one at a time). */
    switching: boolean;
  };
}

export function allowState(host: AllowHost): AllowState {
  return {
    host,
    asks: new Map(),
    untold: new Set(),
    closing: new AbortController(),
    check: { available: undefined, looking: undefined, turn: Promise.resolve(), switching: false },
  };
}

/** What waits about pairing `id`, begun when nothing does. Read it again after an `await`: it goes with its link. */
export function askOf(allow: AllowState, id: string): PairingAsk {
  const known = allow.asks.get(id);
  if (known !== undefined) return known;
  const ask: PairingAsk = { surfaces: [], writes: new Map() };
  allow.asks.set(id, ask);
  return ask;
}

/** Link `id` was answered, or its pairing ended: nothing waits about it any more. Gives what showed it, to say so. */
export function closeAsk(allow: AllowState, id: string): readonly AllowSurface[] {
  const surfaces = allow.asks.get(id)?.surfaces ?? [];
  allow.asks.delete(id);
  return surfaces;
}

/** A pairing link's page in a tab. */
export function tabSurface(browser: Browser, tabId: number): AllowSurface {
  return {
    browser,
    place: `tab ${tabId}`,
    show: (id, state, pairing, words) => sendPrompt(browser, tabId, id, state, pairing, words),
  };
}

/** Shows a pairing link's page in a tab, in its state. */
function sendPrompt(
  browser: Browser,
  tabId: number,
  id: string,
  state: ShownState,
  pairing: Pairing | undefined,
  shown: ShownWords = {},
): void {
  const until =
    pairing?.until ?? (pairing === undefined ? undefined : new Date(Date.now() + pairing.forMs).toISOString());
  const agent = pairing?.agent ?? shown.agent;
  const waiting = pairing?.state === 'waiting';
  browser.link
    .request('pairPrompt', {
      tabId,
      link: id,
      state,
      ...(agent === undefined ? {} : { agent }),
      ...(shown.why === undefined ? {} : { why: shown.why }),
      ...(until === undefined ? {} : { until }),
      browser: browser.name,
      ...(pairing?.remote === undefined ? {} : { host: pairing.remote.host }),
      // The sites the agent asked while it waits, with the length it asked, and that the answer may skip the second
      // question on a site it keeps at Write (0.19.0); the sites the person kept after.
      ...(pairing?.sites === undefined ? {} : { sites: pairing.sites }),
      ...(pairing?.sites !== undefined && waiting ? { askedForMs: pairing.forMs, writeNow: true } : {}),
      ...(shown.card === undefined ? {} : { card: shown.card }),
    })
    .catch((error: unknown) => log(`${browser.name}: a pairing page did not update:`, error));
}

/** Sends a remote link's card to each page that shows it, the check at Allow over it while it holds (0.13.1). */
export function showCard(allow: AllowState, pairing: Pairing): void {
  const ask = allow.asks.get(pairing.id);
  if (ask?.remote === undefined) return;
  const { state, card } = ask.remote.card.shown();
  for (const surface of ask.surfaces) surface.show(pairing.id, ask.over ?? state, pairing, { card });
}

/** Shows a waiting link's page in its state, the check at Allow over it while it holds. */
export function showOver(allow: AllowState, pairing: Pairing): void {
  const ask = allow.asks.get(pairing.id);
  if (ask === undefined) return;
  if (ask.remote !== undefined) {
    showCard(allow, pairing);
    return;
  }
  for (const surface of ask.surfaces) surface.show(pairing.id, ask.over ?? 'ask', pairing);
}
