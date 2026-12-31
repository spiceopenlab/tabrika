// One connected browser: which tabs each agent sees, which agent sessions are attached to which tabs, and where each
// event of a tab goes.
import type { Event, Site, Target } from '../../extension/src/protocol.ts';
import { CdpError, type CdpMessage, type Params, SESSION_NOT_FOUND, targetInfo } from './cdp.ts';
import { type ChildHost, Children, HOLD_MS } from './children.ts';
import { GUARD_BINDING, GUARD_SCRIPT, guardedUrl } from './guard.ts';
import type { ExtensionLink } from './link.ts';
import { log } from './log.ts';
import { isLook, Memory } from './memory.ts';
import { type Pace, Pacer, siteOf } from './pace.ts';
import { eventWithoutCookies } from './policy.ts';
import { SessionState } from './session-state.ts';
import type { StoreCopy } from './store-copy.ts';

/** Pages in an agent's tabs can open at most this many background tabs a minute (see guard.ts). */
const GUARDED_OPENS_PER_MINUTE = 10;
/** How long a download may still be on its way: what `tabrika download` waits for one (src/cli/main.ts). */
const DOWNLOAD_LASTS_MS = 10 * 60_000;
/** The downloads kept, newest first, across agents. */
const MAX_DOWNLOADS = 100;
/** How long the browser may take to list a finished download, and how often to ask. */
const SAVED_FILE_TRIES = 10;
const SAVED_FILE_WAIT_MS = 300;

/** What the relay hears of pairings from a browser: links opened, answered or ended, and the pairings its rules hold. */
export type PairingEvent = Extract<
  Event,
  { event: 'pairOpened' | 'pairAnswer' | 'pairEnd' | 'grantHeld' | 'grantLost' }
>;

/** The person stopped or forgot a local agent, forgot a tool in a folder (0.28.0), or allowed every agent of this computer
 * or took that back (0.30.0), in this browser. */
export type LocalEvent = Extract<Event, { event: 'forgetLocal' | 'forgetAsker' | 'localEvery' }>;

/** A download that started in an agent's own tab (never one of the person's): `tabrika download` waits for it. */
export interface Download {
  /** Chrome's guid of the download. */
  readonly id: string;
  readonly agent: string;
  /** The pairing whose tab started it, when its agent was paired then (0.14.0): only that pairing hears of it. */
  readonly pairing?: string;
  readonly url: string;
  readonly suggestedFilename: string;
  /** `failed`: the browser said it finished but lists no file for it. */
  state: 'inProgress' | 'completed' | 'canceled' | 'failed';
  /** Where the browser saved it, once completed. */
  path?: string;
}

/** An agent's connection, as a browser sees it. */
export interface Client {
  readonly name: string;
  /** The agent works with every tab, the person's included. Otherwise it sees only its own. */
  readonly allTabs: boolean;
  /** How fast it loads the pages of one site (pace.ts). */
  readonly pace: Pace;
  /** Its pairing names its sites: of a tab's frames and workers it hears of, uses and hears from only those the relay
   * keeps for it (children.ts), never another site's frame nor a service or shared worker. */
  readonly scoped?: boolean;
  send(message: CdpMessage): void;
  close(reason: string): void;
}

/** An agent's CDP session on a tab. */
interface Session {
  readonly id: string;
  readonly client: Client;
  readonly tabId: number;
  /** What the agent set on the tab, to set again if the browser starts a new debugger session (session-state.ts). */
  readonly state: SessionState;
}

/** A tab the debugger is attached to. Agents can share it, each with its own session; its out-of-process frames and its
 * workers are `Children`. */
interface Attachment {
  readonly sessions: Set<Session>;
}

/** A tab's address without its hash. */
const addressOf = (url: string | undefined): string => (url ?? '').split('#')[0] ?? '';

/** How long the relay waits for its own work on a tab (`ownCommand`, `waitAtMost`). */
export const OWN_COMMAND_MS = 10_000;

/** How long a `Page.navigate` or `Page.reload` may wait for the browser before the relay logs that it is still waiting
 * (once): a page that never starts navigating leaves an agent's command hanging with no limit, so the log says the tab
 * and the host it was going to, and nothing more (never the full address, the title or a token), to settle the next
 * report of such a hang. */
export const NAVIGATE_WAIT_MS = 15_000;

let lastSessionId = 0;

