// One agent's connection. The agent speaks Chrome DevTools Protocol as if it were connected to the browser itself; the
// relay answers the browser-wide commands and runs tab commands through the extension.
import { type RawData, WebSocket } from 'ws';
import { isBlank } from '../../extension/src/blank-address.ts';
import type { Browser, Client } from './browser.ts';
import {
  BROWSER_TARGET,
  CdpError,
  type CdpMessage,
  type CdpRequest,
  type Params,
  parseRequest,
  stringParam,
  toCdpError,
} from './cdp.ts';
import {
  COOKIE_CLEARS,
  COOKIE_LISTS,
  deletions,
  heardCookies,
  SITE_DATA_METHODS,
  type SiteDataScope,
  siteDataOpen,
  siteDataRefusal,
  storageEventHeard,
} from './cookies.ts';
import { FETCH_ANSWERS, FetchGuard } from './fetch-guard.ts';
import { sentPaths, withSavedPaths } from './files.ts';
import { checkCommand, covers, redactEvent, SCOPED_DROPS, type ScopedGrant, type Site, Worlds } from './grant.ts';
import { debug } from './log.ts';
import { madeSince, SITE_POWERS_SINCE } from './made-since.ts';
import type { Pace } from './pace.ts';
import { extensionTooOld, PERMISSION_METHODS, permissionChange, permissionsClosed } from './permissions.ts';
import {
  commandWithoutCookies,
  localNetworkRefusal,
  olderExtensionRefusal,
  pairingRefusal,
  shareRefusal,
  verdict,
  webOnlyRefusal,
} from './policy.ts';

/** How long an ended pairing's connection may take to hear why before it is cut. */
const END_GRACE_MS = 250;
/** How many of its tabs' request addresses a scoped pairing's agent keeps, newest last (Network.getResponseBody). */
const KEPT_REQUESTS = 2000;

/** What a paired agent's connection checks before each command. */
export interface PairedConnection {
  /** Why the pairing no longer holds (the message the agent reads), or undefined while it does. */
  ended(): string | undefined;
  /** For a pairing that names its sites: why the browser does not hold them now (the message the agent reads), or
   * undefined while it does. */
  unheld?(): string | undefined;
  /** The sites a pairing that names them is held to (grant.ts): its commands are an allow-list, its events too. */
  readonly sites?: readonly Site[];
  /** Whether the person allowed the first change on this Write site of the pairing (0.13.0): until then the site is
   * held as Read, a Fetch change included (fetch-guard.ts). */
  writeAllowed?(site: string): boolean;
  /** The pairing's upload folder (files.ts, 0.15.0): its `DOM.setFileInputFiles` names only files there. */
  readonly uploads?: string;
  /** The saved path of the newest file the pairing sent from this path on its agent's computer (files.ts), which the
   * browser gets in its place. */
  savedFrom?(from: string): string | undefined;
  /** The Tabrika version the pairing was made under: one made before 0.16.0 is refused cookies and site data until it
   * ends, as it was allowed (cookies.ts), and one made before 0.18.0 a sign-in cookie's value, the copy, cut and paste
   * keys and its sites' permissions (made-since.ts). */
  readonly version?: string;
  /** The pairing's id, by which the browser's extension sets its sites' permissions (permissions.ts, 0.18.0). */
  readonly id?: string;
  /** The relay's own port, which it opens at no host (site-names.ts). */
  readonly ownPort?: number;
}

