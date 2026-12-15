// The relay: the browsers whose extension is connected, and the two ways in. Extensions come through the host's
// socket; agents come over WebSocket on 127.0.0.1, with the token in an `Authorization: Bearer` header.
import { timingSafeEqual } from 'node:crypto';
import { chmodSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createSocketServer, type Socket, type Server as SocketServer } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { compare, VERSION } from '../version/version.ts';
import { Agent } from './agent.ts';
import { Browser } from './browser.ts';
import { type Config, proofOf } from './config.ts';
import { ExtensionLink } from './link.ts';
import { log } from './log.ts';
import { Memory } from './memory.ts';
import { type Pace, Pacer } from './pace.ts';
import { reloadAsk } from './reload-ask.ts';

/** Screenshots and PDFs of long pages are large. */
const MAX_PAYLOAD = 512 * 1024 * 1024;
const AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Names an object already answers to: never an agent's, so no name reaches into the relay's own records. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);
const isAgentName = (name: string): boolean => AGENT_NAME.test(name) && !RESERVED.has(name);
const NONCE = /^[0-9a-f]{32,128}$/;
const ROUTE = /^\/(devtools\/browser|done|downloads|status|proof)(?:\/([^/]+))?$/;

/** Whether an extension's version is older than the relay's; an extension older than 0.2.0 sends none. */
function isOlder(extension: string, relay: string): boolean {
  try {
    return extension === '' || compare(extension, relay) < 0;
  } catch {
    return false; // not a version we know how to order: leave it
  }
}

/** What `/status` answers. A relay older than 0.2.0 answered `{ browsers: string[] }`. */
export interface RelayStatus {
  relay: string;
  /** When this relay started; with each browser's `since`, a command sees that its agent's connection is from before. */
  started?: string;
  browsers: { name: string; version: string; since?: string; build?: string; needsReload?: boolean }[];
  /** Agents connected now (none from a relay older than 0.2.0). */
  agents?: number;
  /** Asked for one agent: the browser it would work in now, or null while that browser is not connected (it may be
   * reconnecting after a restart: the agent waits for it). */
  agent?: { browser: string | null; since?: string; several?: string[]; notices?: string[] };
}

/** A request from one of this user's programs. Every route but `proof` needs the token. */
type Route =
  | { kind: 'connect'; agent: string; browser: string | undefined; allTabs: boolean; pace: Pace; webOnly: boolean }
  | { kind: 'done'; agent: string }
  | { kind: 'downloads'; agent: string }
  | { kind: 'status'; agent: string | undefined; browser: string | undefined }
  | { kind: 'proof'; nonce: string };

/** How the relay learns that its folder holds newer code, and what it does then (src/relay/main.ts: exit, and launchd
 * starts it again on the new code). */
export interface RelayOptions {
  /** The version the folder holds now, read from disk. */
  folderVersion?: () => string;
  /** The fingerprint of the extension code the folder holds built now (src/version/build.ts), if any. */
  folderBuild?: () => string | undefined;
  /** The fingerprint of the relay's own code in the folder now: read when the relay starts and again to compare. */
  folderCode?: () => string;
  /** Called once no agent is at work (none connected, or all silent for `IDLE_MS`) and the folder holds other code than
   * the one running. */
  onStale?: () => void;
  /** Tells the person something only they can do (a notification on the Mac). */
  notify?: (text: string) => void;
  /** How long no agent must be connected before newer code is taken (`QUIET_MS`). */
  quietMs?: number;
  /** How long connected agents must have sent nothing before newer code is taken under them (`IDLE_MS`). */
  idleMs?: number;
  /** How long a command the relay sends itself may take (browser.ts, `OWN_COMMAND_MS`). */
  ownCommandMs?: number;
}

/** One command of an agent connects several times in a row: newer code waits until none has been connected this long,
 * so an update never lands between two connections of one command. */
export const QUIET_MS = 10_000;

/** An agent connected but silent this long is not at work: newer code is taken under it, its connection closed, and
 * it reconnects and resumes on its next command (src/cli/resume.ts). Without it, one idle agent's open connection would
 * hold every update back for good. Only what agents send counts: a page's events to an idle agent never do. */
export const IDLE_MS = 10 * 60_000;

