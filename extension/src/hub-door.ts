// The hubs' browser side (0.20.0): the list the relay sends, which of them are on in this profile, and the changes the
// person asks of the relay on the home page. The rules are hubs.ts's. Only the home page's own trusted click reaches
// `switch` and `ask` (home-door.ts): never a message of the relay's, an agent's or a web page's.
import type { HomeHub } from './home.js';
import { cleanName, plain } from './home-view.js';
import {
  followHubs,
  HUBS_KEY,
  hubHost,
  hubOn,
  type KeptHubs,
  keptHubsIn,
  offPairings,
  olderHub,
  wholeList,
} from './hubs.js';
import type { ExtensionMessage, Hub, HubChange, Operations, PairingItem } from './protocol.js';

/** How a change of the hubs ended: made, or `why` it was not, in a sentence; `down`, the relay is not connected. */
export type HubAnswer = 'done' | 'down' | { why: string };

/** The longest reason the page shows. */
const WHY_MAX = 300;
/** How long the relay has to answer a change: it checks an added hub, which may take it half a minute. */
const ASK_WAIT_MS = 60_000;
const LATE = 'Tabrika did not answer. Look at your hubs, then try again.';
const CUT_SHORT = 'Tabrika stopped before it answered. Look at your hubs, then try again.';

/** What the hubs need of the background (background.ts). */
export interface HubsHost {
  connected(): boolean;
  send(message: ExtensionMessage): void;
  /** What the home page shows of the hubs changed. */
  moved(): void;
}

export class Hubs {
  private readonly host: HubsHost;
  /** The hubs whose links this profile knows: what the relay listed on this connection; none without one. */
  private listed: readonly Hub[] = [];
  /** The relay is older than 0.20.0: it names one hub by its host, and changes none. */
  private older = false;
  /** The relay cannot read its list, or sent one that is not all hubs: nothing is known of them. */
  private unread = false;
  /** The relay listed its hubs on this connection, and each was one. */
  private known = false;
  /** What storage holds, once it was read. */
  private kept: KeptHubs | undefined;
  /** The changes of what is kept, one at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The changes the relay was asked and has not answered, by ask; an added hub's with its host. */
  private readonly asks = new Map<string, { host: string | undefined; answer: (how: HubAnswer) => void }>();
  /** The hubs added on this profile's page that the relay's list has not named yet: id, then host. */
  private readonly added = new Map<string, string>();

  constructor(host: HubsHost) {
    this.host = host;
  }

  /** The relay said its hubs (`hubs`), that it cannot read them, or, an older one, its one meeting point. The links of
   * this list count at once. The answer comes once what is kept followed it: the list, for the keys to follow too;
   * undefined for an older relay's and for one not read, which change nothing that is kept. */
  async heard({
    hubs,
    hubsUnread,
    meetingPoint,
  }: Pick<Operations['pairings']['request'], 'hubs' | 'hubsUnread' | 'meetingPoint'>): Promise<Hub[] | undefined> {
    const whole = Array.isArray(hubs) ? wholeList(hubs) : undefined;
    this.unread = whole === undefined && (hubs !== undefined || hubsUnread === true);
    this.older = whole === undefined && !this.unread;
    this.known = whole !== undefined;
    this.listed = whole ?? (this.older && meetingPoint !== undefined ? [olderHub(meetingPoint)] : []);
    if (whole === undefined) await this.settled();
    else await this.change((kept) => this.follow(kept, whole));
    return whole;
  }

  /** The relay's link closed: no link of a hub is taken, and what was asked has no answer. */
  lost(): void {
    this.listed = [];
    this.older = false;
    this.unread = false;
    this.known = false;
    this.added.clear();
    for (const { answer } of this.asks.values()) answer({ why: CUT_SHORT });
    this.asks.clear();
  }

  /** The hosts whose links this profile knows, on or off here. */
  hosts(): string[] {
    return this.listed.map(({ host }) => host);
  }

  /** The hub at a host, as a link of it names it. */
  at(host: string): Hub | undefined {
    return this.listed.find((hub) => hub.host === host);
  }

  /** Whether a link of this hub may be used here, once a change under way landed. */
  async takes(hub: Hub): Promise<boolean> {
    await this.settled();
    return this.isOn(hub);
  }

  /** The hubs the relay lists that are on in this profile, by id, once a change under way landed; undefined while it
   * lists none, being away, older or unable to read them: what is on is not known then, which is not the same as none. */
  async onHere(): Promise<Map<string, Hub> | undefined> {
    await this.settled();
    return !this.known ? undefined : new Map(this.listed.filter((hub) => this.isOn(hub)).map((hub) => [hub.id, hub]));
  }