export class Agent implements Client {
  readonly name: string;
  readonly allTabs: boolean;
  readonly pace: Pace;
  /** Opens and loads web addresses only, and puts no file of the Mac in a form (the MCP server's agents). */
  readonly webOnly: boolean;
  /** A paired agent's pairing: checked before each command, and it opens no local or private network address but one
   * of its sites. */
  private readonly paired: PairedConnection | undefined;
  /** Why it may no longer work (its pairing ended, or the person forgot its name) while its connection is being cut. */
  private endedWhy: string | undefined;
  /** A pairing that names its sites: what it is held to, the worlds it may run in, and its tabs' request addresses. */
  private readonly scope: ScopedGrant | undefined;
  private readonly worlds = new Worlds();
  private readonly requests = new Map<string, string>();
  /** A scoped pairing's paused requests it was shown, and what its answers may do (fetch-guard.ts). */
  private readonly fetch: FetchGuard | undefined;
  /** The sessions a scoped pairing turned Fetch on in: the relay turns it off there when the agent leaves or its
   * pairing ends, so that no request of its tabs waits for it. */
  private readonly fetching = new Set<string>();
  /** The stream handles the relay gave a scoped pairing (Page.printToPDF), each as `<session> <handle>`. */
  private readonly streams = new Set<string>();
  /** A scoped pairing made on 0.16.0 or later: what it reads and changes of cookies and site data (cookies.ts). */
  private readonly siteData: SiteDataScope | undefined;
  private readonly socket: WebSocket;
  /** The browser profile it works in. */
  readonly browser: Browser;
  /** Commands of this agent waiting for their answer. */
  private inFlight = 0;
  /** When this agent's last command got its answer (a monotonic clock): it was at work until then. */
  settledAt = performance.now();

  constructor(
    name: string,
    allTabs: boolean,
    socket: WebSocket,
    browser: Browser,
    pace: Pace = 'fast',
    webOnly = false,
    paired?: PairedConnection,
  ) {
    this.name = name;
    this.allTabs = allTabs;
    this.pace = pace;
    this.webOnly = webOnly;
    this.paired = paired;
    const sites = paired?.sites;
    const powers = madeSince(paired?.version, SITE_POWERS_SINCE);
    const siteData =
      sites === undefined || !siteDataOpen(paired?.version)
        ? undefined
        : {
            agent: name,
            sites,
            signIns: powers,
            writeAllowed: (site: string) => paired?.writeAllowed?.(site) === true,
          };
    this.siteData = siteData;
    this.scope =
      sites === undefined
        ? undefined
        : {
            agent: name,
            sites,
            requestUrl: (requestId) => this.requests.get(requestId),
            ...(paired?.uploads === undefined ? {} : { uploads: paired.uploads }),
            ...(siteData === undefined
              ? {}
              : { siteData: (method: string, params: Params) => siteDataRefusal(siteData, method, params) }),
            ...(powers
              ? {
                  clipboard: true,
                  permission: (method: string, params: Params) => {
                    const read = permissionChange({ agent: name, sites }, method, params);
                    return 'refused' in read ? read.refused : undefined;
                  },
                }
              : {}),
          };
    this.fetch =
      sites === undefined
        ? undefined
        : new FetchGuard(
            name,
            (host) => sites.find((site) => covers(site.host, host.toLowerCase())),
            (site) => paired?.writeAllowed?.(site) === true,
            paired?.ownPort,
          );
    this.socket = socket;
    this.browser = browser;
    browser.join(this);
    socket.on('message', (data) => void this.receive(data));
    socket.on('close', () => {
      this.fetchOff();
      browser.leave(this);
    });
    socket.on('error', () => socket.terminate());
  }

  /** Its pairing names its sites: of its tabs' frames and workers, only those the relay keeps for it reach it
   * (browser.ts, children.ts). */
  get scoped(): boolean {
    return this.scope !== undefined;
  }

