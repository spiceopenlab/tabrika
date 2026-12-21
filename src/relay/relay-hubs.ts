// What the relay does with the person's hubs (0.20.0; hubs.ts keeps them): which browser takes links of which, what each
// is told, the changes a page of the extension asks, and the end of what came through a hub once it is removed, there
// or by `tabrika meeting-point`. Nothing here is said to a hub but the check of the one being added.
import type { Event, Hub, Operations } from '../../extension/src/protocol.ts';
import type { Browser } from './browser.ts';
import { meetingPointHost } from './config.ts';
import {
  addHub,
  BUSY_WHY,
  GONE_WHY,
  HOST_WHY,
  HubError,
  hostsOf,
  hubName,
  hubProblem,
  loadHubs,
  NAME_WHY,
  RELAY_WAIT_MS,
  removeHub,
  renameHub,
} from './hubs.ts';
import { log } from './log.ts';
import { madeSince } from './made-since.ts';
import { HUB_REMOVED, type Pairing } from './pairing.ts';
import type { MeetingPoint } from './remote.ts';

/** The first extension that takes several hubs, and changes them. */
export const HUBS_SINCE = '0.20.0';

/** How many changes may be under way: a person clicks one at a time, and only the check of a new hub takes long. */
const CHANGES_AT_ONCE = 5;

const NOT_SAVED_WHY = 'Tabrika could not save the change on this computer.';
const UNKNOWN_WHY = 'Tabrika did not understand that change.';
const silentWhy = (host: string): string => `${host} did not answer.`;
const otherWhy = (host: string): string => `${host} answered, but not as a Tabrika hub.`;

/** What the hubs need of the relay (relay.ts). */
export interface HubsHost {
  /** Tabrika's folder. */
  readonly home: string;
  /** The browsers connected now. */
  readonly browsers: readonly Browser[];
  /** The live pairings, and the links that can still be answered. */
  open(): readonly Pairing[];
  meetingPointAt(host: string): MeetingPoint;
  endPairing(pairing: Pairing, why: string): Promise<void>;
  /** The devices of a hub that is not saved any more go, before any browser hears the new list (relay-devices.ts). */
  hubsAre(hubs: readonly Hub[]): void;
  /** Sends a browser profile its live pairings and the hubs. */
  sendPairings(browser: Browser): void;
}

/** The answer to a `hubChange`, but its `ask`. */
type Answer = Omit<Operations['hubChanged']['request'], 'ask'>;

export class RelayHubs {
  private readonly host: HubsHost;
  /** The hubs as last read, kept while the file cannot be read; undefined until it was read once. */
  private last: readonly Hub[] | undefined;
  /** How many changes are under way. */
  private making = 0;

  constructor(host: HubsHost) {
    this.host = host;
  }

  /** The hubs saved now, oldest first, read from their file; undefined when it could not be read since the relay
   * started: what is saved is not known then, and no link is taken. */
  saved(): readonly Hub[] | undefined {
    this.last = loadHubs(this.host.home, log, RELAY_WAIT_MS) ?? this.last;
    return this.last;
  }

  /** The hub a browser may take a link of `host` through: any saved one; the first alone in an extension older than
   * 0.20.0, which knows no other and has no switch the person could have turned on for one. */
  taking(browser: Browser, host: string): Hub | undefined {
    const wanted = meetingPointHost(host);
    const saved = this.saved() ?? [];
    return (knowsHubs(browser) ? saved : saved.slice(0, 1)).find((hub) => hub.host === wanted);
  }

  /** What a browser hears of the hubs in its `pairings`: all of them, or the first one's host alone for an extension
   * older than 0.20.0. That they are not known, which is not the same as none, is said too (`hubsUnread`): the person
   * reads it on Tabrika's page. */
  told(
    browser: Browser,
    saved: readonly Hub[] | undefined,
  ): { hubs?: Hub[]; hubsUnread?: true; meetingPoint?: string } {
    if (knowsHubs(browser)) return saved === undefined ? { hubsUnread: true } : { hubs: [...saved] };
    return saved?.[0] === undefined ? {} : { meetingPoint: saved[0].host };
  }

  /** The hub a pairing of a browser came through, as its `pairings` names it; none for an extension that knows no
   * hub, or a pairing on this computer. */
  idOf(browser: Browser, pairing: Pairing, saved: readonly Hub[] | undefined): string | undefined {
    if (!knowsHubs(browser) || pairing.remote === undefined) return undefined;
    return saved?.find(({ host }) => host === pairing.remote?.host)?.id;
  }