/** How long agents closed for an update may take to say goodbye before their connections are cut. */
const CLOSE_GRACE_MS = 2_000;

/** How often the person is told again about one browser. */
const NOTIFY_EVERY_MS = 60 * 60_000;

export class Relay {
  private readonly config: Config;
  private readonly options: RelayOptions;
  private readonly started = new Date().toISOString();
  /** The fingerprint of the code this relay runs, read from the folder when it started. */
  private readonly code: string | undefined;
  /** When the person was last told about each browser. */
  private readonly told = new Map<string, number>();
  /** Set once the relay closes: an ask cut short by it says nothing about the extension. */
  private closing = false;
  /** Runs once no agent has been connected for `QUIET_MS`: the moment to take newer code. */
  private quiet: NodeJS.Timeout | undefined;
  /** When an agent last sent the relay anything, or connected (a monotonic clock: the Mac's sleep never counts). */
  private heard = performance.now();
  /** The agents connected now. */
  private readonly agents = new Set<Agent>();
  /** Silent agents were closed for an update: new connections wait for it (503, the CLI tries again). */
  private updating = false;
  /** The relay has called `onStale`: once. */
  private restarting = false;
  /** Browsers that kept their extension for this code when asked (a tab debugged): never a reason to close agents. */
  private readonly kept = new WeakMap<Browser, string>();
  /** Looks, every so often, for newer code under agents that have been silent for `IDLE_MS`. */
  private idle: NodeJS.Timeout | undefined;
  /** How fast agents load each site's pages, across every browser (pace.ts). */
  private readonly pacer = new Pacer();
  /** Each agent's look of its tabs, kept beyond its connection and this relay's run (memory.ts). */
  private readonly memory: Memory;
  private readonly browsers: Browser[] = [];
  private readonly http: Server;
  private readonly sockets: SocketServer;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  constructor(config: Config, options: RelayOptions = {}) {
    this.code = options.folderCode?.();
    this.config = config;
    this.options = options;
    this.memory = new Memory(join(config.home, 'memory.json'));
    this.http = createServer((req, res) => void this.serve(req, res));
    this.http.on('upgrade', (req, socket, head) => {
      try {
        this.upgrade(req, socket, head);
      } catch (error) {
        // one bad connection never takes the relay, and every agent's session, down with it
        log('refused a connection:', error);
        socket.destroy();
      }
    });
    this.sockets = createSocketServer((socket) => void this.connectExtension(socket));
  }