  /** The pairings of the relay's list whose hub is off here (hubs.ts, `offPairings`). */
  async offHere(list: readonly PairingItem[]): Promise<string[]> {
    await this.settled();
    return this.kept === undefined ? [] : offPairings(list, this.listed, this.kept.on);
  }

  /** Whether a link of this hub may be used here now: read at once, false while the choices were never read. An older
   * relay's one hub, which it names by its host alone, stays off where the person switched the hub of that host off. */
  isOn(hub: Hub): boolean {
    if (this.kept === undefined) return false;
    const { list, on } = this.kept;
    return hubOn(hub.id === '' ? (list.find(({ host }) => host === hub.host) ?? hub) : hub, on);
  }

  /** The hubs as the home page shows them: the relay's now, else the last it said. */
  async forPage(): Promise<{ list: HomeHub[]; older: boolean; unread: boolean }> {
    await this.settled();
    const list = this.host.connected() ? this.listed : (this.kept?.list ?? []);
    return {
      list: list.map((hub) => ({ id: hub.id, name: hub.name, host: hub.host, on: this.isOn(hub) })),
      older: this.older,
      unread: this.unread,
    };
  }

  /** The person switched a hub on or off in this profile; false when it is not one of theirs. */
  async switch(id: string, on: boolean): Promise<boolean> {
    let known = false;
    await this.change((kept) => {
      known = kept.list.some((hub) => hub.id === id);
      return known ? { ...kept, on: { ...kept.on, [id]: on } } : kept;
    });
    return known;
  }

  /** Asks the relay for a change of the hubs, and waits for its answer, whether or not the page that asked stays. */
  ask(change: HubChange): Promise<HubAnswer> {
    if (!this.host.connected()) return Promise.resolve('down');
    const ask = crypto.randomUUID();
    const host = 'add' in change ? hubHost(change.add.host) : undefined;
    // the address as it was read here: what the relay answers for is what was asked
    const sent = 'add' in change && host !== undefined ? { add: { name: change.add.name, host } } : change;
    return new Promise((done) => {
      const late = setTimeout(() => {
        if (this.asks.delete(ask)) done({ why: LATE });
      }, ASK_WAIT_MS);
      this.asks.set(ask, {
        host,
        answer: (how) => {
          clearTimeout(late);
          done(how);
        },
      });
      this.host.send({ event: 'hubChange', ask, change: sent });
    });
  }

  /** The relay answered a change. A hub the person added on this profile's page is on here: they added it here. */
  async answered({ ask, hub: id, why }: Operations['hubChanged']['request']): Promise<void> {
    const asked = this.asks.get(ask);
    if (asked === undefined) return;
    this.asks.delete(ask);
    if (why !== undefined) {
      asked.answer({ why: plain(why, WHY_MAX) });
      return;
    }
    if (id !== undefined && asked.host !== undefined) {
      this.added.set(id, asked.host);
      const list = this.listed;
      await this.change((kept) => this.follow(kept, list)).catch(keptFailed);
    }
    asked.answer('done');
  }

  /** What is kept follows a list. The relay lists an added hub just before it answers for it: one new at a host this
   * profile's page is adding is on here from then, so it never shows as off in between. */
  private follow(kept: KeptHubs, list: readonly Hub[]): KeptHubs {
    const adding = new Set([...this.asks.values()].map(({ host }) => host));
    for (const { id, host } of list)
      if (adding.has(host) && !kept.list.some((hub) => hub.id === id)) this.added.set(id, host);
    const next = followHubs(kept, list, this.added);
    for (const { id } of list) this.added.delete(id);
    return next;
  }

  /** Changes what is kept, in turn: storage first, then what this worker goes by. */
  private change(make: (kept: KeptHubs) => KeptHubs): Promise<void> {
    const next = this.turn.then(async () => {
      const before = await this.read();
      const after = make(before);
      if (JSON.stringify(after) === JSON.stringify(before)) return;
      await chrome.storage.local.set({ [HUBS_KEY]: after });
      this.kept = after;
      this.host.moved();
    });
    this.turn = next.catch(() => {});
    return next;
  }

  /** What was under way landed, and storage was read once. */
  private async settled(): Promise<void> {
    await this.turn;
    if (this.kept === undefined) await this.read().catch(keptFailed);
  }

  private async read(): Promise<KeptHubs> {
    if (this.kept === undefined) {
      const stored: Record<string, unknown> = await chrome.storage.local.get(HUBS_KEY);
      this.kept ??= keptHubsIn(stored[HUBS_KEY]);
    }
    return this.kept;
  }
}

export function keptFailed(error: unknown): void {
  console.warn('tabrika: what this browser keeps of the hubs was not read or kept:', error);
}

/** A hub as a page may name it: its name and its host, each one bounded line. */
export const hubWords = ({ name, host }: Hub): { name: string; host: string } => ({
  name: cleanName(name) || host,
  host: plain(host, 253),
});
