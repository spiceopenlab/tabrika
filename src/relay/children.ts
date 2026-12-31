// The frames and workers of the tabs, and a pairing's among them (0.17.0). While a pairing's agent is on its tab, the
// relay asks the browser itself to attach the tab's frames and workers, each held before its first line runs, and
// decides of each one: an iframe whose own address is on a kept site has its service worker turned off (readying gives
// up after HOLD_MS, then it waits for the frame it attached through, and the command that lets it run is cut after the
// relay's own command limit) and then runs, a dedicated worker of a kept page whose own address (for a `blob:` one, the origin it names) is on a
// kept site runs, and the pairing's agent hears of both; any other (another site's frame or worker, a service or shared
// worker, a frame with no address yet, one not readied in time or that left its sites while held) runs and is detached,
// never shown. A kept frame's or worker's commands are checked against its own address, as a tab's are against the
// tab's (grant.ts), and its paused requests follow the Fetch rules in its own session (fetch-guard.ts), whose one Fetch
// it shares with the other agents there. The agents with the relay token hear of the frames and workers they asked for
// as the browser tells them, and hold those the relay does not keep for the pairing (one it keeps it lets run, which
// they still hear of as waiting); once no pairing's agent is on the tab, it gets back their own auto-attach, or none,
// and one held for an agent that left runs.
import type { Site, Target } from '../../extension/src/protocol.ts';
import type { Client } from './browser.ts';
import { CdpError, type Params } from './cdp.ts';
import { log } from './log.ts';
import type { SessionState } from './session-state.ts';
import { covers } from './site-names.ts';

/** What the relay asks in a pairing's tab, and in each frame or worker it keeps there: attach each new frame and worker,
 * flat, held at its start until the relay lets it run. */
export const AUTO_ATTACH: Readonly<Record<string, unknown>> = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
};
/** What a tab gets back when the relay stops holding its frames and workers and no agent asked for them. */
const NO_AUTO_ATTACH: Readonly<Record<string, unknown>> = { autoAttach: false, waitForDebuggerOnStart: false };

/** The longest the relay spends readying a frame or a worker of a pairing's tab (its service worker off, its own
 * frames and workers attached) before it gives up and lets it run unseen. */
export const HOLD_MS = 5_000;

/** What the relay keeps a frame or a worker as for a pairing's agent, with the address its commands and paused requests
 * are checked against. */
export interface Kept {
  readonly kind: 'frame' | 'worker';
  readonly url: string;
}

/** A frame's or a worker's session in a tab, from its `Target.attachedToTarget`. */
export interface Child {
  readonly tabId: number;
  /** Its target as the browser last told it (`targetInfo`). */
  info: Record<string, unknown>;
  /** The frame's or worker's session it was attached through; undefined for the tab's own. */
  readonly parent: string | undefined;
  /** In a pairing's tab, what the relay keeps it as for the pairing's agent; undefined once it is left. */
  kept: Kept | undefined;
  /** The pairing's agents on the tab heard of it. */
  shown: boolean;
  /** The agents with the relay token on the tab heard of it. */
  told: boolean;
  /** Held at its start, until the relay or an agent lets it run. */
  waiting: boolean;
  /** The relay asked the browser to detach it. */
  gone: boolean;
  /** The relay's own auto-attach is set in it. */
  holding: boolean;
  /** How an agent with the relay token last asked for auto-attach in it, while it is on the tab. */
  asked: { readonly by: Client; readonly params: Params } | undefined;
  /** The relay is still readying it, and lets it run once done (`settle`). */
  settling: boolean;
  /** Ends once the relay decided whether a pairing's agents get it. */
  settled: Promise<void>;
}

/** Whether an address is an `http:` or `https:` one whose host is a kept site or under one. */
export function onSites(sites: readonly Site[], url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
    return sites.some((site) => covers(site.host, host));
  } catch {
    return false;
  }
}

