// The relay: the browsers whose extension is connected, and the two ways in. Extensions come through the host's link
// (extension-link.ts); agents come over WebSocket on 127.0.0.1, with the token in an `Authorization: Bearer` header.
import { timingSafeEqual } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { whenText } from '../../extension/src/pairing.ts';
import type { Event, PairingItem } from '../../extension/src/protocol.ts';
import { compare, VERSION } from '../version/version.ts';
import { Agent } from './agent.ts';
import { Browser } from './browser.ts';
import { type Config, proofOf, savedMeetingPoint } from './config.ts';
import { type ExtensionListener, listenForExtensions, listenOn } from './extension-link.ts';
import { ExtensionLink } from './link.ts';
import { log } from './log.ts';
import { Memory } from './memory.ts';
import { type Pace, Pacer } from './pace.ts';
import {
  DEFAULT_FOR_MS,
  isPairingId,
  MISMATCH,
  type Pairing,
  PairingError,
  Pairings,
  type PromptState,
} from './pairing.ts';
import { reloadAsk } from './reload-ask.ts';
import {
  BrowserEnd,
  linkBrowserSeat,
  type MeetingPoint,
  type MeetingPointSource,
  meetingPointFrom,
  UNCONFIRMED,
} from './remote.ts';

/** Screenshots and PDFs of long pages are large. */
const MAX_PAYLOAD = 512 * 1024 * 1024;
const AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Names an object already answers to: never an agent's, so no name reaches into the relay's own records. */
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);
const isAgentName = (name: string): boolean => AGENT_NAME.test(name) && !RESERVED.has(name);
const NONCE = /^[0-9a-f]{32,128}$/;
const ROUTE = /^\/(devtools\/browser|done|downloads|status|proof|pairings|unpair|meeting-point|stop)(?:\/([^/]+))?$/;
/** `/pair` (ask), `/pair/<id>` (the link's page), `/pair/<id>/state` and `/pair/<id>/ack` (the asker's). */
const PAIR_ROUTE = /^\/pair(?:\/([^/]+)(?:\/(state|ack))?)?$/;
/** The largest body a request may carry. */
const MAX_BODY = 4096;

/** What the relay serves at a pairing link's address: the same for every id, and nothing to act on. A browser with
 * Tabrika 0.7.0 or later replaces it with the extension's own page before the person reads it. */