  async listen(): Promise<void> {
    // Private before anything listens: the folder that will hold the socket, whatever it was made with.
    chmodSync(this.config.home, 0o700);
    // The port first: when another relay runs, it fails here, before this relay takes the other's socket.
    await new Promise<void>((resolve, reject) => {
      this.http.once('error', reject).listen(this.config.port, '127.0.0.1', resolve);
    });
    rmSync(this.config.socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.sockets.once('error', reject).listen(this.config.socketPath, resolve);
    });
    // Only this user reaches the socket, whatever the umask: the folder holding it is private too (above).
    chmodSync(this.config.socketPath, 0o600);
    log(`Tabrika relay on 127.0.0.1:${this.config.port}, extensions on ${this.config.socketPath}`);
    const idleMs = this.options.idleMs ?? IDLE_MS;
    this.idle = setInterval(() => this.takeNewerCodeUnderIdleAgents(idleMs), Math.min(60_000, idleMs / 2));
    this.idle.unref();
  }

  /** Newer code for this relay or an extension that can take it, and agents connected but silent for `idleMs` with no
   * command waiting: closes their connections and holds new ones back (503) until the quiet rule has restarted the relay
   * or asked the extensions to reload, as when the last agent leaves. */
  private takeNewerCodeUnderIdleAgents(idleMs: number): void {
    if (this.closing || this.updating || this.wss.clients.size === 0) return;
    const agents = [...this.agents];
    const lastWork = Math.max(this.heard, ...agents.map((agent) => agent.settledAt));
    if (performance.now() - lastWork < idleMs || agents.some((agent) => agent.busy)) return;
    const reloadable = this.browsers.some(
      (browser) => !browser.needsReload && this.kept.get(browser) !== this.reloadKey() && this.extensionStale(browser),
    );
    if (!this.relayStale() && !reloadable) return;
    log(
      `no agent has sent anything for ${Math.round(idleMs / 60_000)} min: closing their connections to take newer code; each reconnects on its next command`,
    );
    this.updating = true;
    const closed = [...this.wss.clients];
    for (const client of closed) client.close(1012, 'tabrika is updating');
    setTimeout(() => {
      for (const client of closed) client.terminate();
    }, CLOSE_GRACE_MS).unref();
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.quiet);
    clearInterval(this.idle);
    for (const client of this.wss.clients) client.terminate();
    for (const browser of this.browsers) browser.link.close();
    await Promise.all([
      new Promise((resolve) => this.http.close(resolve)),
      new Promise((resolve) => this.sockets.close(resolve)),
    ]);
  }

  browserNames(): string[] {
    return this.browsers.map(({ name }) => name);
  }

  /** The relay's version, each connected browser with its extension's version, and how many agents are connected. */
  status(agent?: string, browserName?: string): RelayStatus {
    const browsers = this.browsers.map(({ name, version, since, build, needsReload }) => ({
      name,
      version,
      since,
      build,
      ...(needsReload ? { needsReload } : {}),
    }));
    const status: RelayStatus = { relay: VERSION, started: this.started, browsers, agents: this.wss.clients.size };
    if (agent === undefined) return status;
    const browser = this.pick(browserName, agent);
    if (browser !== undefined) {
      const notices = this.browsers.flatMap((each) => each.noticesOf(agent));
      return {
        ...status,
        agent: { browser: browser.name, since: browser.since, ...(notices.length > 0 ? { notices } : {}) },
      };
    }
    const several = browserName === undefined ? [] : this.matching(browserName).map(({ name }) => name);
    return { ...status, agent: several.length > 1 ? { browser: null, several } : { browser: null } };
  }

  /** An extension that runs other code than the folder holds built (an older version, or the same version built from
   * other code) reloads itself from the folder and connects again, once per build. A reload cuts every connection to
   * that browser, so it is asked only once no agent is at work (none connected, or all silent for `IDLE_MS`, each then
   * reconnecting on its next command; an update never cuts a command off), and again each
   * time the last agent leaves. One that cannot reload itself (before 0.2.0, an early 0.2.0 build that does not know the
   * request, or one that reloaded for this build and still runs other code) is marked, and the person is told the one
   * click. A browser that leaves, or this relay closing, before the answer says nothing: it is asked again. */
  private askToReload(browser: Browser): void {
    if (browser.version === '') {
      this.cannotReload(browser);
      return;
    }
    if (this.wss.clients.size > 0 || this.closing || !this.extensionStale(browser)) return;
    const build = this.options.folderBuild?.();
    const key = this.reloadKey();
    browser.link
      .request('reload', build === undefined ? { version: key } : { version: key, build })
      .then((reloads) => {
        if (typeof reloads === 'boolean') {
          log(`${browser.name}: ${reloads ? 'reloads' : 'keeps'} its extension for ${key}`);
          if (!reloads) this.kept.set(browser, key);
        } else this.cannotReload(browser);
      })
      .catch((error: unknown) => {
        if (this.closing || !this.browsers.includes(browser)) return;
        log(`${browser.name}: could not reload its extension:`, error);
        this.cannotReload(browser);
      });
  }

  /** The extension cannot reload itself: agents are refused in that browser and the person is told, at most hourly. */
  private cannotReload(browser: Browser): void {
    browser.needsReload = true;
    const text = reloadAsk(browser.name);
    log(text);
    const last = this.told.get(browser.name);
    if (last !== undefined && Date.now() - last < NOTIFY_EVERY_MS) return;
    this.told.set(browser.name, Date.now());
    this.options.notify?.(text);
  }

  /** Once no agent is connected (the last one left, or the silent ones were closed), a relay whose folder holds newer
   * code makes way for it, once; the browsers' extensions then reconnect and reload themselves for it. */
  restartIfStale(): boolean {
    if (this.restarting || this.wss.clients.size > 0 || this.options.onStale === undefined || !this.relayStale()) {
      return false;
    }
    this.restarting = true;
    const folder = this.options.folderVersion?.() ?? VERSION;
    log(`the folder holds ${folder === VERSION ? 'other code' : folder} and no agent is connected: restarting on it`);
    this.options.onStale();
    return true;
  }

  /** The code an extension is asked to reload for: the version, and the build when the folder has one. */
  private reloadKey(): string {
    const build = this.options.folderBuild?.();
    return build === undefined ? VERSION : `${VERSION}+${build}`;
  }

  /** Whether the folder holds other code for this relay than the code it runs. */
  private relayStale(): boolean {
    const { folderVersion, folderCode, onStale } = this.options;
    if (onStale === undefined) return false;
    return (folderVersion?.() ?? VERSION) !== VERSION || (folderCode?.() ?? this.code) !== this.code;
  }

  /** Whether the folder holds newer code for this browser's extension than it runs, which it can be asked to load. */
  private extensionStale(browser: Browser): boolean {
    if (browser.version === '') return false;
    const build = this.options.folderBuild?.();
    return isOlder(browser.version, VERSION) || (build !== undefined && browser.build !== build);
  }

  /** The browser an agent asked for by name (any part of it, e.g. "brave"); else the one it already works in, even if
   * another connected first after a restart (none yet: the agent waits for it); else the first one connected. */
  /** The browsers whose name holds `name`: the one named exactly when there is one. */
  private matching(name: string): Browser[] {
    const wanted = name.toLowerCase();
    const exact = this.browsers.filter((browser) => browser.name.toLowerCase() === wanted);
    return exact.length > 0 ? exact : this.browsers.filter((browser) => browser.name.toLowerCase().includes(wanted));
  }

  private pick(name: string | undefined, agent: string): Browser | undefined {
    const home = this.memory.homeOf(agent);
    if (name !== undefined) {
      // Several profiles may match ("chrome"): the one the agent works in, else none, never a guess between accounts.
      const found = this.matching(name);
      return found.length === 1 ? found[0] : found.find((browser) => browser.name === home);
    }
    // A new agent goes to a browser it can work in, when there is one.
    if (home === undefined) return this.browsers.find((browser) => !browser.needsReload) ?? this.browsers[0];
    const same = this.browsers.find((browser) => browser.name === home);
    if (same !== undefined) return same;
    // The home was named before its extension named its profile: the one profile of that browser is it.
    const base = (name: string) => name.replace(/ \(.*\)$/, '');
    const kin = this.browsers.filter((browser) => base(browser.name) === base(home));
    return kin.length === 1 ? kin[0] : undefined;
  }

  private async connectExtension(socket: Socket): Promise<void> {
    const link = new ExtensionLink(socket);
    try {
      await link.ready;
    } catch (error) {
      log('extension refused:', error);
      link.close();
      return;
    }
    const browser = new Browser(link, this.memory, this.pacer, this.options.ownCommandMs);
    this.browsers.push(browser);
    log(`${browser.name} connected, extension ${browser.version || 'older than 0.2.0'}`);
    this.askToReload(browser);
    link.onClose = () => {
      this.browsers.splice(this.browsers.indexOf(browser), 1);
      browser.close();
      log(`${browser.name} disconnected`);
    };
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const route = this.route(req);
    if (route?.kind !== 'connect') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const browser = this.pick(route.browser, route.agent);
    if (!browser) {
      const several = route.browser === undefined ? [] : this.matching(route.browser);
      if (several.length > 1) {
        const names = several.map(({ name }) => name).join(', ');
        socket.end(`HTTP/1.1 409 Conflict\r\n\r\ntabrika: several browsers match "${route.browser}": ${names}\n`);
        return;
      }
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: no browser is connected; is the extension on?\n');
      return;
    }
    if (browser.needsReload) {
      socket.end(`HTTP/1.1 409 Conflict\r\n\r\ntabrika: ${reloadAsk(browser.name)}\n`);
      return;
    }
    if (this.updating) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika is updating: try again in a few seconds\n');
      return;
    }
    this.memory.setHome(route.agent, browser.name);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      clearTimeout(this.quiet); // someone works again: newer code waits
      this.heard = performance.now();
      ws.on('message', () => {
        this.heard = performance.now();
      });
      const connected = new Agent(route.agent, route.allTabs, ws, browser, route.pace, route.webOnly);
      this.agents.add(connected);
      log(
        `${route.agent} connected to ${browser.name}${route.allTabs ? ', all tabs' : ''}${route.webOnly ? ', web only' : ''}`,
      );
      ws.on('close', () => {
        this.agents.delete(connected);
        log(`${route.agent} left`);
        if (this.wss.clients.size > 0) return;
        // Once nobody has worked for a while: the moment to take newer code, in this relay first (the new one asks the
        // extensions as they connect again), else in the extensions.
        clearTimeout(this.quiet);
        this.quiet = setTimeout(() => {
          this.updating = false; // agents may connect again: to this relay, or to the new one it restarts as
          if (this.wss.clients.size > 0 || this.closing || this.restartIfStale()) return;
          for (const browser of this.browsers) this.askToReload(browser);
        }, this.options.quietMs ?? QUIET_MS);
      });
    });
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let status = 200;
    let body: unknown;
    try {
      const route = this.route(req);
      if (route?.kind === 'proof' && req.method === 'GET') body = { proof: proofOf(this.config.token, route.nonce) };
      else if (route?.kind === 'status' && req.method === 'GET') body = this.status(route.agent, route.browser);
      else if (route?.kind === 'done' && req.method === 'POST') body = { closed: await this.done(route.agent) };
      else if (route?.kind === 'downloads' && req.method === 'GET') {
        body = { downloads: this.browsers.flatMap((browser) => browser.downloadsOf(route.agent)) };
      } else [status, body] = [404, { error: 'not found' }];
    } catch (error) {
      log('request failed:', error);
      [status, body] = [500, { error: error instanceof Error ? error.message : String(error) }];
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  /** The agent is done: its tabs close, in every browser. A browser that fails is skipped. */
  private async done(agent: string): Promise<number> {
    this.memory.forgetAgent(agent);
    const closed = await Promise.allSettled(
      this.browsers.map(async (browser) => {
        const tabs = await browser.tabsOf(agent);
        const results = await Promise.allSettled(tabs.map((target) => browser.closeTab(target.tabId)));
        return results.filter(({ status }) => status === 'fulfilled').length;
      }),
    );
    let total = 0;
    for (const result of closed) {
      if (result.status === 'fulfilled') total += result.value;
      else log(`${agent} done: a browser failed:`, result.reason);
    }
    log(`${agent} done: closed ${total} tab(s)`);
    return total;
  }

  /**
   * `/devtools/browser/<agent>[?browser=<name>][&tabs=all]`, `/done/<agent>`, `/downloads/<agent>`, `/status` or
   * `/proof/<nonce>`, from this
   * user's own programs only: never from a web page (it sends an Origin) or through another host name (DNS rebinding).
   */
  private route(req: IncomingMessage): Route | undefined {
    const hosts = [`127.0.0.1:${this.config.port}`, `localhost:${this.config.port}`];
    if (req.headers.origin !== undefined || !hosts.includes(req.headers.host ?? '')) return undefined;
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://relay');
    const [, kind, value = ''] = ROUTE.exec(pathname) ?? [];
    if (kind === 'proof') return NONCE.test(value) ? { kind: 'proof', nonce: value } : undefined;
    if (!this.isToken(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')) return undefined;
    if (kind === 'status') {
      const agent = searchParams.get('agent') ?? undefined;
      if (value !== '' || (agent !== undefined && !isAgentName(agent))) return undefined;
      return { kind: 'status', agent, browser: searchParams.get('browser') ?? undefined };
    }
    if (kind === undefined || !isAgentName(value)) return undefined;
    if (kind === 'done') return { kind: 'done', agent: value };
    if (kind === 'downloads') return { kind: 'downloads', agent: value };
    const browser = searchParams.get('browser') ?? undefined;
    const pace = searchParams.get('pace') === 'polite' ? 'polite' : 'fast';
    const webOnly = searchParams.get('web') === 'only';
    return { kind: 'connect', agent: value, browser, allTabs: searchParams.get('tabs') === 'all', pace, webOnly };
  }

  private isToken(candidate: string): boolean {
    const given = Buffer.from(candidate);
    return given.length === this.config.token.length && timingSafeEqual(given, this.config.token);
  }
}