export class Browser {
  readonly link: ExtensionLink;
  /** When this browser's extension connected. */
  readonly since = new Date().toISOString();
  private readonly clients = new Set<Client>();
  /** The agents that asked to hear of tabs (Target.setDiscoverTargets), with the tabs each has heard of. */
  private readonly discovering = new Map<Client, Set<string>>();
  /** Every tab seen, as last reported. */
  private readonly tabs = new Map<number, Target>();
  /** Each agent's look of each of its tabs, beyond its connection (memory.ts). */
  private readonly memory: Memory;
  /** How fast page loads of one site go, shared by every browser (pace.ts). */
  private readonly pacer: Pacer;
  private readonly ownCommandMs: number;
  private readonly attaching = new Map<number, Promise<Attachment>>();
  private readonly attachments = new Map<number, Attachment>();
  /** Why a tab of an agent's was left to another extension's frame, by agent and tab, with the tab's address then; kept
   * until the tab is attached again, goes to another address or closes, or the browser leaves. A command that fails
   * prints it (src/cli/main.ts). */
  private readonly notices = new Map<string, Map<number, { address: string; text: string }>>();
  private readonly sessions = new Map<string, Session>();
  /** The agents' sessions that turned Fetch on, from the moment each asked: the browser pauses the requests of its tab
   * for each session on the tab, and only these may answer them. */
  private readonly fetching = new Set<string>();
  /** The agents' sessions that record their page: the browser sends each its pictures until it stops. */
  private readonly recording = new Set<string>();
  /** The child sessions of the tabs: their frames and workers (children.ts). */
  private readonly children: Children;
  /** When each agent's pages last opened tabs through the new-tab guard. */
  private readonly guardedOpens = new Map<string, number[]>();
  /** The tabs whose new debugger session is being given back the agents' settings: their commands wait for it. It
   * resolves to why the tab was left instead, when it could not be readied for its agent. */
  private readonly restoring = new Map<number, Promise<string | undefined>>();
  /** The tabs the relay asked the browser to close, until each is gone. */
  private readonly closing = new Set<number>();
  /** The agents whose tabs are all being closed for them (`ending`). */
  private readonly ended = new Set<string>();
  /** The downloads of the agents' tabs, by guid, oldest first, with when the relay heard each start. */
  private readonly downloads = new Map<string, { download: Download; started: number; saving: boolean }>();

  constructor(link: ExtensionLink, memory = new Memory(), pacer = new Pacer(), ownCommandMs = OWN_COMMAND_MS) {
    this.link = link;
    this.memory = memory;
    this.pacer = pacer;
    this.ownCommandMs = ownCommandMs;
    const children: ChildHost = {
      tab: (tabId) => this.tabs.get(tabId),
      sitesOf: (agent) => this.sitesOf(agent),
      sessions: (tabId) => this.attachments.get(tabId)?.sessions,
      run: (tabId, method, params, sessionId, own) =>
        own === true
          ? this.ownCommand(tabId, method, params, sessionId)
          : this.link.request('command', { tabId, ...(sessionId === undefined ? {} : { sessionId }), method, params }),
    };
    this.children = new Children(children, Math.min(HOLD_MS, ownCommandMs / 2));
    link.onEvent = (event) => this.receive(event);
  }

  /** The browser, and its profile when the extension names one: "Google Chrome (someone@example.com)". */
  get name(): string {
    return this.link.profile === '' ? this.link.browser : `${this.link.browser} (${this.link.profile})`;
  }

  /** The version of the extension in this browser; empty when it is older than 0.2.0. */
  get version(): string {
    return this.link.version;
  }

  /** The fingerprint of the code its extension runs; empty before 0.3.0. */
  get build(): string {
    return this.link.build;
  }

  /** The random id of this browser profile's extension, which pairings bind to; empty before 0.7.0. */
  get install(): string {
    return this.link.install;
  }

  /** Set when its extension came from the store (0.29.0), which updates it: no reload from the folder does. */
  get store(): StoreCopy | undefined {
    return this.link.store;
  }

  /** Where the relay hears of pairing links and answers in this browser, and of the pairings its rules hold (relay.ts). */
  onPairing: (event: PairingEvent) => void = () => {};

  /** The sites of this agent's pairing, when it names them (relay.ts): its tabs then bypass the site's service worker,
   * set again at every attach, and the relay attaches their frames and workers itself (children.ts). */
  sitesOf: (agent: string) => readonly Site[] | undefined = () => undefined;

  /** The live pairing of this agent name, if it has one (relay.ts): a download its tab starts is that pairing's. */
  pairingOf: (agent: string) => string | undefined = () => undefined;

  /** The local agent names the person had stopped in it when it connected (0.28.0). */
  get stopped(): readonly string[] {
    return this.link.stopped;
  }

  /** Where the relay hears that the person stopped or forgot a local agent in this browser, forgot a tool in a folder, or
   * allowed every agent of this computer or took that back (local-asks.ts). */
  onLocal: (event: LocalEvent) => void = () => {};

  /** Why a page in an agent's tab may not open this address through the new-tab guard, or undefined (relay.ts: a paired
   * agent opens no local or private network address). */
  guardRefusal: (agent: string, url: string) => string | undefined = () => undefined;

  /** Where the relay hears that a tab closed (closed-tabs.ts): the tab as last reported, if it was, and whether the relay
   * asked for it (`closeTab`) or the extension closed it for a reason of its own. */
  onGone: (tabId: number, tab: Target | undefined, asked: boolean) => void = () => {};

  /** Its extension runs old code and cannot reload itself: agents wait until the person reloads it once. */
  needsReload = false;
  /** The extension's version is older than the relay's. */
  older = false;

  join(client: Client): void {
    this.clients.add(client);
  }

  /** The agent left: its sessions end, and the tabs nobody else uses are no longer debugged. */
  leave(client: Client): void {
    if (!this.clients.delete(client)) return;
    this.discovering.delete(client);
    for (const session of this.sessions.values()) if (session.client === client) this.release(session);
  }