const PAIR_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tabrika pairing link</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
</head><body><h1>Open this link where Tabrika is installed</h1><p>This is a Tabrika pairing link. It lets an agent use the
browser profile where you open it, once you click Allow. Open it in Chrome, Brave or Edge on the computer where Tabrika
0.7.0 or later is installed. Nothing happens until you click Allow there.</p></body></html>
`;

/** Who a request comes from: the relay token, or a pairing's token. */
type Auth = { by: 'token' } | { by: 'pairing'; pairing: Pairing };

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

/** A request from one of this user's programs. `proof` and the pairing routes need no token; `pairState` and
 * `pairAck` need the asker's claim; the rest need the relay token or a pairing's token (`auth`). */
type Route =
  | {
      kind: 'connect';
      agent: string;
      browser: string | undefined;
      allTabs: boolean;
      pace: Pace;
      webOnly: boolean;
      auth: Auth;
    }
  | { kind: 'done'; agent: string; auth: Auth }
  | { kind: 'downloads'; agent: string; auth: Auth }
  | { kind: 'status'; agent: string | undefined; browser: string | undefined; auth: Auth }
  | { kind: 'proof'; nonce: string; pairing: string | undefined }
  | { kind: 'pair' }
  | { kind: 'pairPage' }
  | { kind: 'pairState' | 'pairAck'; id: string; claim: string }
  | { kind: 'pairings' }
  | { kind: 'unpair'; agent: string }
  | { kind: 'meetingPoint' }
  | { kind: 'stop' }
  | { kind: 'unauthorized' }
  | { kind: 'refused'; reason: string; unconfirmed?: true };

/** How the relay learns that its folder holds newer code, and what it does then (src/relay/main.ts: exit, and launchd
 * starts it again on the new code; on Windows the relay starts its replacement itself first). */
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
  /** Tells the person something only they can do (a notification). */
  notify?: (text: string) => void;
  /** Called once `POST /stop` is answered (src/relay/main.ts: close, then exit 0); without it the relay closes. */
  onStop?: () => void;
  /** The wall clock pairings lapse by (tests move it). */
  clock?: () => number;
  /** How long no agent must be connected before newer code is taken (`QUIET_MS`). */
  quietMs?: number;
  /** How long connected agents must have sent nothing before newer code is taken under them (`IDLE_MS`). */
  idleMs?: number;
  /** How long a command the relay sends itself may take (browser.ts, `OWN_COMMAND_MS`). */
  ownCommandMs?: number;
  /** Where remote pairings meet (tests pass one in memory); else the meeting point at each pairing's own host. */
  meetingPoint?: MeetingPointSource;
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
  /** Agents paired with one browser profile by a link the person allowed (pairing.ts). */
  private readonly pairings: Pairings;
  /** The tabs showing each pairing link's page, to update when it is answered or runs out. */
  private readonly prompts = new Map<string, { browser: Browser; tabId: number }[]>();
  /** The connections of each live pairing, closed when it ends. */
  private readonly pairedAgents = new Map<string, Set<Agent>>();
  /** Ends pairings past their time, every second. */
  private sweeper: NodeJS.Timeout | undefined;
  /** The meeting points of live remote pairings, by host. */
  private readonly meetingPoints = new Map<string, MeetingPoint>();
  /** The relay's end of each remote pairing the person allowed (remote.ts). */
  private readonly remotes = new Map<string, BrowserEnd>();
  /** Where each remote pairing that is not confirmed yet stands, for its page; and the number it shows. */
  private readonly remoteSteps = new Map<string, { state: PromptState; check?: string }>();
  /** The connections that came through the meeting point, and the pairing each belongs to. */
  private readonly tunnelled = new WeakMap<object, string>();
  private readonly browsers: Browser[] = [];
  private readonly http: Server;
  private extensions: ExtensionListener | undefined;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  constructor(config: Config, options: RelayOptions = {}) {
    this.code = options.folderCode?.();
    this.config = config;
    this.options = options;
    this.memory = new Memory(join(config.home, 'memory.json'));
    this.pairings = new Pairings(join(config.home, 'pairings.json'), options.clock, (pairing) => {
      void this.pairingEnded(pairing);
    });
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
  }

  async listen(): Promise<void> {
    // Private before anything listens: the folder that will hold the socket, whatever it was made with. Windows has
    // no such modes: its access list is read at start instead (src/relay/main.ts).
    if (this.config.link !== 'tcp') chmodSync(this.config.home, 0o700);
    // The port first: when another relay runs, it fails here, before this relay takes the other's link.
    await listenOn(this.http, this.config.port);
    this.extensions = await listenForExtensions(this.config, (socket) => void this.connectExtension(socket));
    log(`Tabrika relay on 127.0.0.1:${this.config.port}, extensions on ${this.extensions.where}`);
    const idleMs = this.options.idleMs ?? IDLE_MS;
    this.idle = setInterval(() => this.takeNewerCodeUnderIdleAgents(idleMs), Math.min(60_000, idleMs / 2));
    this.idle.unref();
    this.sweeper = setInterval(() => this.pairings.sweep(), 1000);
    this.sweeper.unref();
    // Confirmed remote pairings meet their agents again through the meeting point.
    for (const pairing of this.pairings.allowed()) if (pairing.remote !== undefined) this.startRemote(pairing);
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
    clearInterval(this.sweeper);
    for (const end of this.remotes.values()) end.stop();
    for (const client of this.wss.clients) client.terminate();
    for (const browser of this.browsers) browser.link.close();
    await Promise.all([new Promise((resolve) => this.http.close(resolve)), this.extensions?.close()]);
  }

  browserNames(): string[] {
    return this.browsers.map(({ name }) => name);
  }

  /** The relay's version, each connected browser with its extension's version, and how many agents are connected. */
  status(agent?: string, browserName?: string, only?: Pairing): RelayStatus {
    if (only !== undefined) return this.pairedStatus(only);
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

  /** What a paired agent sees of the relay: its own browser profile only, when it is connected. */
  private pairedStatus(pairing: Pairing): RelayStatus {
    const browser = this.pairedBrowser(pairing);
    const browsers =
      browser === undefined
        ? []
        : [{ name: browser.name, version: browser.version, since: browser.since, build: browser.build }];
    const status: RelayStatus = { relay: VERSION, started: this.started, browsers, agents: this.wss.clients.size };
    return {
      ...status,
      agent: browser === undefined ? { browser: null } : { browser: browser.name, since: browser.since },
    };
  }

  /** The browser profile a pairing is bound to, when it is connected. */
  private pairedBrowser(pairing: Pairing): Browser | undefined {
    return this.browsers.find((browser) => browser.install !== '' && browser.install === pairing.install);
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
    browser.onPairing = (event) => this.pairingEvent(browser, event);
    this.browsers.push(browser);
    log(`${browser.name} connected, extension ${browser.version || 'older than 0.2.0'}`);
    this.askToReload(browser);
    this.sendPairings(browser);
    link.onClose = () => {
      this.browsers.splice(this.browsers.indexOf(browser), 1);
      browser.close();
      log(`${browser.name} disconnected`);
    };
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const route = this.route(req);
    if (route?.kind === 'refused') {
      socket.end(`HTTP/1.1 403 Forbidden\r\n\r\n${route.reason}\n`);
      return;
    }
    if (route?.kind !== 'connect') {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const pairing = route.auth.by === 'pairing' ? route.auth.pairing : undefined;
    if (pairing === undefined && this.pairings.holding(route.agent) !== undefined) {
      socket.end(`HTTP/1.1 409 Conflict\r\n\r\ntabrika: ${route.agent} is a paired agent's name; pick another\n`);
      return;
    }
    const browser = pairing === undefined ? this.pick(route.browser, route.agent) : this.pairedBrowser(pairing);
    if (!browser && pairing !== undefined) {
      socket.end(
        `HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: the browser this pairing is for (${pairing.browser}) is not connected\n`,
      );
      return;
    }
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
      if (pairing !== undefined) {
        const live = this.pairedAgents.get(pairing.id) ?? new Set<Agent>();
        live.add(connected);
        this.pairedAgents.set(pairing.id, live);
        ws.on('close', () => live.delete(connected));
      }
      log(
        `${route.agent} connected to ${browser.name}${route.allTabs ? ', all tabs' : ''}${route.webOnly ? ', web only' : ''}${pairing === undefined ? '' : ', paired'}`,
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
      const only = (auth: Auth) => (auth.by === 'pairing' ? auth.pairing : undefined);
      if (route?.kind === 'pairPage' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(PAIR_PAGE);
        return;
      }
      if (route?.kind === 'stop' && req.method === 'POST') {
        log('asked to stop');
        // Answered first, so the caller knows it was heard; its pid lets the caller see the relay gone.
        const stop = this.options.onStop ?? (() => void this.close());
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pid: process.pid }), stop);
        return;
      }
      if (route?.kind === 'refused') {
        [status, body] = [403, { error: route.reason, ...(route.unconfirmed ? { unconfirmed: true } : {}) }];
      } else if (route?.kind === 'unauthorized')
        [status, body] = [401, { error: 'tabrika: the relay token is needed' }];
      else if (route?.kind === 'proof' && req.method === 'GET') {
        const proof =
          route.pairing === undefined
            ? proofOf(this.config.token, route.nonce)
            : this.pairings.proof(route.pairing, route.nonce);
        [status, body] = proof === undefined ? [404, { error: 'no such pairing' }] : [200, { proof }];
      } else if (route?.kind === 'status' && req.method === 'GET') {
        body = this.status(route.agent, route.browser, only(route.auth));
      } else if (route?.kind === 'done' && req.method === 'POST') {
        body = { closed: await this.done(route.agent, only(route.auth)) };
      } else if (route?.kind === 'downloads' && req.method === 'GET') {
        const pairing = only(route.auth);
        const browsers =
          pairing === undefined ? this.browsers : [this.pairedBrowser(pairing)].filter((b) => b !== undefined);
        body = { downloads: browsers.flatMap((browser) => browser.downloadsOf(route.agent)) };
      } else if (route?.kind === 'pair' && req.method === 'POST') [status, body] = await this.ask(await readBody(req));
      else if (route?.kind === 'pairState' && req.method === 'GET') {
        const view = isPairingId(route.id) ? this.pairings.claimView(route.id, route.claim) : undefined;
        [status, body] = view === undefined ? [404, { error: 'no such pairing' }] : [200, view];
      } else if (route?.kind === 'pairAck' && req.method === 'POST') {
        const acked = isPairingId(route.id) && this.pairings.ack(route.id, route.claim);
        [status, body] = acked ? [200, { acked }] : [404, { error: 'no such pairing' }];
      } else if (route?.kind === 'pairings' && req.method === 'GET') {
        body = {
          pairings: [...this.pairings.waiting(), ...this.pairings.allowed()].map(
            ({ id, agent, state, browser, until }) => ({
              id,
              agent,
              state,
              ...(browser === undefined ? {} : { browser }),
              ...(until === undefined ? {} : { until }),
            }),
          ),
        };
      } else if (route?.kind === 'unpair' && req.method === 'POST') {
        const pairing = this.pairings.holding(route.agent);
        if (pairing !== undefined) await this.endPairing(pairing, 'ended by tabrika unpair');
        body = { ended: pairing === undefined ? 0 : 1 };
      } else if (route?.kind === 'meetingPoint' && req.method === 'POST') {
        // `tabrika meeting-point` saved or removed the address: every browser hears it now
        for (const browser of this.browsers) this.sendPairings(browser);
        body = { meetingPoint: savedMeetingPoint(this.config.home) ?? null };
      } else [status, body] = [404, { error: 'not found' }];
    } catch (error) {
      if (error instanceof PairingError) [status, body] = [error.status, { error: error.message }];
      else {
        log('request failed:', error);
        [status, body] = [500, { error: error instanceof Error ? error.message : String(error) }];
      }
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  /** `POST /pair` `{"agent","forMs"?}`: a new pairing waiting for the person. Anyone on the Mac may ask; only the
   * person's click on the extension's page answers. */
  private async ask(body: unknown): Promise<[number, unknown]> {
    const { agent, forMs, expect } = (typeof body === 'object' && body !== null ? body : {}) as {
      agent?: unknown;
      forMs?: unknown;
      expect?: unknown;
    };
    if (typeof agent !== 'string' || !isAgentName(agent)) return [400, { error: 'tabrika: name the agent to pair' }];
    if (forMs !== undefined && typeof forMs !== 'number') return [400, { error: 'tabrika: forMs is a number' }];
    if (expect !== undefined && typeof expect !== 'string')
      return [400, { error: 'tabrika: expect is a browser name' }];
    if ([...this.agents].some((each) => each.name === agent && !this.isPaired(each))) {
      return [409, { error: `tabrika: an agent named ${agent} is connected with the relay token; pick another name` }];
    }
    // A name with tabs left open (an agent that never ran `tabrika done`) would hand them to the paired agent.
    const leftIn = await this.browsersWithTabsOf(agent);
    if (leftIn.length > 0) {
      return [409, { error: `tabrika: tabs of ${agent} are still open in ${leftIn.join(', ')}; pick another name` }];
    }
    const { pairing, code, claim } = this.pairings.ask(agent, forMs ?? DEFAULT_FOR_MS, expect);
    log(`${agent}: a pairing link is out (${pairing.id}), waiting 10 minutes for the person`);
    const link = `http://127.0.0.1:${this.config.port}/pair/${pairing.id}#${code}`;
    return [201, { id: pairing.id, link, claim, codeUntil: pairing.codeUntil }];
  }

  /** The browsers where tabs of this agent name are open; a browser that does not answer counts as none. */
  private async browsersWithTabsOf(agent: string): Promise<string[]> {
    const found = await Promise.all(
      this.browsers.map(async (browser) =>
        (await browser.tabsOf(agent).catch(() => [])).length > 0 ? browser.name : undefined,
      ),
    );
    return found.filter((name) => name !== undefined);
  }

  private isPaired(agent: Agent): boolean {
    for (const live of this.pairedAgents.values()) if (live.has(agent)) return true;
    return false;
  }

  /** A pairing link opened, answered or ended in a browser. */
  private pairingEvent(
    browser: Browser,
    event: Extract<Event, { event: 'pairOpened' | 'pairAnswer' | 'pairConfirm' | 'pairEnd' }>,
  ): void {
    if (event.event === 'pairConfirm') {
      this.remoteConfirmed(browser, event.id, event.code, event.same).catch((error: unknown) =>
        log(`${browser.name}: a number check failed:`, error),
      );
      return;
    }
    if (event.event === 'pairOpened' && event.remote !== undefined && !this.pairings.has(event.id)) {
      this.remoteOpened(browser, { ...event, remote: event.remote }).catch((error: unknown) =>
        log(`${browser.name}: a remote pairing link failed:`, error),
      );
      return;
    }
    if (event.event === 'pairEnd') {
      const pairing = this.pairings.live(event.id);
      if (pairing !== undefined && pairing.install === browser.install && browser.install !== '') {
        void this.endPairing(pairing, 'the person ended it from the extension menu');
      }
      return;
    }
    if (event.event === 'pairOpened') {
      const shown = this.pairings.prompt(event.id, event.code);
      if (shown.state === 'ask') {
        const tabs = (this.prompts.get(event.id) ?? []).filter(
          (tab) => !(tab.browser === browser && tab.tabId === event.tabId),
        );
        this.prompts.set(event.id, [...tabs, { browser, tabId: event.tabId }]);
      }
      log(`${browser.name}: a pairing link opened in tab ${event.tabId} (${shown.state})`);
      this.sendPrompt(browser, event.tabId, event.id, shown.state, shown.pairing);
      return;
    }
    if (browser.install === '') {
      log(`${browser.name}: a pairing answer from an extension older than 0.7.0 is ignored`);
      return;
    }
    const result = this.pairings.answer(event.id, event.code, event.allow, browser.install, browser.name);
    const pairing = result.pairing;
    if (pairing === undefined) return;
    const tabs = this.prompts.get(event.id) ?? [];
    if (result.state === 'allowed' || result.state === 'refused') {
      this.prompts.delete(event.id);
      const remote = result.state === 'allowed' && pairing.remote !== undefined;
      for (const tab of tabs) {
        const answered = tab.browser === browser;
        this.sendPrompt(
          tab.browser,
          tab.tabId,
          event.id,
          answered ? (remote ? 'connecting' : result.state) : 'used',
          pairing,
        );
      }
      // A remote pairing's page goes on: connecting, then the number to compare.
      if (remote)
        this.prompts.set(
          event.id,
          tabs.filter((tab) => tab.browser === browser),
        );
    }
    if (result.state === 'allowed' && pairing.remote !== undefined) {
      log(`${pairing.agent}: allowed in ${browser.name}; waiting for the agent at ${pairing.remote.host}`);
      this.remoteSteps.set(pairing.id, { state: 'connecting' });
      this.startRemote(pairing, event.code);
      this.sendPairings(browser);
    } else if (result.state === 'allowed') {
      log(`${pairing.agent}: paired with ${browser.name} until ${pairing.until}`);
      this.options.notify?.(
        `Tabrika: ${pairing.agent} can now use ${browser.name} until ${whenText(pairing.until ?? '')}`,
      );
      this.sendPairings(browser);
    } else if (result.state === 'refused') log(`${pairing.agent}: no pairing with ${browser.name} (${pairing.why})`);
  }

  /** Shows a pairing link's page in a tab, in its state. */
  private sendPrompt(
    browser: Browser,
    tabId: number,
    id: string,
    state: PromptState,
    pairing: Pairing | undefined,
  ): void {
    const until =
      pairing?.until ?? (pairing === undefined ? undefined : new Date(Date.now() + pairing.forMs).toISOString());
    browser.link
      .request('pairPrompt', {
        tabId,
        id,
        state,
        ...(pairing === undefined ? {} : { agent: pairing.agent }),
        ...(until === undefined ? {} : { until }),
        browser: browser.name,
        ...(pairing?.remote === undefined ? {} : { host: pairing.remote.host }),
        ...(state === 'check' ? { check: this.remoteSteps.get(id)?.check ?? '' } : {}),
      })
      .catch((error: unknown) => log(`${browser.name}: a pairing page did not update:`, error));
  }

  /** Sends a browser profile its port, the meeting point whose remote links it takes (none unless the person saved one)
   * and its live pairings, for its icon menu; an extension older than 0.7.0 gets none. */
  private sendPairings(browser: Browser): void {
    if (browser.install === '') return;
    const list: PairingItem[] = this.pairings
      .allowed(browser.install)
      .map(({ id, agent, until }) => ({ id, agent, until: until ?? '' }));
    const meetingPoint = savedMeetingPoint(this.config.home);
    browser.link
      .request('pairings', { port: this.config.port, list, ...(meetingPoint === undefined ? {} : { meetingPoint }) })
      .catch((error: unknown) => log(`${browser.name}: its pairings were not sent:`, error));
  }

  /** Ends a pairing now. */
  private async endPairing(pairing: Pairing, why: string): Promise<void> {
    this.pairings.end(pairing, why);
    await this.pairingEnded(pairing);
  }

  /** A pairing ended (by the person, by `tabrika unpair`, or by its time): its connections close, its tabs close, and
   * the person is told. A link nobody answered only updates its pages. */
  private async pairingEnded(pairing: Pairing): Promise<void> {
    const end = this.remotes.get(pairing.id);
    if (end !== undefined) {
      this.remotes.delete(pairing.id);
      void end.end();
    }
    if (pairing.remote !== undefined && pairing.state !== 'expired') {
      // A remote pairing that ends before the person confirmed it: its page says so.
      const shown: PromptState = pairing.why === MISMATCH ? 'mismatch' : 'expired';
      for (const tab of this.prompts.get(pairing.id) ?? [])
        this.sendPrompt(tab.browser, tab.tabId, pairing.id, shown, pairing);
      this.prompts.delete(pairing.id);
      this.remoteSteps.delete(pairing.id);
    }
    if (pairing.state === 'expired') {
      for (const tab of this.prompts.get(pairing.id) ?? [])
        this.sendPrompt(tab.browser, tab.tabId, pairing.id, 'expired', pairing);
      this.prompts.delete(pairing.id);
      log(`${pairing.agent}: the pairing link ${pairing.id} expired`);
      return;
    }
    for (const agent of this.pairedAgents.get(pairing.id) ?? [])
      agent.close(`tabrika: this pairing ended: ${pairing.why}`);
    this.pairedAgents.delete(pairing.id);
    log(`${pairing.agent}: pairing ended (${pairing.why})`);
    if (pairing.install === undefined) return;
    // A remote pairing the person never confirmed gave no access: nothing to announce, no tab to close.
    const granted = pairing.remote === undefined || pairing.acked === true;
    if (granted) this.options.notify?.(`Tabrika: ${pairing.agent}'s access to ${pairing.browser} ended`);
    const browser = this.pairedBrowser(pairing);
    if (browser === undefined) return;
    this.sendPairings(browser);
    if (!granted) return;
    await this.done(pairing.agent, pairing).catch((error: unknown) => log(`${pairing.agent}: tabs not closed:`, error));
  }

  /** A remote link the relay had not seen opened in a browser: a new pairing waiting for the person, with the checks a
   * local `POST /pair` makes; a link that fails them shows as unknown. */
  private async remoteOpened(
    browser: Browser,
    event: { tabId: number; id: string; code: string; remote: { agent: string; forMs: number; host: string } },
  ): Promise<void> {
    const { agent, forMs, host } = event.remote;
    try {
      // the extension takes links on the saved meeting point only; a link the person saved another one since is refused
      if (host !== savedMeetingPoint(this.config.home)) {
        throw new PairingError(403, `tabrika: ${host} is not the meeting point saved on this computer`);
      }
      if (!isAgentName(agent)) throw new PairingError(400, `tabrika: ${agent} is not an agent name`);
      if ([...this.agents].some((each) => each.name === agent && !this.isPaired(each))) {
        throw new PairingError(409, `tabrika: an agent named ${agent} is connected with the relay token`);
      }
      const leftIn = await this.browsersWithTabsOf(agent);
      if (leftIn.length > 0)
        throw new PairingError(409, `tabrika: tabs of ${agent} are still open in ${leftIn.join(', ')}`);
      const remote = { host, seat: linkBrowserSeat(event.code) };
      this.pairings.remoteAsk(event.id, event.code, agent, forMs, remote);
      log(`${agent}: a remote pairing link opened (${event.id}), waiting 10 minutes for the person`);
    } catch (error) {
      // the page then shows the link as unknown
      log(`${browser.name}: a remote pairing link was not taken: ${error instanceof Error ? error.message : error}`);
    }
    this.pairingEvent(browser, { event: 'pairOpened', tabId: event.tabId, id: event.id, code: event.code });
  }

  /** The meeting point at a host: a pairing keeps the host it was made on, whatever the person saves later. */
  private meetingPointAt(host: string): MeetingPoint {
    const known = this.meetingPoints.get(host) ?? meetingPointFrom(this.options.meetingPoint, host);
    this.meetingPoints.set(host, known);
    return known;
  }

  /** The relay's end of a remote pairing: with the link's code right after Allow, with K after a restart. */
  private startRemote(pairing: Pairing, code?: string): void {
    const remote = pairing.remote;
    if (remote === undefined || this.remotes.has(pairing.id)) return;
    const end = new BrowserEnd(
      this.meetingPointAt(remote.host),
      {
        id: pairing.id,
        agent: pairing.agent,
        forMs: pairing.forMs,
        seat: remote.seat,
        ...(code === undefined ? {} : { code }),
        ...(remote.key === undefined ? {} : { key: remote.key }),
      },
      {
        first: (check) => {
          if (end.state.key !== undefined) remote.key = end.state.key;
          this.pairings.changed(); // K first, then the seat's new secret (saved)
          log(`${pairing.agent}: the agent connected through the meeting point; the person compares the numbers`);
          this.remoteStep(pairing, 'check', check);
        },
        saved: () => {
          remote.seat = end.state.seat;
          this.pairings.changed();
        },
        stream: (socket) => {
          if (this.pairings.live(pairing.id) === undefined) {
            socket.destroy();
            return;
          }
          this.tunnelled.set(socket, pairing.id);
          this.http.emit('connection', socket);
        },
        status: (state, why) => {
          if (state === 'gone') {
            if (this.pairings.live(pairing.id) !== undefined) void this.endPairing(pairing, why);
            return;
          }
          if (state === 'down') log(`${pairing.agent}: ${why}`);
          const step = this.remoteSteps.get(pairing.id)?.state;
          if (state === 'down' && step === 'connecting') this.remoteStep(pairing, 'meeting-point-down');
          if (state === 'up' && step === 'meeting-point-down') this.remoteStep(pairing, 'connecting');
        },
      },
    );
    this.remotes.set(pairing.id, end);
    end.start();
    // Confirmed before a restart: the meeting point hears it again, in case the first word never reached it.
    if (pairing.acked === true && pairing.until !== undefined) end.confirm(Date.parse(pairing.until));
  }

  /** A remote pairing's page moves to its next step. */
  private remoteStep(pairing: Pairing, state: PromptState, check?: string): void {
    this.remoteSteps.set(pairing.id, { state, ...(check === undefined ? {} : { check }) });
    for (const tab of this.prompts.get(pairing.id) ?? [])
      this.sendPrompt(tab.browser, tab.tabId, pairing.id, state, pairing);
  }

  /** The person compared the numbers, in the browser that allowed the pairing: the same confirms it at the meeting point
   * and the relay serves the agent from now on; different ends it. */
  private async remoteConfirmed(browser: Browser, id: string, code: string, same: boolean): Promise<void> {
    const pairing = this.pairings.live(id);
    if (pairing === undefined || browser.install === '' || pairing.install !== browser.install) return;
    if (this.remoteSteps.get(id)?.state !== 'check') return;
    const answer = this.pairings.confirm(id, code, same);
    if (answer === 'mismatch') {
      log(`${pairing.agent}: not paired, the numbers differed`);
      await this.pairingEnded(pairing);
      return;
    }
    if (answer !== 'confirmed') return;
    const until = Date.parse(pairing.until ?? '');
    this.remotes.get(id)?.confirm(until);
    for (const tab of this.prompts.get(id) ?? []) this.sendPrompt(tab.browser, tab.tabId, id, 'allowed', pairing);
    this.prompts.delete(id);
    this.remoteSteps.delete(id);
    log(`${pairing.agent}: paired with ${browser.name} through ${pairing.remote?.host} until ${pairing.until}`);
    this.options.notify?.(
      `Tabrika: ${pairing.agent} can now use ${browser.name} until ${whenText(pairing.until ?? '')}`,
    );
    this.sendPairings(browser);
  }

  /** The agent is done: its tabs close, in every browser (in its own only, for a paired agent). A browser that fails is
   * skipped. */
  private async done(agent: string, pairing?: Pairing): Promise<number> {
    this.memory.forgetAgent(agent);
    const browsers =
      pairing === undefined ? this.browsers : [this.pairedBrowser(pairing)].filter((browser) => browser !== undefined);
    const closed = await Promise.allSettled(
      browsers.map(async (browser) => {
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
    // A connection through the meeting point is its pairing's, by the key its TLS was made with: no Host to check, no
    // token to read, and none of the routes that ask, list or end pairings.
    const tunnel = this.tunnelled.get(req.socket);
    const hosts = [`127.0.0.1:${this.config.port}`, `localhost:${this.config.port}`];
    if (req.headers.origin !== undefined) return undefined;
    if (tunnel === undefined && !hosts.includes(req.headers.host ?? '')) return undefined;
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://relay');
    const pair = PAIR_ROUTE.exec(pathname);
    if (pair && tunnel !== undefined) return undefined;
    if (pair) {
      const [, id, step] = pair;
      if (id === undefined) return { kind: 'pair' };
      if (step === undefined) return { kind: 'pairPage' };
      const claim = /^Claim (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      return { kind: step === 'state' ? 'pairState' : 'pairAck', id, claim };
    }
    const [, kind, value = ''] = ROUTE.exec(pathname) ?? [];
    if (kind === 'proof' && tunnel !== undefined) return undefined;
    if (kind === 'proof') {
      const pairing = searchParams.get('pairing') ?? undefined;
      if (!NONCE.test(value) || (pairing !== undefined && !isPairingId(pairing))) return undefined;
      return { kind: 'proof', nonce: value, pairing };
    }
    const auth =
      tunnel === undefined
        ? this.auth(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '')
        : this.tunnelAuth(tunnel);
    // Only the relay token stops the relay: never a pairing's, never through the meeting point.
    if (kind === 'stop') {
      if (auth === undefined || auth === 'unconfirmed' || auth.by !== 'token') return { kind: 'unauthorized' };
      return value === '' ? { kind: 'stop' } : undefined;
    }
    if (auth === 'unconfirmed') return { kind: 'refused', reason: UNCONFIRMED, unconfirmed: true };
    if (auth === undefined) return undefined;
    const paired = auth.by === 'pairing' ? auth.pairing : undefined;
    if (kind === 'pairings' || kind === 'unpair' || kind === 'meeting-point') {
      if (paired !== undefined)
        return { kind: 'refused', reason: 'tabrika: a paired agent cannot list, end or set up pairings' };
      if (kind === 'meeting-point') return value === '' ? { kind: 'meetingPoint' } : undefined;
      if (kind === 'pairings') return value === '' ? { kind: 'pairings' } : undefined;
      return isAgentName(value) ? { kind: 'unpair', agent: value } : undefined;
    }
    if (kind === 'status') {
      const agent = searchParams.get('agent') ?? undefined;
      if (value !== '' || (agent !== undefined && !isAgentName(agent))) return undefined;
      if (paired !== undefined && agent !== undefined && agent !== paired.agent) {
        return { kind: 'refused', reason: `tabrika: this pairing is for ${paired.agent} only` };
      }
      return { kind: 'status', agent, browser: searchParams.get('browser') ?? undefined, auth };
    }
    if (kind === undefined || !isAgentName(value)) return undefined;
    if (paired !== undefined && value !== paired.agent) {
      return { kind: 'refused', reason: `tabrika: this pairing is for ${paired.agent} only` };
    }
    if (kind === 'done') return { kind: 'done', agent: value, auth };
    if (kind === 'downloads') return { kind: 'downloads', agent: value, auth };
    const browser = searchParams.get('browser') ?? undefined;
    const allTabs = searchParams.get('tabs') === 'all';
    if (paired !== undefined) {
      if (allTabs)
        return { kind: 'refused', reason: "tabrika: a paired agent sees its own tabs only, never the person's" };
      const bound = this.pairedBrowser(paired);
      if (browser !== undefined && bound !== undefined && !bound.name.toLowerCase().includes(browser.toLowerCase())) {
        return { kind: 'refused', reason: `tabrika: this pairing is for ${paired.browser} only` };
      }
    }
    const pace = searchParams.get('pace') === 'polite' ? 'polite' : 'fast';
    // A paired agent reaches the web only: a file: page or an upload could read this Mac's relay token and leave the
    // pairing's bounds.
    const webOnly = paired !== undefined || searchParams.get('web') === 'only';
    return { kind: 'connect', agent: value, browser, allTabs, pace, webOnly, auth };
  }

  /** A tunnelled connection's pairing: served once the person confirmed the number, refused before, none once ended. */
  private tunnelAuth(id: string): Auth | 'unconfirmed' | undefined {
    const pairing = this.pairings.live(id);
    if (pairing?.remote === undefined) return undefined;
    return pairing.acked === true ? { by: 'pairing', pairing } : 'unconfirmed';
  }

  /** The relay token, or the token of a live pairing. */
  private auth(candidate: string): Auth | undefined {
    const given = Buffer.from(candidate);
    if (given.length === this.config.token.length && timingSafeEqual(given, this.config.token)) return { by: 'token' };
    const pairing = this.pairings.byToken(candidate);
    return pairing === undefined ? undefined : { by: 'pairing', pairing };
  }
}

/** A request's JSON body, at most MAX_BODY bytes; undefined when it is empty or not JSON. */
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new PairingError(413, 'tabrika: the request is too large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}