  /** The list changed, here or by `tabrika meeting-point`: what came through a hub that is not in it any more ends
   * now, its connections cut and its tabs closed as at an End, and its devices go (0.21.0), the others going on; and
   * every browser hears the new list. */
  changed(): void {
    const saved = this.saved();
    if (saved !== undefined) {
      const hosts = hostsOf(saved);
      for (const pairing of this.host.open()) {
        if (pairing.remote === undefined || hosts.has(pairing.remote.host)) continue;
        this.host
          .endPairing(pairing, HUB_REMOVED)
          .catch((error: unknown) => log(`${pairing.agent}: the end of its pairing failed:`, error));
      }
      this.host.hubsAre(saved);
    }
    for (const browser of this.host.browsers) this.host.sendPairings(browser);
  }

  /** A page of a browser's extension asks a change (`hubChange`): made, then answered to that browser alone, after every
   * browser heard the new list. A new hub is checked first and written after, on the list as it is by then, so that a
   * server that does not answer keeps no removal waiting. One from an extension that could not have such a page is
   * dropped. */
  async asked(browser: Browser, event: Extract<Event, { event: 'hubChange' }>): Promise<void> {
    const { ask, change }: { ask: unknown; change: unknown } = event;
    if (browser.install === '' || !knowsHubs(browser) || typeof ask !== 'string' || ask === '' || ask.length > 200) {
      log(`${browser.name}: a change of the hubs was not taken: not asked as Tabrika's page asks it`);
      return;
    }
    let answer: Answer = { why: BUSY_WHY };
    if (this.making < CHANGES_AT_ONCE) {
      this.making += 1;
      try {
        answer = await this.make(browser, change);
      } finally {
        this.making -= 1;
      }
    }
    if (!this.host.browsers.includes(browser)) return;
    await browser.link.request('hubChanged', { ask, ...answer });
  }

  /** Makes one change, or says why not. */
  private async make(browser: Browser, change: unknown): Promise<Answer> {
    let made: { answer: Answer; said: string };
    try {
      made = await this.apply(change);
    } catch (error) {
      log(`${browser.name}: a change of the hubs was not made:`, error);
      return { why: error instanceof HubError ? error.message : NOT_SAVED_WHY };
    }
    log(`${browser.name}: ${made.said}`);
    this.changed();
    return made.answer;
  }

  private async apply(change: unknown): Promise<{ answer: Answer; said: string }> {
    const { add, rename, remove } = partsOf(change);
    const { home } = this.host;
    if (add !== undefined) {
      const { name: given, host: typed } = partsOf(add);
      const name = nameIn(given);
      const host = typeof typed === 'string' ? meetingPointHost(typed) : undefined;
      if (host === undefined) throw new HubError(HOST_WHY);
      const problem = await hubProblem(this.host.meetingPointAt(host));
      if (problem !== undefined) {
        log(`${host} does not answer as a hub: ${problem.message}`);
        throw new HubError(problem.answered ? otherWhy(host) : silentWhy(host));
      }
      const { hub, added } = addHub(home, host, name, log, RELAY_WAIT_MS);
      return { answer: { hub: hub.id }, said: added ? `hub ${host} added` : `hub ${host} was saved already` };
    }
    if (rename !== undefined) {
      const { id, name } = partsOf(rename);
      const hub = renameHub(home, idIn(id), nameIn(name), log, RELAY_WAIT_MS);
      return { answer: {}, said: `hub ${hub.host} renamed` };
    }
    if (remove !== undefined) {
      const hub = removeHub(home, idIn(partsOf(remove).id), log, RELAY_WAIT_MS);
      return { answer: {}, said: `hub ${hub.host} removed` };
    }
    throw new HubError(UNKNOWN_WHY);
  }
}

const knowsHubs = (browser: Browser): boolean => madeSince(browser.version, HUBS_SINCE);

/** What a message's part holds, whatever it is: nothing when it is not an object. */
const partsOf = (part: unknown): Record<string, unknown> =>
  typeof part === 'object' && part !== null ? (part as Record<string, unknown>) : {};

function nameIn(given: unknown): string {
  const name = typeof given === 'string' ? hubName(given) : undefined;
  if (name === undefined) throw new HubError(NAME_WHY);
  return name;
}

function idIn(given: unknown): string {
  if (typeof given !== 'string') throw new HubError(GONE_WHY);
  return given;
}