  /** The browser left: every agent on it is disconnected, so that it reconnects. */
  close(): void {
    this.notices.clear();
    const clients = [...this.clients];
    this.clients.clear();
    for (const client of clients) client.close(`${this.name} disconnected`);
  }

  /** The tabs the agent sees. */
  async targets(client: Client): Promise<Target[]> {
    return (await this.allTargets()).filter((target) => sees(client, target));
  }

  async target(client: Client, targetId: string): Promise<Target> {
    const target = (await this.targets(client)).find((candidate) => candidate.targetId === targetId);
    if (!target) throw new CdpError('No target with given id found');
    return target;
  }

  /** The downloads that started in the agent's own tabs, oldest first. Asked by a pairing (0.14.0): only those its
   * own tabs started, never another pairing's under the same name, and without where the browser saved them. */
  downloadsOf(agent: string, pairing?: string): Download[] {
    const mine = [...this.downloads.values()]
      .map(({ download }) => download)
      .filter((download) => download.agent === agent);
    if (pairing === undefined) return mine;
    return mine.filter((download) => download.pairing === pairing).map(({ path: _path, ...download }) => download);
  }

  /** Where the browser saved a finished download of the agent's own tabs, by its id (0.15.0: its bytes reach the agent
   * through the relay). Asked by a pairing, only one its own tabs started; undefined for any other. */
  savedFile(agent: string, id: string, pairing?: string): string | undefined {
    const download = this.downloads.get(id)?.download;
    if (download?.agent !== agent || download.state !== 'completed') return undefined;
    if (pairing !== undefined && download.pairing !== pairing) return undefined;
    return download.path;
  }

  /** The agent's own tabs, whether it is connected or not. */
  async tabsOf(agent: string): Promise<Target[]> {
    return (await this.allTargets()).filter((target) => target.agent === agent);
  }

  /** The agents' tabs as last reported, with the agent of each, but those being closed for them. */
  agentTabs(): { tab: Target; agent: string }[] {
    return [...this.tabs.values()].flatMap((tab) =>
      tab.agent === undefined || this.closing.has(tab.tabId) || this.isEnding(tab.agent)
        ? []
        : [{ tab, agent: tab.agent }],
    );
  }

  /** Lists the browser's tabs as it connects, for the relay to know whose each is. The looks kept of tabs stay as they
   * are: an agent's next command settles them (`allTargets`). */
  async look(): Promise<Target[]> {
    const targets = await this.link.request('listTargets', {});
    // a tab heard of since is known better already
    for (const target of targets) if (!this.tabs.has(target.tabId)) this.tabs.set(target.tabId, target);
    return targets;
  }

  info(target: Target) {
    return targetInfo(target, this.attachments.has(target.tabId));
  }

  /** Starts or stops telling the agent of each tab that opens, changes or closes. Starting announces the open tabs. */
  async discover(client: Client, on: boolean): Promise<void> {
    if (!on) {
      this.discovering.delete(client);
      return;
    }
    if (this.discovering.has(client)) return;
    const announced = new Set<string>();
    this.discovering.set(client, announced);
    for (const target of await this.targets(client)) {
      if (announced.has(target.targetId)) continue; // announced by an event while the list came
      announced.add(target.targetId);
      client.send({ method: 'Target.targetCreated', params: { targetInfo: this.info(target) } });
    }
  }

  async openTab(agent: string, url: string, pace: Pace = 'fast'): Promise<Target> {
    await this.paced(url, pace);
    const target = await this.link.request('openTab', { agent, url });
    this.changed(target);
    return target;
  }

  async closeTab(tabId: number): Promise<void> {
    this.closing.add(tabId);
    try {
      await this.link.request('closeTab', { tabId });
    } catch (error) {
      this.closing.delete(tabId); // it may still be open: whoever closes it next is someone else
      throw error;
    }
  }

  /** Runs `work`, in which every tab of the agent's is closed for it, by the relay or by the browser's extension. */
  async ending(agent: string, work: () => Promise<void>): Promise<void> {
    this.ended.add(agent);
    try {
      await work();
    } finally {
      this.ended.delete(agent);
    }
  }

  /** Whether every tab of the agent's is being closed for it (`ending`). */
  isEnding(agent: string): boolean {
    return this.ended.has(agent);
  }

  /** Attaches an agent to a tab, and returns its new session id. As in Chrome, the agent hears of the session first. */
  async attach(client: Client, targetId: string): Promise<string> {
    const { tabId } = await this.target(client, targetId);
    const attachment = await this.attachment(tabId);
    if (!this.clients.has(client)) {
      this.detachIfUnused(tabId);
      throw new CdpError('tabrika: the agent left');
    }
    if (this.attachments.get(tabId) !== attachment) throw new CdpError('tabrika: the tab was detached; attach again');
    const session = { id: `tabrika-${++lastSessionId}`, client, tabId, state: new SessionState() };
    await this.giveBackLook(session);
    attachment.sessions.add(session);
    this.sessions.set(session.id, session);
    client.send({
      method: 'Target.attachedToTarget',
      params: { sessionId: session.id, targetInfo: this.tabInfo(tabId), waitingForDebugger: false },
    });
    await this.children.hold(tabId); // a pairing's frames and workers (children.ts)
    this.children.joined(client, tabId, session.id);
    return session.id;
  }