  send(message: CdpMessage): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    const heard = this.scope === undefined || !('method' in message) ? message : this.scopedEvent(message);
    if (heard !== undefined) this.socket.send(JSON.stringify(heard));
  }

  /** An event as a scoped pairing's agent hears it (grant.ts): only the Network events listed and the Fetch pauses of
   * its sites, without sign-in headers or cookie fields, no storage event of another site (cookies.ts), and nothing of
   * a world that is not a page's main world or its own. It hears a pause only in a session it turned Fetch on in: one
   * that another agent on the tab asked for is that agent's alone. A pause it is not shown there the relay answers
   * itself (fetch-guard.ts), unless another agent on the tab turned Fetch on too: that agent answers it. */
  private scopedEvent(event: Extract<CdpMessage, { method: string }>): CdpMessage | undefined {
    const session = event.sessionId ?? '';
    if (!this.worlds.event(session, event.method, event.params)) return undefined;
    const paused = event.method === 'Fetch.requestPaused' || event.method === 'Fetch.authRequired';
    if (paused && !this.fetching.has(session)) return undefined;
    const params = (event.params ?? {}) as Params;
    const pause = this.fetch?.heard(session, event.method, params, this.onSite(event.sessionId));
    if (pause !== undefined && pause !== 'show') {
      if (pause !== 'hide' && !this.browser.fetchingBeside(this, session, true)) {
        const { method, params: answer } = pause.answer;
        this.browser
          .command(this, session, method, answer)
          .catch((error: unknown) => debug(this.name, `${method} for a request it was not shown:`, error));
      }
      return undefined;
    }
    const heard = redactEvent(event);
    // a storage event of a site it does not hold (another site's frame in its tab) never reaches it
    if (heard !== undefined && !storageEventHeard(this.scope?.sites ?? [], heard.method, heard.params))
      return undefined;
    if (heard?.method === 'Network.requestWillBeSent') {
      const { requestId, request } = (heard.params ?? {}) as { requestId?: unknown; request?: { url?: unknown } };
      if (typeof requestId === 'string' && typeof request?.url === 'string') {
        this.requests.delete(requestId);
        this.requests.set(requestId, request.url);
        for (const oldest of this.requests.keys()) {
          if (this.requests.size <= KEPT_REQUESTS) break;
          this.requests.delete(oldest);
        }
      }
    }
    return heard;
  }

  close(reason: string): void {
    this.socket.close(1011, closeReason(reason));
  }

  /** It may no longer work (its pairing ended, or the person forgot its name): it runs nothing more, hears why (after
   * the answers already on their way), and its connection is cut a moment later, never left to the closing handshake's
   * 30 seconds, in which the `ws` library would still hand on what the agent sends. */
  end(reason: string): void {
    if (this.endedWhy !== undefined) return;
    this.endedWhy = reason;
    this.fetchOff();
    setImmediate(() => {
      if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1011, closeReason(reason));
      setTimeout(() => this.socket.terminate(), END_GRACE_MS).unref();
    });
  }

  /** Whether a command of this agent waits for its answer: it is at work, however long since it sent anything. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** Whether the browser works for it while it says nothing (browser.ts). */
  get worksOn(): boolean {
    return this.browser.worksFor(this);
  }

  private async receive(data: RawData): Promise<void> {
    const request = parseRequest(data);
    if (!request) return;
    const { id, method, sessionId } = request;
    debug(this.name, method, sessionId === undefined ? '(browser)' : '(tab)');
    const session = sessionId === undefined ? {} : { sessionId };
    this.inFlight++;
    try {
      this.send({ id, ...session, result: (await this.run(request)) ?? {} });
    } catch (error) {
      this.send({ id, ...session, error: toCdpError(error) });
    } finally {
      this.inFlight--;
      this.settledAt = performance.now();
    }
  }

  private async run({ method, params: asked, sessionId }: CdpRequest): Promise<unknown> {
    const params = this.withSentFiles(method, asked);
    // A pairing that ended, or a name the person forgot, runs nothing more, whatever its connection still sends.
    const ended = this.endedWhy ?? this.paired?.ended();
    if (ended !== undefined) {
      this.end(ended); // once its refusal is on its way
      throw new CdpError(ended);
    }
    // A pairing that names its sites runs nothing while the browser does not hold them.
    const unheld = this.paired?.unheld?.();
    if (unheld !== undefined) throw new CdpError(unheld);
    const limited =
      pairingRefusal(method, params) ??
      shareRefusal(method, params) ??
      (this.paired === undefined
        ? undefined
        : localNetworkRefusal(this.name, method, params, this.paired.sites, this.paired.ownPort)) ??
      (this.webOnly ? webOnlyRefusal(method, params) : undefined) ??
      (this.browser.older ? olderExtensionRefusal(method, params) : undefined);
    if (limited !== undefined) throw new CdpError(limited);
    const judged = verdict(method, sessionId === undefined ? 'browser' : 'tab');
    if (judged === 'blocked') {
      if (!PERMISSION_METHODS.has(method)) {
        throw new CdpError(`tabrika: ${method} is blocked: agents never turn off the browser's certificate checks`);
      }
      if (this.scope?.permission === undefined) {
        throw new CdpError(permissionsClosed(method, this.paired !== undefined));
      }
      this.checkScoped(method, params, sessionId);
      return this.changePermission(this.scope, method, params);
    }
    if (judged === 'unknown') {
      throw new CdpError(
        `tabrika: ${method} is not one Tabrika runs (its allow list, src/relay/policy.ts): ask for it in an issue`,
      );
    }
    // A scoped pairing's own allow list, after the relay's. What the relay drops for every agent because it would
    // bring the browser forward, change its windows or change where it saves files is dropped for it too
    // (`SCOPED_DROPS`); the rest of what it drops (closing or crashing the browser) it is refused by name.
    if (judged === 'drop' && (this.scope === undefined || SCOPED_DROPS.has(method))) return {};
    const siteData = SITE_DATA_METHODS.has(method);
    // A pairing that names no sites (only while sites are not required) has no sites to hold cookies and site data to.
    if (siteData && this.paired !== undefined && this.scope === undefined) {
      throw new CdpError(
        `tabrika: ${method} is blocked: a pairing that names no sites never touches cookies or site data`,
      );
    }
    // The extension runs commands in tabs alone: a cookie or storage command sent to the whole browser runs in the
    // agent's newest tab, and is checked against that tab.
    const session = sessionId ?? (siteData ? this.browser.newestSession(this) : undefined);
    if (this.scope !== undefined) this.checkScoped(method, params, session);
    if (judged === 'drop') return {};
    // The relay attaches its tabs' frames and workers itself, each held until the relay has turned off a frame's service
    // worker and lets it run (browser.ts, children.ts): its own auto-attach is answered as done.
    if (this.scope !== undefined && method === 'Target.setAutoAttach') return {};
    if (siteData && session === undefined) {
      throw new CdpError(`tabrika: ${method} runs in a tab: attach to one of your tabs first`);
    }
    if (session === undefined) return this.browserCommand(method, params);
    // before it runs: a request the browser pauses at once, ahead of the answer, finds Fetch on for it; one refused
    // (another agent's Fetch in a frame, browser.ts) leaves it off
    const fetchOn = this.scope !== undefined && method === 'Fetch.enable' && !this.fetching.has(session);
    if (fetchOn) this.fetching.add(session);
    const read = this.siteData === undefined ? undefined : COOKIE_CLEARS.get(method);
    if (read !== undefined && this.siteData !== undefined) return this.clearCookies(session, read, this.siteData);
    const result = await this.browser
      .command(this, session, method, commandWithoutCookies(method, params))
      .catch((error: unknown) => {
        if (fetchOn) this.fetching.delete(session);
        throw error;
      });
    if (method === 'Page.createIsolatedWorld') {
      this.worlds.madeContext(session, (result as { executionContextId?: unknown } | undefined)?.executionContextId);
    }
    if (this.scope !== undefined) this.ranScoped(method, params, session, result);
    // the cookies of its sites alone for a pairing, a sign-in cookie's value only where it may change it (cookies.ts)
    return COOKIE_LISTS.has(method) ? heardCookies(result, this.siteData) : result;
  }

  /** A pairing's Network.clearBrowserCookies or Storage.clearCookies: the relay reads the browser's cookies with `read`,
   * then deletes each one the pairing may change, with its partition key (cookies.ts `deletions`), and no other. */
  private async clearCookies(session: string, read: string, scope: SiteDataScope): Promise<unknown> {
    const cookies = await this.browser.command(this, session, read, {});
    for (const cookie of deletions(scope, cookies)) {
      await this.browser.command(this, session, 'Network.deleteCookies', cookie);
    }
    return {};
  }

  /** A pairing's permission command, once checked: Chrome's debugger has none of them for an extension, so the extension
   * sets the browser's own site settings (permissions.ts). One that does not know how answers nothing. */
  private async changePermission(scope: ScopedGrant, method: string, params: Params): Promise<unknown> {
    const read = permissionChange(scope, method, params);
    if ('refused' in read) throw new CdpError(read.refused);
    const pairing = this.paired?.id ?? '';
    const answer: unknown = await this.browser.link.request('sitePermission', { pairing, change: read.change });
    if (typeof answer !== 'object' || answer === null) throw new CdpError(extensionTooOld(method));
    const { refused } = answer as { refused?: unknown };
    if (refused !== undefined) throw new CdpError(String(refused));
    return {};
  }

  /** A scoped pairing's `DOM.setFileInputFiles` names its files by their paths on its agent's computer: the browser gets
   * the copy the relay saved of each file the agent sent from that path (files.ts), each as the upload rule reads it,
   * every symlink followed, so that the browser opens the path checked and no other. A command that names any other
   * file keeps its paths, and the rule refuses it whole (grant.ts). */
  private withSentFiles(method: string, params: Params): Params {
    const folder = this.scope?.uploads;
    if (method !== 'DOM.setFileInputFiles' || folder === undefined) return params;
    const named = withSavedPaths(params.files, (from) => this.paired?.savedFrom?.(from));
    return { ...params, files: sentPaths(folder, named) ?? named };
  }

  /** Notes what a scoped pairing's command that ran gave it: Fetch off in the session, a paused request answered, a
   * stream handle given or closed. */
  private ranScoped(method: string, params: Params, sessionId: string, result: unknown): void {
    if (method === 'Fetch.disable') this.fetching.delete(sessionId);
    else if (FETCH_ANSWERS.has(method)) this.fetch?.answered(sessionId, params);
    else if (method === 'IO.close' && typeof params.handle === 'string') {
      this.streams.delete(`${sessionId} ${params.handle}`);
    } else if (method === 'Page.printToPDF') {
      const stream = (result as { stream?: unknown } | undefined)?.stream;
      if (typeof stream === 'string') this.streams.add(`${sessionId} ${stream}`);
    }
  }

  /** Turns Fetch off in each session a scoped pairing turned it on in (or in one of them), once: as it leaves, as its
   * pairing ends, or as it detaches from a tab. Not where another session on the tab still has it on: the tab has one
   * Fetch, and that session's requests still wait for its answers. As the pairing goes, its own other sessions go too,
   * so only another agent's session keeps Fetch on; as it detaches one session, its own other session on the tab
   * keeps it on as well. */
  private fetchOff(only?: string): void {
    const leaving = only === undefined;
    for (const session of leaving ? [...this.fetching] : [only]) {
      if (!this.fetching.delete(session) || this.browser.fetchingBeside(this, session, leaving)) continue;
      this.browser
        .relayCommand(this, session, 'Fetch.disable', {})
        .catch((error: unknown) => debug(this.name, 'Fetch.disable as it left:', error));
    }
  }

  /** Whether the tab of a session, or the frame or worker the relay kept for it (children.ts), is on one of a scoped
   * pairing's sites, or on about:blank (or not known yet). */
  private onSite(sessionId: string | undefined): boolean {
    const url = sessionId === undefined ? undefined : this.browser.tabUrl(this, sessionId);
    const host = url === undefined ? '' : tabHostOf(url);
    return host === '' || (this.scope?.sites.some((site) => covers(site.host, host.toLowerCase())) ?? false);
  }

  /** Refuses what a scoped pairing may not run (grant.ts `checkCommand`), and notes the worlds it makes. */
  private checkScoped(method: string, params: Params, sessionId: string | undefined): void {
    if (this.scope === undefined) return;
    const session = sessionId ?? '';
    const url = sessionId === undefined ? undefined : this.browser.tabUrl(this, sessionId);
    const tabHost = url === undefined ? undefined : tabHostOf(url);
    const refused = checkCommand(
      {
        ...this.scope,
        context: (context) => this.worlds.allows(session, context),
        worldName: (name) => this.worlds.hasName(name),
        fetch: (answer, answerParams) =>
          this.fetch === undefined
            ? `tabrika: ${this.name} has no paused request`
            : this.fetch.refusal(session, answer, answerParams),
        stream: (handle) => typeof handle === 'string' && this.streams.has(`${session} ${handle}`),
      },
      method,
      params,
      tabHost,
    );
    if (refused !== undefined) throw new CdpError(refused);
    if (method === 'Page.createIsolatedWorld' || method === 'Page.addScriptToEvaluateOnNewDocument') {
      this.worlds.made(params.worldName);
    }
  }

  /** The browser-wide commands agents send, answered as Chrome would for a browser holding the tabs the agent sees. */
  private async browserCommand(method: string, params: Params): Promise<unknown> {
    switch (method) {
      case 'Browser.getVersion': {
        const { userAgent } = this.browser.link;
        const product = /Chrome\/[\d.]+/.exec(userAgent)?.[0] ?? 'Chrome';
        return { protocolVersion: '1.3', product, revision: '', userAgent, jsVersion: '' };
      }
      case 'Target.setDiscoverTargets':
        await this.browser.discover(this, params.discover === true);
        return {};
      case 'Target.getTargets':
        return { targetInfos: (await this.browser.targets(this)).map((target) => this.browser.info(target)) };
      case 'Target.getTargetInfo': {
        if (params.targetId === undefined) return { targetInfo: BROWSER_TARGET };
        return { targetInfo: this.browser.info(await this.browser.target(this, stringParam(params, 'targetId'))) };
      }
      case 'Target.attachToTarget':
        if (params.flatten !== true) throw new CdpError('tabrika supports flat sessions only (flatten: true)');
        return { sessionId: await this.browser.attach(this, stringParam(params, 'targetId')) };
      case 'Target.detachFromTarget': {
        const session = stringParam(params, 'sessionId');
        this.fetchOff(session);
        this.browser.detach(this, session);
        return {};
      }
      case 'Target.createTarget': {
        // Always a background tab in the agent's group, whatever the agent asks for.
        const url = typeof params.url === 'string' && params.url !== '' ? params.url : 'about:blank';
        return { targetId: (await this.browser.openTab(this.name, url, this.pace)).targetId };
      }
      case 'Target.closeTarget': {
        const target = await this.browser.target(this, stringParam(params, 'targetId'));
        if (target.agent !== this.name) throw new CdpError('tabrika: an agent can close only its own tabs');
        await this.browser.closeTab(target.tabId);
        return { success: true };
      }
      case 'Target.setAutoAttach':
        return {}; // agents attach to the tabs they choose
      default:
        throw new CdpError(`tabrika: ${method} is not available for the whole browser; send it to a tab`);
    }
  }
}

/** A tab's address as a scoped pairing's commands are checked against it (grant.ts `checkCommand`): its host for a web
 * address, empty for about:blank (or an address not known yet), else its scheme, which is no site. */
function tabHostOf(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.hostname.replace(/\.$/, '');
    return isBlank(url) ? '' : parsed.protocol;
  } catch {
    return url === '' ? '' : 'an address that cannot be read';
  }
}

/** A WebSocket close reason fits in 123 bytes of UTF-8: a longer one is cut, never at half a character. */
function closeReason(reason: string): string {
  const characters = [...reason];
  while (Buffer.byteLength(characters.join('')) > 123) characters.pop();
  return characters.join('');
}