/** The origin a `blob:` address names (`blob:https://crm.example.com/<id>`), or undefined for an opaque one. */
function blobOrigin(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** What the relay keeps a frame or a worker of a pairing's tab as, or undefined when it leaves it. An iframe, by its own
 * address. A dedicated worker of a kept page (`creator`: the address of the page it was attached through, the tab's or a
 * kept frame's; undefined when that one is not kept), by its own address, or for a `blob:` worker by the origin the blob
 * names, which is the page that made it. */
export function keptChild(
  sites: readonly Site[],
  type: unknown,
  url: unknown,
  creator: string | undefined,
): Kept | undefined {
  if (type === 'iframe') return onSites(sites, url) ? { kind: 'frame', url: String(url) } : undefined;
  if (type !== 'worker' || creator === undefined || !onSites(sites, creator) || typeof url !== 'string')
    return undefined;
  const own = /^blob:/i.test(url) ? blobOrigin(url) : url;
  return own !== undefined && onSites(sites, own) ? { kind: 'worker', url: own } : undefined;
}

/** An event to the agents on a tab, in its session or in a frame's or a worker's. */
export interface ChildEvent {
  readonly method: string;
  readonly params: Params;
}

/** An agent's session on a tab, as the frames and workers see it. */
export interface TabSession {
  readonly id: string;
  readonly client: Client;
  /** What it set on the tab: its own auto-attach among it. */
  readonly state: SessionState;
}

/** What the frames and workers of a browser's tabs need of it (browser.ts). */
export interface ChildHost {
  /** The tab, as last reported. */
  tab(tabId: number): Target | undefined;
  /** The sites of this agent's pairing, when it names them. */
  sitesOf(agent: string): readonly Site[] | undefined;
  /** The agents' sessions on the tab, while it is attached. */
  sessions(tabId: number): Iterable<TabSession> | undefined;
  /** A command in the tab, or in a frame or a worker of it; the relay's own (`own`) is cut after a while. */
  run(tabId: number, method: string, params: Params, sessionId?: string, own?: boolean): Promise<unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const pairing = (client: Client) => client.scoped === true;
const others = (client: Client) => client.scoped !== true;
/** Whether an auto-attach asks to attach, and to hold each one at its start. */
const asks = (params: Params | undefined) => params?.autoAttach === true;
const holds = (params: Params | undefined) => asks(params) && params?.waitForDebuggerOnStart === true;

/** A frame or a worker the relay kept, as a pairing's agent hears of it: running. */
const shownEvent = (id: string, child: Child): ChildEvent => ({
  method: 'Target.attachedToTarget',
  params: { sessionId: id, targetInfo: child.info, waitingForDebugger: false },
});

/** The frames and workers of one browser's tabs, by session. */
export class Children {
  private readonly host: ChildHost;
  private readonly holdMs: number;
  private readonly children = new Map<string, Child>();
  /** The agents that turned Fetch on in a frame or a worker, from the moment each asked: its paused requests are theirs
   * to answer. */
  private readonly fetching = new Map<string, Set<Client>>();
  /** The tabs whose frames and workers the relay holds at their start, for the pairing's agent on each. */
  private readonly holding = new Set<number>();

  constructor(host: ChildHost, holdMs = HOLD_MS) {
    this.host = host;
    this.holdMs = holdMs;
  }

  /** The frames and workers of a tab, in the order they attached. */
  of(tabId: number): [string, Child][] {
    return [...this.children].filter(([, child]) => child.tabId === tabId);
  }

  /** A frame's or a worker's session the agent may use: of a tab it is on, and for a pairing's agent, one the relay
   * showed it. */
  usable(client: Client, id: string): Child | undefined {
    const child = this.children.get(id);
    if (child === undefined || !this.sessionsOf(child.tabId).some((session) => session.client === client)) {
      return undefined;
    }
    return client.scoped !== true || child.shown ? child : undefined;
  }

  /** Whether an event of the tab, or of a frame or a worker (`id`), reaches the agent: one it heard of. */
  hears(client: Client, id: string | undefined): boolean {
    if (id === undefined) return true;
    const child = this.children.get(id);
    return client.scoped === true ? child?.shown === true : child?.told !== false;
  }

  /** Whether an agent other than this one turned Fetch on in a frame or a worker. */
  fetchingBeside(client: Client, id: string): boolean {
    return [...(this.fetching.get(id) ?? [])].some((other) => other !== client);
  }

  /** Whether this agent turned Fetch on in a frame or a worker. */
  fetches(client: Client): boolean {
    return [...this.fetching.values()].some((clients) => clients.has(client));
  }

  /** A command of an agent's session on a tab as the tab must receive it: while the relay holds the tab's frames and
   * workers, the auto-attach of an agent with the relay token gives way to the relay's own; the agent still hears of
   * each one it asked for, and holds those the relay does not keep. */
  toTab(tabId: number, method: string, params: Params): Params {
    return method === 'Target.setAutoAttach' && this.holding.has(tabId) ? { ...AUTO_ATTACH } : params;
  }

  /**
   * An agent's command in a frame or a worker (`own`: the relay's own for it, cut after a while). A pairing's agent
   * shares the frame's one Fetch with the others: while another agent has it on there, its Fetch.enable is refused and
   * its Fetch.disable answered as done. The auto-attach of an agent with the relay token in a frame the relay holds
   * gives way to the relay's own, as in a tab.
   */
  async command(
    client: Client,
    id: string,
    child: Child,
    method: string,
    params: Params,
    own = false,
  ): Promise<unknown> {
    const fetching = this.fetching.get(id) ?? new Set<Client>();
    if (client.scoped === true && this.fetchingBeside(client, id)) {
      if (method === 'Fetch.disable') {
        fetching.delete(client);
        return {};
      }
      if (method === 'Fetch.enable') {
        throw new CdpError(
          `tabrika: ${client.name} may not turn on Fetch in this frame or worker: another agent intercepts its requests there`,
        );
      }
    }
    // before it runs, as in a tab (browser.ts): a request the browser pauses at once is its to answer; undone if refused
    const fetchOn = method === 'Fetch.enable' && !fetching.has(client);
    if (fetchOn) this.fetching.set(id, fetching.add(client));
    else if (method === 'Fetch.disable') fetching.delete(client);
    if (method === 'Runtime.runIfWaitingForDebugger') child.waiting = false;
    const auto = method === 'Target.setAutoAttach' && client.scoped !== true;
    const sent = auto && child.holding ? { ...AUTO_ATTACH } : params;
    const result = await this.host.run(child.tabId, method, sent, id, own).catch((error: unknown) => {
      if (fetchOn) this.fetching.get(id)?.delete(client);
      throw error;
    });
    if (auto) {
      child.asked = { by: client, params };
      this.asked(child.tabId, id);
    }
    return result;
  }

  /** Starts holding the frames and workers of a pairing's tab once a pairing's agent is on it: the browser attaches each
   * one held at its start. */
  async hold(tabId: number): Promise<void> {
    if (this.holding.has(tabId) || this.sitesOfTab(tabId) === undefined) return;
    if (!this.sessionsOf(tabId).some(({ client }) => pairing(client))) return;
    this.holding.add(tabId);
    await this.host.run(tabId, 'Target.setAutoAttach', { ...AUTO_ATTACH }, undefined, true).catch((error: unknown) => {
      this.holding.delete(tabId);
      log(`tab ${tabId}: its frames and workers are not attached:`, error);
    });
  }

  /** The agent joined the tab: a pairing's hears of each frame and worker the relay kept before it came, as Chrome tells
   * a session of each. */
  joined(client: Client, tabId: number, sessionId: string): void {
    if (client.scoped !== true) return;
    for (const [id, child] of this.of(tabId)) {
      if (child.shown) client.send({ sessionId: child.parent ?? sessionId, ...shownEvent(id, child) });
    }
  }

  /** The agent left the tab: it answers no paused request of the tab's frames and workers any more. Once no pairing's
   * agent is left on the tab, the relay holds its frames and workers no more: the tab, and each frame or worker the relay
   * set its own auto-attach in, get back what the agents with the relay token asked for there, or no auto-attach. */
  left(client: Client, tabId: number): void {
    const sessions = this.sessionsOf(tabId);
    if (sessions.length === 0) return; // the tab is let go
    if (!sessions.some((session) => session.client === client)) {
      for (const [id, child] of this.of(tabId)) {
        this.dropFetch(id, (each) => each === client);
        if (child.asked?.by === client) child.asked = undefined;
      }
    }
    if (this.holding.has(tabId) && !sessions.some(({ client: each }) => pairing(each))) {
      this.holding.delete(tabId);
      const asked = sessions
        .filter(({ client: each }) => others(each))
        .map(({ state }) => state.autoAttach())
        .filter((each) => each !== undefined)
        .at(-1);
      this.restoreAutoAttach(tabId, undefined, asked);
      for (const [id, child] of this.of(tabId)) {
        if (!child.holding || child.gone) continue;
        child.holding = false;
        this.restoreAutoAttach(tabId, id, child.asked?.params);
      }
    }
    // one still held at its start for an agent that no longer asks to hold it runs, so that the page never freezes
    for (const [id, child] of this.of(tabId)) {
      if (child.waiting && !child.gone && !child.settling && !this.holdAsked(tabId, child.parent)) {
        void this.resume(id, child);
      }
    }
  }

  /** The tab's frames and workers ended with its debugger session: forgotten, and returned. The relay holds them again
   * once it attaches them again (`hold`). */
  forgetTab(tabId: number): [string, Child][] {
    this.holding.delete(tabId);
    const gone = this.of(tabId);
    for (const [id] of gone) this.forget(id);
    return gone;
  }

  /** The browser started a new debugger session on the tab: each agent hears that the frames and workers it heard of
   * are detached, those attached through another first, each in the session it was attached through. */
  reattached(tabId: number): void {
    for (const [id, child] of this.forgetTab(tabId).reverse()) {
      const event = { method: 'Target.detachedFromTarget', params: { sessionId: id } };
      this.tell(tabId, child.parent, event, (client) => (client.scoped === true ? child.shown : child.told));
    }
  }

  /** An event to the agents on the tab that `hear` it: one of the tab, to each such agent's session on it; one of a frame
   * or a worker (`sessionId`), once to each such agent, in that session. */
  tell(tabId: number, sessionId: string | undefined, event: ChildEvent, hear: (client: Client) => boolean): void {
    const sessions = this.sessionsOf(tabId);
    if (sessionId === undefined) {
      for (const session of sessions) {
        if (hear(session.client)) session.client.send({ sessionId: session.id, ...event });
      }
      return;
    }
    for (const client of new Set(sessions.map((session) => session.client))) {
      if (hear(client)) client.send({ sessionId, ...event });
    }
  }

  /**
   * A frame or a worker attached, in the tab's session or in a frame's or a worker's (`parent`). The agents with the
   * relay token that asked for them hear of it as the browser tells it. While the relay holds the tab's, it lets it run
   * and the pairing's agents hear of it once it runs if the relay kept it (`settle`). Else one that waits with no agent
   * asking to hold it (the relay's own hold, still set) is let run.
   */
  attached(tabId: number, parent: string | undefined, params: Params): void {
    const id = params.sessionId;
    const event = { method: 'Target.attachedToTarget', params };
    if (typeof id !== 'string') {
      this.tell(tabId, parent, event, others);
      return;
    }
    const sites = this.holding.has(tabId) ? this.sitesOfTab(tabId) : undefined;
    const info: Record<string, unknown> = isObject(params.targetInfo) ? params.targetInfo : {};
    const kept = sites === undefined ? undefined : keptChild(sites, info.type, info.url, this.creator(tabId, parent));
    const told = this.tells(tabId, parent);
    const waiting = params.waitingForDebugger === true;
    const child: Child = {
      tabId,
      info,
      parent,
      kept,
      shown: false,
      told,
      waiting,
      gone: false,
      holding: false,
      asked: undefined,
      settling: sites !== undefined,
      settled: Promise.resolve(),
    };
    this.children.set(id, child);
    if (told) this.tell(tabId, parent, event, others);
    if (sites !== undefined) child.settled = this.settle(id, child);
    else if (waiting && !this.holdAsked(tabId, parent)) void this.resume(id, child);
  }

  /** A frame or a worker detached: the agents that heard of it hear so, and it is forgotten. */
  detached(tabId: number, parent: string | undefined, params: Params): void {
    const id = params.sessionId;
    const child = typeof id === 'string' ? this.children.get(id) : undefined;
    if (typeof id === 'string') this.forget(id);
    this.tell(tabId, parent, { method: 'Target.detachedFromTarget', params }, (client) =>
      client.scoped === true ? child?.shown === true : child?.told !== false,
    );
  }

  /**
   * A frame's or a worker's target changed: the agents that heard of it hear so, a pairing's agents while its new
   * address is still one the relay keeps. Once it is not, they hear it detached, with each frame and worker attached
   * through it, and nothing more of them; one still held is not shown. False for a target that is no frame or worker of
   * the tab.
   */
  changed(tabId: number, parent: string | undefined, params: Params): boolean {
    const info: Record<string, unknown> = isObject(params.targetInfo) ? params.targetInfo : {};
    const found =
      info.targetId === undefined ? undefined : this.of(tabId).find(([, each]) => each.info.targetId === info.targetId);
    if (found === undefined) return false;
    const [id, child] = found;
    child.info = info;
    const event = { method: 'Target.targetInfoChanged', params };
    if (child.told) this.tell(tabId, parent, event, others);
    if (child.kept === undefined) return true;
    child.kept = keptChild(this.sitesOfTab(tabId) ?? [], info.type, info.url, this.creator(tabId, child.parent));
    if (!child.shown) return true; // still held: `settle` shows nothing that is no longer kept
    if (child.kept !== undefined) {
      this.tell(tabId, parent, event, pairing);
      return true;
    }
    this.hide(id, child);
    if (!child.told) this.detach(id, child);
    return true;
  }

  /** An agent with the relay token asked for auto-attach in the tab (`parent` undefined) or in a frame or a worker: the
   * agents with the relay token hear of each one attached there before, as the browser tells a new ask. */
  asked(tabId: number, parent: string | undefined): void {
    if (!this.tells(tabId, parent)) return;
    for (const [id, child] of this.of(tabId)) {
      if (child.parent !== parent || child.told || child.gone) continue;
      child.told = true;
      const params = { sessionId: id, targetInfo: child.info, waitingForDebugger: child.waiting };
      this.tell(tabId, parent, { method: 'Target.attachedToTarget', params }, others);
    }
  }

  /** The sites of the pairing whose tab this is, when it names them. */
  private sitesOfTab(tabId: number): readonly Site[] | undefined {
    const agent = this.host.tab(tabId)?.agent;
    return agent === undefined ? undefined : this.host.sitesOf(agent);
  }

  private sessionsOf(tabId: number): TabSession[] {
    return [...(this.host.sessions(tabId) ?? [])];
  }

  /** Whether the agents with the relay token on the tab hear of what attaches in it (`parent` undefined) or in a frame or
   * a worker: always while the relay does not hold the tab's, else once one of them asked for auto-attach there. */
  private tells(tabId: number, parent: string | undefined): boolean {
    const above = parent === undefined ? undefined : this.children.get(parent);
    if (!this.holding.has(tabId)) return above?.told !== false;
    if (above !== undefined) return above.told && asks(above.asked?.params);
    return this.sessionsOf(tabId).some(({ client, state }) => others(client) && asks(state.autoAttach()));
  }

  /** Whether an agent with the relay token asked to hold what attaches in the tab (`parent` undefined) or in a frame or a
   * worker at its start: it lets it run itself. */
  private holdAsked(tabId: number, parent: string | undefined): boolean {
    if (parent !== undefined) return holds(this.children.get(parent)?.asked?.params);
    return this.sessionsOf(tabId).some(({ client, state }) => others(client) && holds(state.autoAttach()));
  }

  /** The address of the page a frame or a worker attached through: the tab's, or a kept frame's or worker's. */
  private creator(tabId: number, parent: string | undefined): string | undefined {
    return parent === undefined ? this.host.tab(tabId)?.url : this.children.get(parent)?.kept?.url;
  }

  /**
   * Lets a frame or a worker of a pairing's tab run, held at its start. A kept one first has its service worker
   * bypassed, for a frame, and its own frames and workers attached as the tab's are, both at once: one not readied
   * within holdMs is left. It then waits for the one it attached through to be decided. It runs, unless it is left and
   * an agent with the relay token asked to hold it; a kept one runs even then, as the pairing's agents need it running.
   * The pairing's agents hear of a kept one, as running, if the one it attached through is still shown and its address,
   * read again, is still on the sites; any other the browser detaches, unless an agent with the relay token heard of
   * it. One the browser did not let run is detached (`resume`), and shown to nobody.
   */
  private async settle(id: string, child: Child): Promise<void> {
    const { tabId } = child;
    if (child.kept !== undefined) {
      child.holding = true;
      const run = (method: string, params: Params) => this.host.run(tabId, method, params, id, true);
      const readied = Promise.all([
        child.kept.kind === 'frame' ? run('Network.setBypassServiceWorker', { bypass: true }) : undefined,
        run('Target.setAutoAttach', { ...AUTO_ATTACH }).catch((error: unknown) =>
          log(`tab ${tabId}: the frames and workers of a frame or a worker are not attached:`, error),
        ),
      ]);
      const ready = await this.within(readied).then(
        () => true,
        (error: unknown) => {
          log(`tab ${tabId}: a frame or a worker was not readied for its pairing, which does not get it:`, error);
          return false;
        },
      );
      if (!ready) child.kept = undefined;
    }
    const above = child.parent === undefined ? undefined : this.children.get(child.parent);
    if (above !== undefined) await above.settled;
    const aboveShown = () => above === undefined || (above.shown && this.children.get(child.parent ?? '') === above);
    const sites = this.holding.has(tabId) ? this.sitesOfTab(tabId) : undefined;
    const kept =
      child.kept === undefined || sites === undefined || !aboveShown()
        ? undefined
        : keptChild(sites, child.info.type, child.info.url, this.creator(tabId, child.parent));
    child.kept = kept;
    child.settling = false;
    const ran = kept !== undefined || !this.holdAsked(tabId, child.parent) ? await this.resume(id, child) : true;
    if (this.children.get(id) !== child || child.gone) return; // detached meanwhile, or by `resume`
    if (ran && kept !== undefined && child.kept !== undefined && aboveShown()) {
      child.shown = true;
      this.tell(tabId, child.parent, shownEvent(id, child), pairing);
    } else {
      child.kept = undefined;
      if (!child.told) this.detach(id, child);
    }
  }

  /** The relay's work for a frame or a worker, or a rejection once holdMs pass without it. */
  private async within(work: Promise<unknown>): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`not done in ${this.holdMs / 1000} s`)), this.holdMs);
    });
    try {
      return await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lets a frame or a worker held at its start run. One the browser does not let run is detached, which lets it run:
   * false then. */
  private async resume(id: string, child: Child): Promise<boolean> {
    child.waiting = false;
    return this.host.run(child.tabId, 'Runtime.runIfWaitingForDebugger', {}, id, true).then(
      () => true,
      (error: unknown) => {
        log(`tab ${child.tabId}: a frame or a worker was not let run, so it is detached:`, error);
        if (this.children.get(id) === child && !child.gone) this.detach(id, child);
        return false;
      },
    );
  }

  /** Sends a tab, or a frame or a worker of it, the auto-attach the agents with the relay token asked for there, or
   * none, in place of the relay's own. */
  private restoreAutoAttach(tabId: number, sessionId: string | undefined, asked: Params | undefined): void {
    this.host
      .run(tabId, 'Target.setAutoAttach', asked ?? { ...NO_AUTO_ATTACH }, sessionId, true)
      .catch((error: unknown) => log(`tab ${tabId}: its own auto-attach was not given back:`, error));
  }

  /** The agents `whose` no longer answer the paused requests of a frame or a worker: its Fetch goes off once nobody else
   * has it on, so that none of its requests waits for them. */
  private dropFetch(id: string, whose: (client: Client) => boolean): void {
    const fetching = this.fetching.get(id);
    const child = this.children.get(id);
    if (fetching === undefined || child === undefined) return;
    const dropped = [...fetching].filter(whose);
    for (const client of dropped) fetching.delete(client);
    if (dropped.length === 0 || fetching.size > 0) return;
    this.host
      .run(child.tabId, 'Fetch.disable', {}, id, true)
      .catch((error: unknown) => log(`tab ${child.tabId}: Fetch.disable in a frame or a worker:`, error));
  }

  /** A frame or worker, and each one attached through it, shown or still held, reach a pairing's agents no more: those
   * shown hear each one detached, and the Fetch they turned on in it goes off. */
  private hide(id: string, child: Child): void {
    for (const [each, below] of this.of(child.tabId)) {
      if (below.parent === id) this.hide(each, below);
    }
    child.kept = undefined;
    if (!child.shown) return;
    child.shown = false;
    const params = { sessionId: id, targetId: child.info.targetId };
    this.tell(child.tabId, child.parent, { method: 'Target.detachedFromTarget', params }, pairing);
    this.dropFetch(id, pairing);
  }

  /** The browser detaches a frame or a worker, in the session it was attached through. */
  private detach(id: string, child: Child): void {
    child.gone = true;
    this.host
      .run(child.tabId, 'Target.detachFromTarget', { sessionId: id }, child.parent, true)
      .catch((error: unknown) => log(`tab ${child.tabId}: a frame or a worker was not detached:`, error));
  }

  private forget(id: string): void {
    this.children.delete(id);
    this.fetching.delete(id);
  }
}