  detach(client: Client, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session?.client !== client) throw new CdpError('No session with given id', SESSION_NOT_FOUND);
    this.release(session);
    client.send({
      method: 'Target.detachedFromTarget',
      params: { sessionId, targetId: this.tabs.get(session.tabId)?.targetId },
    });
  }

  /** Runs a command in an agent's session: its session on a tab, or a frame or worker of that tab (for a pairing's
   * agent, one the relay kept for it: its commands were checked against the frame's or worker's own address). */
  command(client: Client, sessionId: string, method: string, params: Params): Promise<unknown> {
    const session = this.sessions.get(sessionId);
    if (session?.client === client) return this.sessionCommand(session, method, params);
    const child = this.children.usable(client, sessionId);
    if (child === undefined) throw new CdpError('Session with given id not found.', SESSION_NOT_FOUND);
    return this.children.command(client, sessionId, child, method, params);
  }

  /** The agent's session on the tab it attached to last, if it has one: where a cookie or storage command it sends to
   * the whole browser runs (agent.ts), as the extension runs commands in tabs alone. */
  newestSession(client: Client): string | undefined {
    let newest: string | undefined;
    for (const session of this.sessions.values()) if (session.client === client) newest = session.id;
    return newest;
  }

  /** A command the relay sends itself in an agent's session on a tab, or in a frame or worker of it, at once and
   * recording nothing: a scoped pairing's Fetch turned off as it leaves (agent.ts), before the tab is let go. */
  relayCommand(client: Client, sessionId: string, method: string, params: Params): Promise<unknown> {
    const session = this.sessions.get(sessionId);
    const child = session?.client === client ? undefined : this.children.usable(client, sessionId);
    if (child !== undefined) return this.children.command(client, sessionId, child, method, params, true);
    if (session?.client !== client) return Promise.reject(new CdpError('No session with given id', SESSION_NOT_FOUND));
    if (method === 'Fetch.disable') this.fetching.delete(sessionId);
    return this.link.request('command', { tabId: session.tabId, method, params }, this.ownCommandMs);
  }

  /** Whether another session on the tab of an agent's session turned Fetch on: of another agent alone (`othersOnly`),
   * or any; in a frame or a worker, whether another agent did. The paused requests are then that session's too, to
   * answer, and its Fetch is not to be turned off. */
  fetchingBeside(client: Client, sessionId: string, othersOnly: boolean): boolean {
    const session = this.sessions.get(sessionId);
    if (session?.client !== client) return this.children.fetchingBeside(client, sessionId);
    return [...(this.attachments.get(session.tabId)?.sessions ?? [])].some(
      (other) => other.id !== sessionId && (!othersOnly || other.client !== client) && this.fetching.has(other.id),
    );
  }

  /** Whether the browser works for an agent that says nothing: it records its page, pauses its requests, or still saves a
   * download of it. None of the three outlives the agent's connection, or the relay. A download's end is not heard once
   * its tab closed: past the time `tabrika download` waits for one, it counts no more. */
  worksFor(client: Client): boolean {
    const saving = ({ download, started }: { download: Download; started: number }): boolean =>
      download.agent === client.name && download.state === 'inProgress' && Date.now() - started < DOWNLOAD_LASTS_MS;
    return (
      this.children.fetches(client) ||
      [...this.downloads.values()].some(saving) ||
      [...this.sessions.values()].some(
        ({ id, client: its }) => its === client && (this.fetching.has(id) || this.recording.has(id)),
      )
    );
  }

  /** A command in an agent's session on a tab, recorded if it sets state. */
  private async sessionCommand(session: Session, method: string, params: Params): Promise<unknown> {
    const left = await this.restoring.get(session.tabId);
    if (left !== undefined) throw new CdpError(left);
    const { tabId, state } = session;
    if (method === 'Page.navigate') await this.paced(params.url, session.client.pace);
    else if (method === 'Page.reload') await this.paced(this.tabs.get(tabId)?.url, session.client.pace);
    // before it runs: a request the browser pauses at once, ahead of the answer, is the session's to answer
    if (method === 'Fetch.enable') this.fetching.add(session.id);
    else if (method === 'Fetch.disable') this.fetching.delete(session.id);
    else if (method === 'Page.startScreencast') this.recording.add(session.id);
    else if (method === 'Page.stopScreencast') this.recording.delete(session.id);
    const sent = this.children.toTab(tabId, method, state.translate(method, params));
    const waited = this.watchNavigate(
      tabId,
      method,
      method === 'Page.navigate' ? params.url : this.tabs.get(tabId)?.url,
    );
    let result: unknown;
    try {
      result = await this.link.request('command', { tabId, method, params: sent });
    } finally {
      waited();
    }
    state.record(method, params, result);
    if (method === 'Target.setAutoAttach' && session.client.scoped !== true) this.children.asked(tabId, undefined);
    if (method.startsWith('Emulation.') || isLook(method)) {
      this.memory.keep(this.name, session.client.name, tabId, state.look());
    }
    return result;
  }

  /** Watches a `Page.navigate` or `Page.reload` the relay sent the browser: if no answer comes within NAVIGATE_WAIT_MS
   * the relay logs it once, naming the tab and the host it was going to and nothing more (a page that never starts
   * navigating leaves the agent's command hanging with no limit). Returns the function that stops the watch. */
  private watchNavigate(tabId: number, method: string, url: unknown): () => void {
    if (method !== 'Page.navigate' && method !== 'Page.reload') return () => {};
    const host = typeof url === 'string' ? (siteOf(url) ?? 'a blank or local page') : 'the same page';
    const timer = setTimeout(() => {
      log(`tab ${tabId}: ${method} to ${host} has waited ${NAVIGATE_WAIT_MS / 1000} s for the browser with no answer`);
    }, NAVIGATE_WAIT_MS);
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** Holds a page load for its site's pace, or refuses it while the site asked for fewer requests. */
  private async paced(url: unknown, pace: Pace): Promise<void> {
    if (typeof url !== 'string') return;
    const slot = this.pacer.slot(url, pace);
    if ('until' in slot) {
      const seconds = Math.ceil((slot.until - Date.now()) / 1000);
      throw new CdpError(
        `tabrika: ${slot.site} asked for fewer requests: agents load none of its pages for ${seconds} s more`,
      );
    }
    if (slot.waitMs > 0) await new Promise((done) => setTimeout(done, slot.waitMs));
  }

  /** An agent that reconnects to its tab gets back the look it had given it (its phone format, its colours): a lost
   * connection, or a restart of the relay, costs the agent nothing. */
  private async giveBackLook(session: Session): Promise<void> {
    const { client, tabId, state } = session;
    await this.restoring.get(tabId); // a reattach sets the tab's state again first
    for (const { method, params } of this.memory.of(this.name, client.name, tabId)) {
      const given = this.link.request('command', { tabId, method, params }).then(
        (result) => state.record(method, params, result),
        (error: unknown) => log(`tab ${tabId}: could not give ${client.name} back ${method}:`, error),
      );
      await this.waitAtMost(given, `tab ${tabId}: giving ${client.name} back ${method}`);
    }
  }

  private async allTargets(): Promise<Target[]> {
    const targets = await this.link.request('listTargets', {});
    for (const target of targets) this.tabs.set(target.tabId, target);
    this.memory.keepOnly(this.name, targets);
    return targets;
  }

  private tabInfo(tabId: number) {
    const target = this.tabs.get(tabId);
    if (!target) throw new CdpError('No target with given id found');
    return this.info(target);
  }

  /** The tab's attachment, made once even when agents ask at the same time. */
  private attachment(tabId: number): Promise<Attachment> {
    const attached = this.attachments.get(tabId);
    if (attached) return Promise.resolve(attached);
    let attaching = this.attaching.get(tabId);
    if (!attaching) {
      attaching = this.attachTab(tabId).finally(() => this.attaching.delete(tabId));
      this.attaching.set(tabId, attaching);
    }
    return attaching;
  }

  private async attachTab(tabId: number): Promise<Attachment> {
    const target = await this.link.request('attach', { tabId });
    for (const mine of this.notices.values()) mine.delete(tabId); // Tabrika works in it again
    this.tabs.set(tabId, target);
    try {
      await this.offExtensionPage(tabId);
      if (target.agent !== undefined) await this.prepare(tabId, target.agent);
    } catch (error) {
      // not readied as its pairing needs, or no page for an agent: the tab is left, and the agent hears why
      log(`tab ${tabId}:`, error instanceof Error ? error.message : error);
      this.link.request('detach', { tabId }).catch((detachError: unknown) => log('detach failed:', detachError));
      throw error;
    }
    const attachment = { sessions: new Set<Session>() };
    this.attachments.set(tabId, attachment);
    return attachment;
  }

  /**
   * Readies an agent's tab before the agent uses it. Never the person's tabs: there the guard would also catch the
   * person's own clicks, and the page would believe it has focus while the person works elsewhere.
   * - The new-tab guard, in place before the agent can make the page open a tab.
   * - Focus emulation: Chrome holds a hidden tab's input until its next frame, which never comes, so each click would
   *   take 5 seconds. With it, Chrome renders the tab as if it were on screen; the tab stays behind the person's work.
   * - For a pairing that names its sites: the site's service worker is bypassed (its requests would carry no tab). It
   *   must answer within OWN_COMMAND_MS, or this throws a CdpError saying why: the tab is not the agent's to use then.
   *   Its downloads go on (0.14.0): they land in the person's downloads folder as a local agent's do, and each is the
   *   pairing's that started it (`downloadsOf`). Its frames and workers are held and readied too (children.ts).
   */
  private async prepare(tabId: number, agent: string): Promise<void> {
    const run = (method: string, params: Params) => this.link.request('command', { tabId, method, params });
    const readied = Promise.all([
      run('Runtime.addBinding', { name: GUARD_BINDING }),
      run('Page.addScriptToEvaluateOnNewDocument', { source: GUARD_SCRIPT }),
      run('Runtime.evaluate', { expression: GUARD_SCRIPT }),
      run('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]).catch((error: unknown) => log(`could not ready tab ${tabId} for its agent:`, error));
    const waited = this.waitAtMost(readied, `tab ${tabId}: readying it for its agent`);
    if (this.sitesOf(agent) === undefined) return waited;
    const held = (method: string, params: Params) =>
      this.within(run(method, params)).catch((error: unknown) => {
        throw new Error(`${method}: ${error instanceof Error ? error.message : String(error)}`);
      });
    try {
      await Promise.all([waited, held('Network.setBypassServiceWorker', { bypass: true })]);
    } catch (error) {
      throw new CdpError(
        `tabrika: ${agent} may not use tab ${tabId}: the browser did not turn off its service worker, ` +
          `which a pairing scoped to sites needs (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  /** With an extension older than the relay: throws when the tab's page has an extension's origin, or does not say which
   * it has. A newer extension reads that itself each time it attaches, and moves the tab off (extension/src/blank.ts). */
  private async offExtensionPage(tabId: number): Promise<void> {
    if (!this.older) return;
    const read = await this.within(this.link.request('command', { tabId, method: 'Page.getFrameTree', params: {} }));
    const origin = (read as { frameTree?: { frame?: { securityOrigin?: unknown } } } | null)?.frameTree?.frame
      ?.securityOrigin;
    if (typeof origin === 'string' && !/-extension:/i.test(origin)) return;
    throw new CdpError(`tabrika: tab ${tabId} holds a page no agent works in: close it and open a new tab`);
  }

  /** The browser's answer to the relay's own command, or a rejection once OWN_COMMAND_MS pass without one. */
  private async within<T>(work: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer in ${this.ownCommandMs / 1000} s`)), this.ownCommandMs);
    });
    try {
      return await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  private release(session: Session): void {
    this.sessions.delete(session.id);
    this.fetching.delete(session.id);
    this.recording.delete(session.id);
    this.attachments.get(session.tabId)?.sessions.delete(session);
    this.children.left(session.client, session.tabId);
    this.detachIfUnused(session.tabId);
  }

  /** No agent uses the tab any more: it stops being debugged. With no tab debugged, the browser's debugging bar goes. */
  private detachIfUnused(tabId: number): void {
    if ((this.attachments.get(tabId)?.sessions.size ?? 1) > 0) return;
    this.forget(tabId);
    this.link.request('detach', { tabId }).catch((error: unknown) => log('detach failed:', error));
  }

  private forget(tabId: number): Attachment | undefined {
    const attachment = this.attachments.get(tabId);
    this.attachments.delete(tabId);
    this.children.forgetTab(tabId);
    return attachment;
  }

  /** The address an agent's session works in, as last reported: its tab's, or for a frame or a worker the relay kept for
   * a pairing, the address its commands are checked against (children.ts); undefined for a session it may not use. */
  tabUrl(client: Client, sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    if (session?.client === client) return this.tabs.get(session.tabId)?.url;
    const child = this.children.usable(client, sessionId);
    return child === undefined ? undefined : (child.kept?.url ?? this.tabs.get(child.tabId)?.url);
  }

  /** Why tabs of the agent's were left to other extensions' frames, if any. */
  noticesOf(agent: string): string[] {
    return [...(this.notices.get(agent)?.values() ?? [])].map(({ text }) => text);
  }

  /** A command the relay sends itself in a tab, or in a frame or worker of it (`sessionId`): to set an agent's state
   * again after a reattach, to attach a pairing's frames and workers and let them run. One that never answers is cut
   * after OWN_COMMAND_MS and logged, never holding the agent's commands. */
  private ownCommand(tabId: number, method: string, params: Params, sessionId?: string): Promise<unknown> {
    const where = sessionId === undefined ? { tabId } : { tabId, sessionId };
    return this.link.request('command', { ...where, method, params }, this.ownCommandMs);
  }

  /** Waits for the relay's own work on a tab (readying it, giving an agent its look back) at most OWN_COMMAND_MS: past
   * that the agent goes on, and the work, still on its way, records its answer when it comes. */
  private async waitAtMost(work: Promise<unknown>, what: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log(`${what} took over ${this.ownCommandMs / 1000} s: going on without waiting`);
        resolve();
      }, this.ownCommandMs);
    });
    try {
      await Promise.race([work, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ---- events from the extension ----------------------------------------------------------------------------------

  private receive(event: Event): void {
    switch (event.event) {
      case 'cdp':
        this.cdpEvent(event.tabId, event.method, event.params ?? {}, event.sessionId);
        break;
      case 'detached': {
        if (event.reason !== 'foreign_frames') {
          this.tabDetached(event.tabId, event.reason);
          break;
        }
        const extensions = event.extensions?.join(', ') || 'unknown';
        const notice =
          `tab ${event.tabId}: another extension (${extensions}) keeps putting its frame into this page, often a password ` +
          'manager on a sign-in or confirm page: Tabrika left the page to it and to the person. Ask the person to do this ' +
          'step in a tab of their own, then close this tab and open the page again in a new one.';
        const address = addressOf(this.tabs.get(event.tabId)?.url);
        for (const session of this.attachments.get(event.tabId)?.sessions ?? []) {
          const mine = this.notices.get(session.client.name) ?? new Map<number, { address: string; text: string }>();
          mine.set(event.tabId, { address, text: notice });
          this.notices.set(session.client.name, mine);
        }
        this.tabDetached(
          event.tabId,
          `another extension (${extensions}) kept putting its frame in: the page is left to it and the person`,
        );
        break;
      }
      case 'reattached':
        this.tabReattached(event.tabId);
        break;
      case 'tabCreated':
      case 'tabUpdated':
        this.changed(event.target);
        break;
      case 'tabRemoved':
        this.removed(event.tabId, event.ours === true);
        break;
      case 'downloadsBubble':
        log(
          `${this.name}: downloads bubble ${event.quiet ? 'quiet' : 'shown'} as ${event.why} (${event.focus}, agent downloads: ${event.agentDownloads})`,
        );
        break;
      case 'pairOpened':
      case 'pairAnswer':
      case 'pairEnd':
      case 'grantHeld':
      case 'grantLost':
        this.onPairing(event);
        break;
      case 'forgetLocal':
      case 'forgetAsker':
      case 'localEvery':
        this.onLocal(event);
        break;
      case 'hello':
        break;
    }
  }

  private cdpEvent(tabId: number, method: string, raw: Params, sessionId: string | undefined): void {
    const attachment = this.attachments.get(tabId);
    if (!attachment) return;
    // Chrome puts the person's cookies, HttpOnly ones included, in network events: never passed on to an agent
    const params = eventWithoutCookies(method, raw);
    // the page asked whether to leave, and stays: the relay's ask to close the tab is over
    if (method === 'Page.javascriptDialogClosed' && params.result === false) this.closing.delete(tabId);
    if (method === 'Page.downloadWillBegin' || method === 'Page.downloadProgress')
      this.downloadEvent(tabId, method, params);
    if (method === 'Network.responseReceived' && params.type === 'Document') this.siteAnswered(params);
    if (method === 'Runtime.bindingCalled' && params.name === GUARD_BINDING) {
      this.openGuarded(tabId, params.payload);
      return;
    }
    if (method === 'Target.attachedToTarget') {
      this.children.attached(tabId, sessionId, params);
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      this.children.detached(tabId, sessionId, params);
      return;
    }
    if (method === 'Target.targetInfoChanged' && this.children.changed(tabId, sessionId, params)) return;
    // A frame's or a worker's event reaches the agents that heard of it; one of the tab, every agent on it.
    this.children.tell(tabId, sessionId, { method, params }, (client) => this.children.hears(client, sessionId));
  }

  /** Follows a download that starts in an agent's own tab, from the tab's own events: a download in one of the person's
   * tabs is never anybody's. */
  private downloadEvent(tabId: number, method: string, params: Params): void {
    const guid = params.guid;
    if (typeof guid !== 'string') return;
    if (method === 'Page.downloadWillBegin') {
      const agent = this.tabs.get(tabId)?.agent;
      if (agent === undefined || typeof params.url !== 'string') return;
      const suggestedFilename = typeof params.suggestedFilename === 'string' ? params.suggestedFilename : '';
      const pairing = this.pairingOf(agent);
      const download: Download = {
        id: guid,
        agent,
        ...(pairing === undefined ? {} : { pairing }),
        url: params.url,
        suggestedFilename,
        state: 'inProgress',
      };
      this.downloads.set(guid, { download, started: Date.now(), saving: false });
      for (const oldest of this.downloads.keys()) {
        if (this.downloads.size <= MAX_DOWNLOADS) break;
        this.downloads.delete(oldest);
      }
      return;
    }
    const entry = this.downloads.get(guid);
    if (entry?.download.state !== 'inProgress' || entry.saving) return;
    if (params.state === 'canceled') entry.download.state = 'canceled';
    else if (params.state === 'completed') {
      entry.saving = true;
      void this.findSaved(entry.download, entry.started);
    }
  }

  /** Asks the browser where it saved a finished download: it may list it a moment after saying it finished. */
  private async findSaved(download: Download, started: number): Promise<void> {
    for (let tries = 0; tries < SAVED_FILE_TRIES; tries++) {
      const saved = await this.link
        .request('findDownload', { url: download.url, startedAfter: started })
        .catch((error: unknown) => log('findDownload failed:', error));
      if (saved) {
        download.path = saved.path;
        download.state = 'completed';
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, SAVED_FILE_WAIT_MS));
    }
    log(`download ${download.id}: finished, but the browser lists no file for it`);
    download.state = 'failed';
  }

  private tabDetached(tabId: number, reason: string, byBrowser = true): void {
    const attachment = this.forget(tabId);
    if (attachment)
      log(byBrowser ? `tab ${tabId}: the browser ended its debugging (${reason})` : `tab ${tabId}: ${reason}`);
    const targetId = this.tabs.get(tabId)?.targetId;
    for (const session of attachment?.sessions ?? []) {
      this.sessions.delete(session.id);
      this.fetching.delete(session.id);
      this.recording.delete(session.id);
      session.client.send({ method: 'Target.detachedFromTarget', params: { sessionId: session.id, targetId } });
    }
  }

  /**
   * The browser started a new debugger session on the tab (protocol.ts, `reattached`). Its frames' and workers' sessions
   * ended with the old one: each agent on the tab hears so of those it heard of, and that its execution contexts are
   * gone. Then the tab is readied for its agent again, a pairing's frames and workers are attached again, and each
   * agent's settings are set again; the agents' commands wait until then.
   */
  private tabReattached(tabId: number): void {
    const attachment = this.attachments.get(tabId);
    if (!attachment || attachment.sessions.size === 0) {
      this.link.request('detach', { tabId }).catch((error: unknown) => log('detach failed:', error));
      return;
    }
    log(`tab ${tabId}: another extension's frame ended its debugging; attached again`);
    this.children.reattached(tabId);
    for (const session of attachment.sessions) {
      if (session.state.enabled('Runtime')) {
        session.client.send({ sessionId: session.id, method: 'Runtime.executionContextsCleared', params: {} });
      }
    }
    const restored = this.restore(tabId, attachment).finally(() => {
      if (this.restoring.get(tabId) === restored) this.restoring.delete(tabId);
    });
    this.restoring.set(tabId, restored);
  }

  /** Readies the tab again, attaches a pairing's frames and workers again, and sets each agent's settings again; why the
   * tab was left instead, when it could not be readied as its agent's pairing needs: its sessions end, and the commands
   * that waited hear why. */
  private async restore(tabId: number, attachment: Attachment): Promise<string | undefined> {
    const agent = this.tabs.get(tabId)?.agent;
    try {
      await this.offExtensionPage(tabId);
      if (agent !== undefined) await this.prepare(tabId, agent);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.tabDetached(tabId, why, false);
      this.link.request('detach', { tabId }).catch((detachError: unknown) => log('detach failed:', detachError));
      return why;
    }
    await this.children.hold(tabId);
    const run = (method: string, params: Params) =>
      this.ownCommand(tabId, method, this.children.toTab(tabId, method, params));
    for (const session of attachment.sessions) {
      for (const { method, error } of await session.state.replay(run)) {
        log(`tab ${tabId}: could not set ${method} again for ${session.client.name}:`, error);
      }
    }
    return undefined;
  }

  /** A page's answer: a site that says "too many requests" is left alone by every agent for a while (pace.ts). */
  private siteAnswered(params: Params): void {
    const response = params.response as
      | { url?: unknown; status?: unknown; headers?: Record<string, unknown> }
      | undefined;
    if (typeof response?.url !== 'string' || typeof response.status !== 'number') return;
    const header = Object.entries(response.headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
    const until = this.pacer.answered(response.url, response.status, typeof header === 'string' ? header : undefined);
    if (until !== undefined) {
      log(
        `${new URL(response.url).hostname} answered ${response.status}: agents leave it alone until ${new Date(until).toISOString()}`,
      );
    }
  }

  /** A tab opened or changed: each agent that listens hears of it as Chrome would tell it, if it sees the tab. */
  private changed(target: Target): void {
    for (const mine of this.notices.values()) {
      if (mine.get(target.tabId)?.address !== addressOf(target.url)) mine.delete(target.tabId);
    }
    this.tabs.set(target.tabId, target);
    const { targetId } = target;
    for (const [client, announced] of this.discovering) {
      const visible = sees(client, target);
      if (visible && !announced.has(targetId)) {
        announced.add(targetId);
        client.send({ method: 'Target.targetCreated', params: { targetInfo: this.info(target) } });
      } else if (visible) {
        client.send({ method: 'Target.targetInfoChanged', params: { targetInfo: this.info(target) } });
      } else if (announced.delete(targetId)) {
        client.send({ method: 'Target.targetDestroyed', params: { targetId } });
      }
    }
  }

  /** A tab closed; `ours`: the extension closed it itself. */
  private removed(tabId: number, ours: boolean): void {
    for (const mine of this.notices.values()) mine.delete(tabId);
    const tab = this.tabs.get(tabId);
    const targetId = tab?.targetId;
    this.onGone(tabId, tab, this.closing.delete(tabId) || ours);
    this.tabs.delete(tabId);
    this.memory.forgetTab(this.name, tabId);
    if (targetId === undefined) return;
    for (const [client, announced] of this.discovering) {
      if (announced.delete(targetId)) client.send({ method: 'Target.targetDestroyed', params: { targetId } });
    }
  }

  /** A page in an agent's tab asked for a new tab (see guard.ts): it opens in the background, in the agent's group. */
  private openGuarded(tabId: number, payload: unknown): void {
    const url = guardedUrl(payload);
    const agent = this.tabs.get(tabId)?.agent;
    if (url === undefined || agent === undefined) return;
    const refused = this.guardRefusal(agent, url);
    if (refused !== undefined) {
      log(`${agent}: a page asked for a new tab the agent may not open (${refused}); not opened`);
      return;
    }
    const now = Date.now();
    const recent = (this.guardedOpens.get(agent) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= GUARDED_OPENS_PER_MINUTE) {
      log(`${agent}: a page asked for more than ${GUARDED_OPENS_PER_MINUTE} new tabs in a minute; not opened`);
      return;
    }
    this.guardedOpens.set(agent, [...recent, now]);
    this.openTab(agent, url).catch((error: unknown) => log('background tab failed:', error));
  }
}

function sees(client: Client, target: Target): boolean {
  return client.allTabs || target.agent === client.name;
}
