// What waits on the person's Allow, by pairing: the pages that show its link (a tab's, or a device's since 0.22.0), a
// remote link's cards, the computer's check over them (allow-check.ts) and the first changes on its Write sites
// (first-write.ts). The answers are allow.ts's, and a device's are device-links.ts's.
import type { PairCard, SignedKey } from '../../extension/src/protocol.ts';
import type { Agent } from './agent.ts';
import type { Browser } from './browser.ts';
import type { WRITE_ENDS } from './device-talk.ts';
import { type CardState, type KeyCard, LinkCode } from './key-proof.ts';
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
 * check's own message, which holds no token, code or seat). `by`: the name of the
 * device that answered elsewhere (0.22.0). For a device's page alone: `letGo`, that no browser takes the link from one. */
export interface ShownWords {
  agent?: string;
  why?: string;
  card?: PairCard;
  by?: string;
  letGo?: true;
}

/** What shows a link and takes the person's answer: a tab of a browser profile (`tabSurface`), or a device's page, where
 * the person picks the browser (device-links.ts). */
export interface AllowSurface {
  /** The browser profile a tab's answer comes from, which its Allow pairs. */
  readonly browser?: Browser;
  /** Where in that profile it is: a link opened again there shows once. */
  readonly place: string;
  /** Shows link `id` in its state. */
  show(id: string, state: ShownState, pairing: Pairing | undefined, words?: ShownWords): void;
}

/** The card of a remote link in one browser that may take its Allow (key-proof.ts). */
export interface RemoteCard {
  readonly card: KeyCard;
  readonly browser: Browser;
}

/** A device a link was opened on: this computer's room on its hub, and its passkey's id. */
export interface DeviceKey {
  readonly room: string;
  readonly credential: string;
}

/** A remote link while it waits: what the key proof found, the code, the tries left. In memory only: a link that waits
 * when the relay restarts ends at load (pairing.ts, `RESTARTED`), and its page says Tabrika restarted. */
export interface RemoteAsk {
  /** The name its link gives. */
  readonly calls: string;
  readonly code: LinkCode;
  /** The browsers that may take its Allow, each with its card: the one whose tab opened it, alone; or, for a link first
   * opened on a device (`shared`), each that knew its agent as it connected (first-contact.ts), and none before that. */
  takers: RemoteCard[];
  shared: boolean;
  /** The devices it was opened on, and of them those where the person typed its code right (`placeOf`). */
  readonly devices: DeviceKey[];
  readonly typedOn: Set<string>;
  /** The browsers that said they do not know its agent, where a device may allow none such. */
  readonly strangers: Set<Browser>;
  /** Its agent's first connection is done: the cards say what it showed. */
  met: boolean;
  /** What its agent proved then: the key's fingerprint, and what another browser of its devices checks for itself. */
  proof?: { agentFingerprint: string; agent: SignedKey; value: string; agentKnows: boolean; code: string };
  /** The Allow being recorded, here or from a device: one at a time (`recordInTurn`). */
  turn: Promise<unknown>;
}

/** What a remote link starts with: the browser whose tab opened it, or none for one opened on a device. */
export function remoteAsk(calls: string, first?: (code: LinkCode) => RemoteCard): RemoteAsk {
  const code = new LinkCode();
  return {
    ...{ calls, code, takers: first === undefined ? [] : [first(code)], shared: first === undefined },
    ...{ devices: [], typedOn: new Set<string>(), strangers: new Set<Browser>(), met: false, turn: Promise.resolve() },
  };
}

/** A device as one text, among those a link was opened on. */
export const placeOf = ({ room, credential }: DeviceKey): string => `${room} ${credential}`;

/** A browser's own card of a remote link, when it may take its Allow. */
export const cardIn = (remote: RemoteAsk, browser: Browser): KeyCard | undefined =>
  remote.takers.find((taker) => taker.browser === browser)?.card;

/** What a browser's page shows of a remote link: its own card, else the first one's, whose answers alone count; and that
 * it waits for its agent while no browser has one. */
export function shownIn(remote: RemoteAsk, browser?: Browser): { state: CardState; card: PairCard } {
  const own = (browser === undefined ? undefined : cardIn(remote, browser)) ?? remote.takers[0]?.card;
  return own?.shown() ?? { state: 'waiting-agent', card: { calls: remote.calls } };
}

/** Records one Allow of a remote link at a time: the browser is asked before each, and the next one reads again whether
 * the link still waits. */
export function recordInTurn<T>(remote: RemoteAsk, work: () => Promise<T>): Promise<T> {
  const done = remote.turn.then(work);
  remote.turn = done.catch(() => {});
  return done;
}

/** The check at Allow of a first change: the computer is asked now (the answer it waits for, and what stops its
 * prompt), or it confirmed and the Allow is not recorded yet; or, in its place, the passkey of the device that allowed
 * the pairing did, and the browser is asked now (0.23.0, device-writes.ts): `signed` settles once that is over, with
 * whether the ask still waits. A confirmation counts once, and goes when its ask ends; only a check that ran leaves one,
 * so a later turn-on reuses none. */
export type WriteCheck =
  'confirmed' | { answer: Promise<OsAnswer>; stop: AbortController } | { signed: Promise<boolean> };

/** How the ask before a first change ended: allowed, kept at Read, or with no answer in time. */
export type WriteEnd = (typeof WRITE_ENDS)[number];

/** What waits on the person's Allow about one pairing. */
export interface PairingAsk {
  /** What shows its link now, to update when it is answered or runs out. */
  surfaces: AllowSurface[];
  /** Its cards, for a remote link. */
  remote?: RemoteAsk;
  /** What its page shows of the check at Allow, over the link's own state (0.13.1). */
  over?: OsOver;
  /** What stops the computer's prompt about its link, aborted when the link or its card ends. */
  stop?: AbortController;
  /** The checks of its first changes, by Write site. */
  readonly writes: Map<string, WriteCheck>;
  /** The Write sites whose first change the passkey of the device that allowed the pairing allowed, and whose browser did
   * not say in time what it made of that (0.23.0): it may have opened the site, and says so later. That passkey stands
   * for that answer alone, until the ask ends, whatever is clicked meanwhile. */
  readonly signed: Set<string>;
  /** The first changes its browser asks the person about now, by Write site, each with when that began (0.24.0): from
   * its ask to its own word on how it ended (first-write.ts). */
  readonly changes: Map<string, { readonly at: number }>;
}

/** A remote link as it was read where the person opened it. */
export interface LinkRead {
  id: string;
  code: string;
  remote: { agent: string; forMs: number; host: string; sites?: string };
}

/** A remote link the relay had not seen, as a browser opened it. */
export interface RemoteLink extends LinkRead {
  tabId: number;
}

/** A browser that holds a device, by the hub's id and the device's passkey: what a request about that device names. */
export interface DeviceHolder {
  readonly browser: Browser;
  readonly hub: string;
  readonly credential: string;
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
  /** The checks of such a link, then its pairing and the relay's end of it, wherever it was opened (0.22.0). `host`: the
   * saved hub it goes through, read again after each wait. `opened` sets what waits about it, before its agent can
   * connect. `no-sites` and `gone`: there is nothing to allow. A link that fails a check rejects with why. */
  startLink(
    link: LinkRead,
    host: () => string,
    opened: (ask: PairingAsk) => void,
  ): Promise<'waiting' | 'no-sites' | 'gone'>;
  /** Lets go of a link no browser takes from a device, as if it was never opened (0.22.0). */
  letGo(pairing: Pairing): void;
  /** The agent of a remote link connected: it is still there. */
  heardFrom(pairing: Pairing): void;
  /** The connected browsers that hold one of these devices and answer about it (0.22.0), the last to connect first. */
  holders(devices: readonly DeviceKey[]): DeviceHolder[];
  /** What waits or works changed: the pages of the devices that entered hear it. */
  changed(): void;
  /** The ask about the first change on `site` of a pairing this browser holds was opened, moved on, or ended as said:
   * the device that allowed the pairing hears it (0.23.0); `here`: that device's own answer ended it. */
  writeMoved(browser: Browser, id: string, site: string, end?: WriteEnd, here?: boolean): void;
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
  const ask: PairingAsk = { surfaces: [], writes: new Map(), signed: new Set(), changes: new Map() };
  allow.asks.set(id, ask);
  return ask;
}

/** Link `id` was answered, or its pairing ended: nothing waits about it any more. Gives what showed it, to say so. */
export function closeAsk(allow: AllowState, id: string): readonly AllowSurface[] {
  const surfaces = allow.asks.get(id)?.surfaces ?? [];
  allow.asks.delete(id);
  allow.host.changed();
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
      ...(shown.by === undefined ? {} : { by: shown.by }),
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
  for (const surface of ask.surfaces) {
    const { state, card } = shownIn(ask.remote, surface.browser);
    surface.show(pairing.id, ask.over ?? state, pairing, { card });
  }
  allow.host.changed();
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
