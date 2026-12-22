// The relay: the browsers whose extension is connected, and the two ways in. Extensions come through the host's link
// (extension-link.ts); agents come over WebSocket on 127.0.0.1, with the token in an `Authorization: Bearer` header.
import { timingSafeEqual } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { WebSocketServer } from 'ws';
import type { PairingItem } from '../../extension/src/protocol.ts';
import type { Env } from '../platform/system.ts';
import { compare, VERSION } from '../version/version.ts';
import { Agent } from './agent.ts';
import { keyEvent, pairingEvent } from './allow.ts';
import { OS_FAILED, osAsk, osEnd, osLook, osSwitch } from './allow-check.ts';
import {
  type AllowState,
  allowState,
  askOf,
  closeAsk,
  type LinkRead,
  type PairingAsk,
  type RemoteAsk,
  type RemoteLink,
  remoteAsk,
  showCard,
  shownIn,
  tabSurface,
} from './allow-state.ts';
import { Browser } from './browser.ts';
import { type Config, proofOf, savedOsCheck } from './config.ts';
import { takesDevices } from './device-visit.ts';
import { DEVICE_REMOVED, isStoppedFrom } from './device-words.ts';
import { type ExtensionListener, listenForExtensions, listenOn } from './extension-link.ts';
import { DOWNLOADS_AT_ONCE, Downloads, UPLOAD_LIMITS, type UploadLimits, Uploads, uploadFolder } from './files.ts';
import { firstContact, hasKeys } from './first-contact.ts';
import { firstWriteEvent, pairedCommand, writeConfirm, writesEnded } from './first-write.ts';
import {
  ASK_FOR_MS,
  checkCommand,
  GrantError,
  SITES_REQUIRED,
  type Site,
  sitesFromText,
  sitesText,
  takeSites,
} from './grant.ts';
import { type HomeHub, HttpHomeHub } from './home-hub.ts';
import { hostsOf } from './hubs.ts';
import { checkLaterProof, KeyCard } from './key-proof.ts';
import { ExtensionLink } from './link.ts';
import { log } from './log.ts';
import { Memory } from './memory.ts';
import type { OsRun } from './os-check.ts';
import { type Pace, Pacer } from './pace.ts';
import {
  CODE_LOCKED,
  DEFAULT_FOR_MS,
  HUB_REMOVED,
  isPairingId,
  NEVER_CONNECTED,
  type Pairing,
  PairingError,
  Pairings,
  type PromptState,
  SIGNATURE_BAD,
  TOO_MANY,
} from './pairing.ts';
import { localNetworkRefusal } from './policy.ts';
import { RelayDevices } from './relay-devices.ts';
import { RelayHubs } from './relay-hubs.ts';
import { reloadAsk } from './reload-ask.ts';
import {
  BrowserEnd,
  linkBrowserSeat,
  type MeetingPoint,
  MeetingPointError,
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
/** A file's routes (0.15.0), a segment longer than `ROUTE`'s: `/files/<agent>` (an upload, its name in `?name=` and the
 * path it is sent from on the agent's computer in `&from=`) and `/downloads/<agent>/<id>` (a finished download's bytes). */
const FILE_ROUTE = /^\/(?:files\/([^/]+)|downloads\/([^/]+)\/([^/]+))$/;
/** A download's id as the browser gives it (a guid). */
const DOWNLOAD_ID = /^[A-Za-z0-9_-]{1,128}$/;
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
  /** The app Windows keeps apart that the relay was started inside, so that it looks for no update (0.24.2). A paired
   * agent is not told: it is this computer's own matter. */
  apart?: string;
  /** Asked for one agent: the browser it would work in now, or null while that browser is not connected (it may be
   * reconnecting after a restart: the agent waits for it). `word` (0.22.0): why that browser holds this name back, for
   * its own tabs and for every tab, while it does. */
  agent?: {
    browser: string | null;
    since?: string;
    several?: string[];
    notices?: string[];
    word?: { own?: LocalWord; all?: LocalWord };
  };
  /** Asked by a paired agent whose pairing names its sites (0.11.0): the sites the person kept, and until when; and the
   * Write sites whose first change the person allowed (0.13.0): the others take reads only until the person allows. */
  grant?: { sites: Site[]; until: string; writeAllowed?: string[] };
}

/** How the person's word on a local agent's name stands: `asked` while the browser asks them, `refused` for the 10
 * minutes after they refused or did not answer. */
export type LocalWord = 'asked' | 'refused';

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
  | { kind: 'upload'; agent: string; name: string | null; from: string | null; pairing: Pairing }
  | { kind: 'downloadFile'; agent: string; id: string; auth: Auth }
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
  /** Called while agents work: when one sent anything since the last call, at most once a minute (src/relay/main.ts: on
   * Windows, the look for a newer release). */
  onWork?: () => void;
  /** The app Windows keeps apart that this relay was started inside, for its status to name. */
  apart?: string;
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
  /** The hub at each host, as its devices reach this computer (0.21.0; tests pass one in memory). */
  homeHub?: (host: string) => HomeHub;
  /** What sends a device's notification to its push service (0.24.0; push.ts): tests pass one that sends nothing. */
  push?: typeof fetch;
  /** How long the relay waits for the browser's answer to an ask about a new local agent name (`LOCAL_ANSWER_MS`). */
  localAskMs?: number;
  /** How long a local agent's connection waits for the browser's answer before it is answered 503 (`LOCAL_HOLD_MS`). */
  localHoldMs?: number;
  /** Whether `POST /pair` and remote links need sites, and stored pairings that name none end at load (grant.ts
   * `SITES_REQUIRED` by default; tests set it). */
  sitesRequired?: boolean;
  /** How long the relay waits for a browser to close an ended pairing's tabs before it sends the pairings without it
   * (`CLOSE_TABS_MS`). */
  closeTabsMs?: number;
  /** How long the relay waits for the browser's answer to a key proof's request (`KEY_ASK_MS`). */
  keyAskMs?: number;
  /** How the relay asks the computer at Allow when the person turned the check on (os-check.ts, 0.13.1): this system's
   * own helpers by default; tests pass a system and a fake `run`, so no test asks the real computer. */
  osCheck?: { platform?: NodeJS.Platform; run?: OsRun; env?: Env };
  /** What a pairing may upload (files.ts, `UPLOAD_LIMITS` by default; tests set small ones). */
  uploads?: Partial<UploadLimits>;
  /** How long a request but a file's may take to arrive whole (`REQUEST_MS`, Node's own limit). */
  requestMs?: number;
  /** How often the relay looks for what ran out (`SWEEP_MS`): pairings, links that wait, invites and their devices. */
  sweepMs?: number;
}

const SWEEP_MS = 1_000;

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

/** How long the person has to allow a new local agent name, on the extension's page: past it the name is refused (403). */
export const LOCAL_ASK_MS = 2 * 60_000;
/** How long the relay waits for the browser's answer to an ask it sent: the person's 2 minutes on the page, and 10 s
 * more, so that a click near their end is not lost on the way. */
export const LOCAL_ANSWER_MS = LOCAL_ASK_MS + 10_000;
/** How long a connection under a name the browser has not allowed waits for its answer, which comes at once for a name
 * the person allowed before, before it is answered 503 while the person is asked. */
export const LOCAL_HOLD_MS = 2_000;
/** How long a name the person refused, or did not answer, is answered 403 before the browser asks again. */
export const LOCAL_REFUSED_MS = 10 * 60_000;
/** How long the browser may take to say whether it keeps a name the person allowed, asking nobody. */
const LOCAL_KEPT_MS = 5_000;

/** How long a remote link's card may wait for its agent's first connection before it ends: the agent tries every 2
 * seconds while it waits, so this silence means it stopped (or never ran). */
export const AGENT_SILENT_MS = 60_000;

/** How long the relay waits for the meeting point to say whether a remote link's room is still there. */
const ROOM_CHECK_MS = 3_000;

/** How long the relay waits for a browser to close an ended pairing's tabs (`closeTabs`) before it sends the pairings
 * without it. */
export const CLOSE_TABS_MS = 5_000;

/** What a remote link's page says, in `why`, when it stopped because too many links waited at once (0.12.0). */
export const TOO_MANY_WHY = 'too many links';

/** What the person is told the first time a connection of a pairing bound to a key is refused (0.12.0). */
export const keyRefusedText = (agent: string): string =>
  `Tabrika: Someone tried to use ${agent}'s access from another computer. It was refused.`;

/** What a scoped pairing's agent reads while the browser does not hold its sites (it has not said `grantHeld` since it
 * last connected, or said `grantLost` since). */
export const NOT_HELD =
  "tabrika: the browser is not holding the pairing's sites yet: ask the person to right-click the Tabrika icon in that browser (it says what is missing), then try again";

/** What the person is told of why a pairing ended, for the ends that need saying. */
const END_WORDS: Record<string, string> = {
  'its time ran out': 'its time ran out',
  'a tab left its sites': 'a tab it opened left its sites',
  [HUB_REMOVED]: 'its hub is not saved on this computer any more',
  [DEVICE_REMOVED]: 'the device that allowed it was removed',
};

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
  /** What `heard` was when `onWork` was last called. */
  private worked = this.heard;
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
  /** The files pairings' agents sent, each pairing's in its own folder (files.ts). */
  private readonly uploads: Uploads;
  /** The bytes of finished downloads it gives paired agents (files.ts). */
  private readonly downloads: Downloads;
  /** What waits on the person's Allow, by pairing: each link's pages and card, the check at Allow and the first changes
   * (allow-state.ts, allow.ts). */
  private readonly allow: AllowState;
  /** The connections of each live pairing, closed when it ends. */
  private readonly pairedAgents = new Map<string, Set<Agent>>();
  /** Ends pairings and invites past their time, every second. */
  private sweeper: NodeJS.Timeout | undefined;
  /** The hubs the person saved, and their changes (relay-hubs.ts). */
  private readonly hubs: RelayHubs;
  /** The phones and other browsers the person added to them (relay-devices.ts). */
  private readonly devices: RelayDevices;
  /** The meeting points of live remote pairings, by host. */
  private readonly meetingPoints = new Map<string, MeetingPoint>();
  /** The relay's end of each remote link whose card waits, and of each live remote pairing (remote.ts). */
  private readonly remotes = new Map<string, BrowserEnd>();
  /** When the relay last heard from the agent of each remote link whose card waits (the pairings' clock). */
  private readonly remoteHeard = new Map<string, number>();
  /** The pairings whose person was told a connection bound to its key was refused: once each. */
  private readonly keyRefusalsTold = new Set<string>();
  /** The remote links whose card waits while the relay cannot reach their meeting point. */
  private readonly meetingPointDown = new Set<string>();
  /** The browser's answer to each local agent name it was asked for and has not given yet, by name (`all` apart). */
  private readonly localAsks = new WeakMap<Browser, Map<string, Promise<boolean | 'old'>>>();
  /** Until when each local agent name the person refused, or did not answer, is answered 403 (the pairings' clock). */
  private readonly localRefused = new WeakMap<Browser, Map<string, number>>();
  /** The last of each browser's asks about local agent names: the person is asked one name at a time, the others wait
   * their turn behind it. */
  private readonly localTurns = new WeakMap<Browser, Promise<void>>();
  /** The connections that came through the meeting point, and the pairing each belongs to. */
  private readonly tunnelled = new WeakMap<object, string>();
  /** The pairings each browser's rules hold since it last connected (`grantHeld`, until `grantLost`). */
  private readonly held = new WeakMap<Browser, Set<string>>();
  /** Pairings ended while their browser was away (at load), by install: their tabs close when it connects. */
  private readonly closeOnConnect = new Map<string, Pairing[]>();
  private readonly sitesRequired: boolean;
  private readonly browsers: Browser[] = [];
  private readonly http: Server;
  private extensions: ExtensionListener | undefined;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  constructor(config: Config, options: RelayOptions = {}) {
    this.code = options.folderCode?.();
    this.config = config;
    this.options = options;
    this.memory = new Memory(join(config.home, 'memory.json'));
    this.sitesRequired = options.sitesRequired ?? SITES_REQUIRED;
    this.hubs = new RelayHubs({
      home: config.home,
      browsers: this.browsers,
      open: () => this.pairings.open(),
      meetingPointAt: (host) => this.meetingPointAt(host),
      endPairing: (pairing, why) => this.endPairing(pairing, why),
      hubsAre: (list) => this.devices.hubsAre(list),
      sendPairings: (browser) => this.sendPairings(browser),
    });
    this.devices = new RelayDevices({
      home: config.home,
      browsers: this.browsers,
      saved: () => this.hubs.saved(),
      hubAt: options.homeHub ?? ((host) => new HttpHomeHub(host)),
      confirm: (text, stop) => osAsk(this.allow, text, stop),
      sendPairings: (browser) => this.sendPairings(browser),
      now: () => (options.clock ?? Date.now)(),
      allow: () => this.allow,
      push: options.push ?? fetch,
    });
    const hubs = this.hubs.saved();
    this.pairings = new Pairings(
      join(config.home, 'pairings.json'),
      options.clock,
      (pairing) => {
        void this.pairingEnded(pairing);
      },
      { sitesRequired: this.sitesRequired, ...(hubs === undefined ? {} : { hubs: hostsOf(hubs) }) },
    );
    this.allow = allowState({
      home: config.home,
      options,
      pairings: this.pairings,
      browsers: this.browsers,
      sendPairings: (browser) => this.sendPairings(browser),
      endPairing: (pairing, why) => this.endPairing(pairing, why),
      rulesHeld: (browser, id, holds) => this.rulesHeld(browser, id, holds),
      notHeld: (pairing) => this.notHeld(pairing),
      remoteOpened: (browser, link) => this.remoteOpened(browser, link),
      startLink: (link, host, opened) => this.startLink(link, host, opened),
      letGo: (pairing) => this.letGo(pairing),
      heardFrom: (pairing) => this.heardFrom(pairing),
      holders: (devices) => this.devices.visits.holders(devices),
      changed: () => this.devices.visits.changed(),
      writeMoved: (...moved) => this.devices.visits.writeMoved(...moved),
      meetingPointAt: (host) => this.meetingPointAt(host),
      confirmRemote: (pairing) => this.confirmRemote(pairing),
      endRemote: (id) => this.endRemote(id),
      agentsOf: (id) => this.pairedAgents.get(id) ?? [],
    });
    this.uploads = new Uploads(config.home, options.uploads ?? {}, (id) => this.pairings.live(id) !== undefined);
    this.downloads = new Downloads(options.uploads?.stallMs ?? UPLOAD_LIMITS.stallMs);
    // Node's limit on a whole request's time is set on each request instead (`limitRequest`), as a file's routes have
    // their own clocks: an upload of 100 MB from another computer may take longer than its 5 minutes (files.ts).
    this.http = createServer({ requestTimeout: 0 }, (req, res) => void this.serve(req, res));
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
    // Pairings ended at load: their rooms end; for those that name no sites, or whose hub is not saved any more, the
    // person is told and their tabs close once their browser connects; a remote link that waited for the person had
    // neither.
    this.endAtLoad();
    // The port first: when another relay runs, it fails here, before this relay takes the other's link.
    await listenOn(this.http, this.config.port);
    // The uploads of pairings that ended while the relay was stopped go, once the port is this relay's: a second relay
    // that fails above removes nothing of the first's.
    const swept = this.uploads.sweep(new Set(this.pairings.allowed().map(({ id }) => id)));
    if (swept > 0) log(`removed the uploads of ${swept} pairing(s) that ended`);
    // The devices the same: the relay that holds the port is the one that writes them.
    this.devices.start();
    this.extensions = await listenForExtensions(this.config, (socket) => void this.connectExtension(socket));
    log(`Tabrika relay on 127.0.0.1:${this.config.port}, extensions on ${this.extensions.where}`);
    const idleMs = this.options.idleMs ?? IDLE_MS;
    const look = (): void => {
      this.takeNewerCodeUnderIdleAgents(idleMs);
      if (this.heard === this.worked) return;
      this.worked = this.heard;
      this.options.onWork?.();
    };
    this.idle = setInterval(look, Math.min(60_000, idleMs / 2));
    this.idle.unref();
    this.sweeper = setInterval(() => {
      this.pairings.sweep();
      this.endSilentRemotes();
      this.devices.sweep();
    }, this.options.sweepMs ?? SWEEP_MS);
    this.sweeper.unref();
    // Confirmed remote pairings meet their agents again through the meeting point.
    for (const pairing of this.pairings.allowed()) if (pairing.remote !== undefined) this.startRemote(pairing);
  }

  /** Newer code for this relay or an extension that can take it, and agents connected but silent for `idleMs` with no
   * command waiting: closes their connections and holds new ones back (503) until the quiet rule has restarted the relay
   * or asked the extensions to reload, as when the last agent leaves. Never while a person is adding a device. */
  private takeNewerCodeUnderIdleAgents(idleMs: number): void {
    if (this.closing || this.updating || this.wss.clients.size === 0 || this.devices.busy) return;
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
    this.allow.closing.abort();
    clearTimeout(this.quiet);
    clearInterval(this.idle);
    clearInterval(this.sweeper);
    for (const end of this.remotes.values()) end.stop();
    const told = this.devices.stop();
    for (const client of this.wss.clients) client.terminate();
    for (const browser of this.browsers) browser.link.close();
    await Promise.all([new Promise((resolve) => this.http.close(resolve)), this.extensions?.close(), told]);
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
    const { apart } = this.options;
    const status: RelayStatus = {
      ...{ relay: VERSION, started: this.started, browsers, agents: this.wss.clients.size },
      ...(apart === undefined ? {} : { apart }),
    };
    if (agent === undefined) return status;
    const browser = this.pick(browserName, agent);
    if (browser !== undefined) {
      const notices = this.browsers.flatMap((each) => each.noticesOf(agent));
      const own = this.localWord(browser, agent);
      const all = own === 'refused' ? own : this.localWord(browser, `${agent} all`);
      const word = { ...(own === undefined ? {} : { own }), ...(all === undefined ? {} : { all }) };
      return {
        ...status,
        agent: {
          ...{ browser: browser.name, since: browser.since },
          ...(notices.length > 0 ? { notices } : {}),
          ...(Object.keys(word).length > 0 ? { word } : {}),
        },
      };
    }
    const several = browserName === undefined ? [] : this.matching(browserName).map(({ name }) => name);
    return { ...status, agent: several.length > 1 ? { browser: null, several } : { browser: null } };
  }

  /** What a paired agent sees of the relay: its own browser profile only, when it is connected; and the sites its
   * pairing holds, with its end. */
  private pairedStatus(pairing: Pairing): RelayStatus {
    const browser = this.pairedBrowser(pairing);
    const browsers =
      browser === undefined
        ? []
        : [{ name: browser.name, version: browser.version, since: browser.since, build: browser.build }];
    const status: RelayStatus = { relay: VERSION, started: this.started, browsers, agents: this.wss.clients.size };
    const writeAllowed = pairing.writeAllowed ?? [];
    return {
      ...status,
      agent: browser === undefined ? { browser: null } : { browser: browser.name, since: browser.since },
      ...(pairing.sites === undefined || pairing.until === undefined
        ? {}
        : {
            grant: {
              sites: pairing.sites,
              until: pairing.until,
              ...(writeAllowed.length === 0 ? {} : { writeAllowed: [...writeAllowed] }),
            },
          }),
    };
  }

  /** Why a scoped pairing's agent may not work now: its browser's rules do not hold its sites; undefined while they do,
   * and for a pairing that names no sites. */
  private notHeld(pairing: Pairing): string | undefined {
    if (pairing.sites === undefined) return undefined;
    const browser = this.pairedBrowser(pairing);
    return browser !== undefined && this.held.get(browser)?.has(pairing.id) === true ? undefined : NOT_HELD;
  }

  /** A browser's rules hold a pairing of its own, or no longer do. */
  private rulesHeld(browser: Browser, id: string, holds: boolean): void {
    const held = this.held.get(browser);
    if (holds) held?.add(id);
    else held?.delete(id);
  }

  /** Ends the rooms of the pairings ended at load and, for one a browser allowed, tells the person; its tabs close once
   * its browser connects. A remote link that waited for the person (allowed nowhere yet) only loses its room. */
  private endAtLoad(): void {
    for (const { pairing, room } of this.pairings.takeEndedAtLoad()) {
      log(`${pairing.agent}: pairing ended at load (${pairing.why})`);
      if (room !== undefined && room.seat !== '') {
        this.meetingPointAt(room.host)
          .end(pairing.id, room.seat)
          .catch((error: unknown) => log(`${pairing.agent}: the room of an ended pairing did not end:`, error));
      }
      if (pairing.install === undefined) continue;
      if (pairing.remote === undefined || pairing.acked === true) {
        this.options.notify?.(`Tabrika: ${pairing.agent}'s pairing with ${pairing.browser} ended. Its tabs close.`);
      }
      const queued = this.closeOnConnect.get(pairing.install) ?? [];
      this.closeOnConnect.set(pairing.install, [...queued, pairing]);
    }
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
    browser.older = isOlder(browser.version, VERSION);
    browser.onPairing = (event) => pairingEvent(this.allow, browser, event);
    // The key proof's events (0.12.0) and the first-write asks' (0.13.0) come to the relay before the browser's own
    // handling, which knows none of them.
    const passOn = link.onEvent;
    link.onEvent = (event) => {
      if (event.event === 'pairCode' || event.event === 'pairDifferent' || event.event === 'forgetAgent')
        keyEvent(this.allow, browser, event);
      else if (event.event === 'firstWriteAsk' || event.event === 'firstWriteAnswer')
        firstWriteEvent(this.allow, browser, event);
      else if (event.event === 'osCheck')
        osSwitch(this.allow, browser, event.on).catch((error: unknown) =>
          log('the check at Allow did not change:', error),
        );
      else if (event.event === 'firstWriteConfirm')
        writeConfirm(this.allow, browser, event).catch((error: unknown) =>
          log(`${browser.name}: a first change's check at Allow failed:`, error),
        );
      else if (event.event === 'hubChange')
        this.hubs
          .asked(browser, event)
          .catch((error: unknown) => log(`${browser.name}: a change of the hubs was not answered:`, error));
      else if (event.event === 'deviceChange')
        this.devices
          .asked(browser, event)
          .catch((error: unknown) => log(`${browser.name}: a change of the devices was not answered:`, error));
      else passOn(event);
    };
    browser.onForgetLocal = (agent) => this.forgotLocal(browser, agent);
    // A paired agent's page opens no local or private network address the person did not allow through the new-tab
    // guard either, nor, in a pairing that names its sites, a page outside them.
    browser.guardRefusal = (agent, url) => {
      const pairing = this.pairings.holding(agent);
      if (pairing === undefined) return undefined;
      return (
        localNetworkRefusal(agent, 'Page.navigate', { url }, pairing.sites, this.config.port) ??
        (pairing.sites === undefined
          ? undefined
          : (this.notHeld(pairing) ?? checkCommand({ agent, sites: pairing.sites }, 'Target.createTarget', { url })))
      );
    };
    browser.sitesOf = (agent) => this.pairings.holding(agent)?.sites;
    browser.pairingOf = (agent) => {
      const pairing = this.pairings.holding(agent);
      return pairing?.state === 'allowed' ? pairing.id : undefined;
    };
    this.held.set(browser, new Set());
    this.browsers.push(browser);
    log(`${browser.name} connected, extension ${browser.version || 'older than 0.2.0'}`);
    this.askToReload(browser);
    this.sendPairings(browser);
    this.devices.visits.joined(browser);
    // whether the computer can ask Touch ID or Windows Hello: the menu shows the switch while it can (or while it is on),
    // and every connected profile hears a change
    void osLook(this.allow);
    // Pairings that ended while it was away: their tabs close now.
    const ended = browser.install === '' ? undefined : this.closeOnConnect.get(browser.install);
    if (ended !== undefined) {
      this.closeOnConnect.delete(browser.install);
      for (const pairing of ended) void this.closePairingTabs(browser, pairing);
    }
    link.onClose = () => {
      this.browsers.splice(this.browsers.indexOf(browser), 1);
      this.devices.gone(browser);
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
    const unheld = pairing === undefined ? undefined : this.notHeld(pairing);
    if (unheld !== undefined) {
      socket.end(`HTTP/1.1 503 Service Unavailable\r\n\r\n${unheld}\n`);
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
    if (pairing === undefined) {
      // A program with the relay token, under a name this browser has not allowed: the person clicks first.
      void this.admitLocal(req, socket, head, route, browser);
      return;
    }
    this.accept(req, socket, head, route, browser, pairing);
  }

  /** A local agent's connection, once the browser it works in says the person allowed its name (and its `tabs=all`):
   * at once for a name allowed before; else 503 while the browser asks the person, and 403 once they refuse or do not
   * answer in `LOCAL_ASK_MS`. */
  private async admitLocal(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    route: Extract<Route, { kind: 'connect' }>,
    browser: Browser,
  ): Promise<void> {
    const dropped = () => socket.destroy();
    socket.on('error', dropped);
    // An agent connects: newer code waits while the browser answers, and from the moment it is served (accept).
    clearTimeout(this.quiet);
    let served = false;
    try {
      const answer = await this.localAllowed(browser, route.agent, route.allTabs);
      if (socket.destroyed) return;
      if (answer === 'waiting') {
        socket.end(`HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: allow ${route.agent} in the browser\n`);
        return;
      }
      if (answer === 'old') {
        socket.end(
          `HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: Tabrika in ${browser.name} must update before it can ask the person about ${route.agent}: try again in a minute, or reload Tabrika on the browser's extensions page\n`,
        );
        return;
      }
      if (answer === 'refused') {
        socket.end(
          `HTTP/1.1 403 Forbidden\r\n\r\ntabrika: the person did not allow ${route.agent} in the browser${route.allTabs ? ' with all tabs' : ''}\n`,
        );
        return;
      }
      // The browser may have left, or newer code come, while it was asked.
      if (this.closing || !this.browsers.includes(browser) || this.updating) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\ntabrika: try again in a few seconds\n');
        return;
      }
      socket.removeListener('error', dropped);
      served = true;
      this.accept(req, socket, head, route, browser, undefined);
    } catch (error) {
      log(`${route.agent}: refused a connection:`, error);
      socket.destroy();
    } finally {
      if (!served && !this.closing) this.armQuiet();
    }
  }

  /** Whether the browser allows a local agent name, with every tab when `all`: `waiting` while the person is asked, or
   * while another name's ask is with them; `old` from an extension older than 0.10.2, which cannot ask (it answers
   * nothing), and so allows nothing. A name the person refused, or did not answer, is refused with no new ask for
   * `LOCAL_REFUSED_MS`, with every tab too. */
  private async localAllowed(
    browser: Browser,
    agent: string,
    all: boolean,
  ): Promise<'allowed' | 'waiting' | 'refused' | 'old'> {
    const key = all ? `${agent} all` : agent;
    const now = this.options.clock ?? Date.now;
    const refused = this.localRefused.get(browser) ?? new Map<string, number>();
    this.localRefused.set(browser, refused);
    for (const each of all ? [key, agent] : [key]) {
      const until = refused.get(each);
      if (until !== undefined && now() < until) return 'refused';
      if (until !== undefined) refused.delete(each);
    }
    const asks = this.localAsks.get(browser) ?? new Map<string, Promise<boolean | 'old'>>();
    this.localAsks.set(browser, asks);
    let asked = asks.get(key);
    if (asked === undefined) {
      asked = this.askInTurn(browser, agent, all).then((allowed) => {
        asks.delete(key);
        if (allowed === false) refused.set(key, now() + LOCAL_REFUSED_MS);
        if (allowed !== 'old') {
          log(`${agent}: ${allowed ? 'allowed' : 'not allowed'} in ${browser.name}${all ? ' with all tabs' : ''}`);
        }
        return allowed;
      });
      asks.set(key, asked);
    }
    let timer: NodeJS.Timeout | undefined;
    const held = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.options.localHoldMs ?? LOCAL_HOLD_MS);
    });
    const answer = await Promise.race([asked, held]);
    clearTimeout(timer);
    if (answer === undefined) return 'waiting';
    if (answer === 'old') return 'old';
    return answer ? 'allowed' : 'refused';
  }

  /** How the person's word on a name stands in a browser, by the name's key (`localAllowed`): nothing while nobody is
   * asked and nobody refused, whatever else holds its connection back. */
  private localWord(browser: Browser, key: string): LocalWord | undefined {
    if (this.localAsks.get(browser)?.has(key)) return 'asked';
    const until = this.localRefused.get(browser)?.get(key);
    return until !== undefined && (this.options.clock ?? Date.now)() < until ? 'refused' : undefined;
  }

  /** The browser's answer about a local agent name, the person being asked one name at a time in each browser: a name
   * that comes while another's ask is open is answered at once when the browser keeps it, else it waits its turn. A
   * timeout, or a browser that leaves, is no answer, and no answer is an Allow. */
  private async askInTurn(browser: Browser, agent: string, all: boolean): Promise<boolean | 'old'> {
    if (this.localTurns.has(browser) && (await this.keptBy(browser, agent, all))) return true;
    const asked = (this.localTurns.get(browser) ?? Promise.resolve()).then(() =>
      browser.link.request('localAsk', { agent, all }, this.options.localAskMs ?? LOCAL_ANSWER_MS).then(
        (allowed): boolean | 'old' => (typeof allowed === 'boolean' ? allowed : 'old'),
        () => false,
      ),
    );
    const turn = asked.then(() => {});
    this.localTurns.set(browser, turn);
    void turn.then(() => {
      if (this.localTurns.get(browser) === turn) this.localTurns.delete(browser);
    });
    return asked;
  }

  /** Whether the browser keeps a local agent name the person allowed (with every tab, when `all`), asking nobody: an
   * extension that does not answer keeps none. */
  private async keptBy(browser: Browser, agent: string, all: boolean): Promise<boolean> {
    const kept = await browser.link.request('localAsk', { agent, all, ask: false }, LOCAL_KEPT_MS).catch(() => false);
    return kept === true;
  }

  /** The browsers `/done` and `/downloads` reach for a name: a paired agent's own browser (asked with the relay token
   * too, under the name of a live pairing), else each browser that keeps the name the person allowed, asking nobody;
   * undefined when none does. */
  private async servedFor(agent: string, pairing: Pairing | undefined): Promise<Browser[] | undefined> {
    const paired = pairing ?? this.pairings.holding(agent);
    if (paired?.state === 'allowed') return [this.pairedBrowser(paired)].filter((browser) => browser !== undefined);
    const kept = await Promise.all(
      this.browsers.map(async (browser) => ((await this.keptBy(browser, agent, false)) ? browser : undefined)),
    );
    const browsers = kept.filter((browser) => browser !== undefined);
    return browsers.length > 0 ? browsers : undefined;
  }

  /** The person forgot a local agent name in a browser: its connections there with the relay token end now, and its
   * next connection asks them again. */
  private forgotLocal(browser: Browser, agent: string): void {
    if (!isAgentName(agent)) return;
    const live = [...this.agents].filter(
      (each) => each.name === agent && each.browser === browser && !this.isPaired(each),
    );
    for (const each of live) {
      each.end(`tabrika: the person forgot ${agent} in ${browser.name}; it asks again when it next connects`);
    }
    log(`${agent}: forgotten in ${browser.name}${live.length > 0 ? `; its ${live.length} connection(s) end` : ''}`);
  }

  /** Serves an agent's connection. */
  private accept(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    route: Extract<Route, { kind: 'connect' }>,
    browser: Browser,
    pairing: Pairing | undefined,
  ): void {
    this.memory.setHome(route.agent, browser.name);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      clearTimeout(this.quiet); // someone works again: newer code waits
      this.heard = performance.now();
      ws.on('message', () => {
        this.heard = performance.now();
      });
      const connected = new Agent(
        route.agent,
        route.allTabs,
        ws,
        browser,
        route.pace,
        route.webOnly,
        pairing === undefined
          ? undefined
          : {
              id: pairing.id,
              ownPort: this.config.port,
              ended: () => this.pairingGone(pairing),
              unheld: () => this.notHeld(pairing),
              writeAllowed: (site) => this.pairings.live(pairing.id)?.writeAllowed?.includes(site) === true,
              uploads: uploadFolder(this.config.home, pairing.id),
              savedFrom: (from) => this.uploads.savedFrom(pairing.id, from),
              ...(pairing.sites === undefined ? {} : { sites: pairing.sites }),
              ...(pairing.version === undefined ? {} : { version: pairing.version }),
            },
      );
      this.agents.add(connected);
      if (pairing !== undefined) {
        const live = this.pairedAgents.get(pairing.id) ?? new Set<Agent>();
        live.add(connected);
        this.pairedAgents.set(pairing.id, live);
        ws.on('close', () => live.delete(connected));
        // at a command: a client may listen only once its connection opened, and an event sent with it is lost
        ws.on('message', () => pairedCommand(this.allow, pairing.id));
      }
      log(
        `${route.agent} connected to ${browser.name}${route.allTabs ? ', all tabs' : ''}${route.webOnly ? ', web only' : ''}${pairing === undefined ? '' : ', paired'}`,
      );
      ws.on('close', () => {
        this.agents.delete(connected);
        log(`${route.agent} left`);
        this.armQuiet();
      });
    });
  }

  /** Once nobody has worked for a while: the moment to take newer code, in this relay first (the new one asks the
   * extensions as they connect again), else in the extensions. A person who is adding a device then is not cut off: it
   * looks again a moment later. */
  private armQuiet(): void {
    if (this.wss.clients.size > 0) return;
    clearTimeout(this.quiet);
    this.quiet = setTimeout(() => {
      this.updating = false; // agents may connect again: to this relay, or to the new one it restarts as
      if (this.devices.busy && !this.closing) return this.armQuiet();
      if (this.wss.clients.size > 0 || this.closing || this.restartIfStale()) return;
      for (const browser of this.browsers) this.askToReload(browser);
    }, this.options.quietMs ?? QUIET_MS);
  }

  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let status = 200;
    let body: unknown;
    try {
      const route = this.route(req);
      const fileBytes =
        (route?.kind === 'upload' && req.method === 'PUT') || (route?.kind === 'downloadFile' && req.method === 'GET');
      if (!fileBytes) limitRequest(req, this.options.requestMs ?? REQUEST_MS);
      const only = (auth: Auth) => (auth.by === 'pairing' ? auth.pairing : undefined);
      if (route?.kind === 'pairPage' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(PAIR_PAGE);
        return;
      }
      if (route?.kind === 'upload' && req.method === 'PUT') {
        // streamed into the pairing's folder, never read whole; a refused body is not read to its end
        const said = Number(req.headers['content-length']);
        const upload = { name: route.name, from: route.from, ...(Number.isSafeInteger(said) ? { bytes: said } : {}) };
        const [code, answer] = await this.uploads.save(route.pairing.id, upload, req);
        if (code === 201) log(`${route.agent}: saved a file it sent`);
        res
          .writeHead(code, { 'content-type': 'application/json', ...(code === 201 ? {} : { connection: 'close' }) })
          .end(JSON.stringify(answer));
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
      } else if (
        (route?.kind === 'done' && req.method === 'POST') ||
        (route?.kind === 'downloads' && req.method === 'GET')
      ) {
        // Only for a name the person allowed, or a live pairing's: never a way around the click.
        const browsers = await this.servedFor(route.agent, only(route.auth));
        if (browsers === undefined) [status, body] = [403, { error: notAllowedText(route.agent) }];
        else if (route.kind === 'done') body = { closed: await this.done(route.agent, browsers) };
        else {
          // a pairing's own downloads alone, without where the browser saved them; the relay token's, every one of the name
          const pairing = only(route.auth)?.id;
          body = { downloads: browsers.flatMap((browser) => browser.downloadsOf(route.agent, pairing)) };
        }
      } else if (route?.kind === 'downloadFile' && req.method === 'GET') {
        // the bytes of a finished download: a pairing's own alone, the relay token's of the name; once in full each
        const browsers = await this.servedFor(route.agent, only(route.auth));
        const pairing = only(route.auth)?.id;
        const whose = pairing === undefined ? route.agent : `${route.agent}'s pairing`;
        const path = browsers
          ?.map((browser) => browser.savedFile(route.agent, route.id, pairing))
          .find((each) => each !== undefined);
        const live = () => pairing === undefined || this.pairings.live(pairing) !== undefined;
        const served =
          browsers === undefined
            ? 'refused'
            : await this.downloads.send(pairing ?? `agent ${route.agent}`, route.id, path, res, live);
        if (served === 'cut') log(`${route.agent}: a download's bytes were cut short`);
        if (served === 'sent' || served === 'cut') return;
        if (served === 'refused') [status, body] = [403, { error: notAllowedText(route.agent) }];
        else if (served === 'missing') {
          [status, body] = [404, { error: `tabrika: ${whose} has no finished download ${route.id}` }];
        } else if (served === 'busy') {
          const error = `tabrika: ${whose} takes at most ${DOWNLOADS_AT_ONCE} downloads at once: wait for one to end`;
          [status, body] = [429, { error }];
        } else if (served === 'fetching') {
          const error = `tabrika: ${whose} is taking download ${route.id} already: wait for that fetch to end`;
          [status, body] = [409, { error }];
        } else if (served === 'ended') {
          [status, body] = [410, { error: `tabrika: ${whose} ended before download ${route.id} was given` }];
        } else {
          const error = `tabrika: ${whose} already took download ${route.id}: each is given once, in full`;
          [status, body] = [410, { error, taken: true }];
        }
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
            ({ id, agent, state, browser, until, sites }) => ({
              id,
              agent,
              state,
              ...(browser === undefined ? {} : { browser }),
              ...(until === undefined ? {} : { until }),
              ...(sites === undefined ? {} : { sites }),
            }),
          ),
        };
      } else if (route?.kind === 'unpair' && req.method === 'POST') {
        const pairing = this.pairings.holding(route.agent);
        if (pairing !== undefined) await this.endPairing(pairing, 'ended by tabrika unpair');
        body = { ended: pairing === undefined ? 0 : 1 };
      } else if (route?.kind === 'meetingPoint' && req.method === 'POST') {
        // `tabrika meeting-point` changed the hubs: every browser hears it now, and what came through a removed one ends
        this.hubs.changed();
        const hosts = (this.hubs.saved() ?? []).map(({ host }) => host);
        body = { meetingPoint: hosts[0] ?? null, hubs: hosts };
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

  /** `POST /pair` `{"agent","sites","forMs"?}`: a new pairing waiting for the person, its answer echoing the sites
   * (0.11.0) as the relay holds them. Anyone on the computer may ask, any account on a shared one included, so the
   * answer names no browser; only the person's click on the extension's page answers. */
  private async ask(body: unknown): Promise<[number, unknown]> {
    const { agent, forMs, expect, sites } = (typeof body === 'object' && body !== null ? body : {}) as {
      agent?: unknown;
      forMs?: unknown;
      expect?: unknown;
      sites?: unknown;
    };
    if (typeof agent !== 'string' || !isAgentName(agent)) return [400, { error: 'tabrika: name the agent to pair' }];
    if (forMs !== undefined && typeof forMs !== 'number') return [400, { error: 'tabrika: forMs is a number' }];
    if (expect !== undefined && typeof expect !== 'string')
      return [400, { error: 'tabrika: expect is a browser name' }];
    let held: Site[] | undefined;
    if (sites !== undefined) {
      try {
        held = takeSites(sites);
      } catch (error) {
        if (error instanceof GrantError) return [400, { error: error.message }];
        throw error;
      }
    } else if (this.sitesRequired) {
      return [400, { error: `tabrika: name the sites ${agent} needs: --read <site> or --write <site>` }];
    }
    if ([...this.agents].some((each) => each.name === agent && !this.isPaired(each))) {
      return [409, { error: `tabrika: an agent named ${agent} is connected with the relay token; pick another name` }];
    }
    // A name with tabs left open (an agent that never ran `tabrika done`) would hand them to the paired agent.
    if ((await this.browsersWithTabsOf(agent)).length > 0) {
      return [409, { error: `tabrika: tabs of ${agent} are still open in another browser; pick another name` }];
    }
    const length = forMs ?? (held === undefined ? DEFAULT_FOR_MS : ASK_FOR_MS);
    const { pairing, code, claim } = this.pairings.ask(agent, length, expect, held);
    log(`${agent}: a pairing link is out (${pairing.id}), waiting 10 minutes for the person`);
    const link = `http://127.0.0.1:${this.config.port}/pair/${pairing.id}#${code}`;
    return [
      201,
      { id: pairing.id, link, claim, codeUntil: pairing.codeUntil, ...(held === undefined ? {} : { sites: held }) },
    ];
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

  /** Sends a browser profile its port, the hubs whose remote links it takes (none unless the person saved one), their
   * devices (0.21.0) and its live pairings, for its icon menu and its page, with the check at Allow (0.13.1): whether it
   * is on, and whether the computer could ask at the last look; an extension older than 0.7.0 gets none. */
  private sendPairings(browser: Browser): void {
    if (browser.install === '') return;
    const hubs = this.hubs.saved();
    const list: PairingItem[] = this.pairings.allowed(browser.install).map((pairing) => {
      const { id, agent, until, sites, agentKey, device } = pairing;
      const hub = this.hubs.idOf(browser, pairing, hubs);
      return {
        id,
        agent,
        until: until ?? '',
        ...(sites === undefined ? {} : { sites }),
        ...(agentKey === undefined ? {} : { fingerprint: agentKey }),
        ...(hub === undefined ? {} : { hub }),
        ...(device === undefined || !takesDevices(browser) ? {} : { device }),
      };
    });
    const osCheck = { on: savedOsCheck(this.config.home), available: this.allow.check.available === true };
    browser.link
      .request('pairings', {
        port: this.config.port,
        list,
        ...this.hubs.told(browser, hubs),
        ...this.devices.told(browser),
        osCheck,
      })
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
    this.keyRefusalsTold.delete(pairing.id);
    // the files its agent sent go, those still arriving with them, and the downloads it is taking are cut
    this.uploads.end(pairing.id);
    this.downloads.end(pairing.id);
    // the computer's prompts about it stop: its link's, and its first changes'
    osEnd(this.allow, pairing.id);
    writesEnded(this.allow, pairing.id);
    const remote = this.remoteAskOf(pairing.id);
    const surfaces = closeAsk(this.allow, pairing.id);
    if (pairing.remote !== undefined && pairing.state !== 'expired') {
      // A remote pairing that ends before the person confirmed it: its page says so.
      const [shown, why] = endShown(pairing.why);
      if (shown === 'code-locked' || shown === 'signature-bad' || shown === 'stopped')
        for (const { card } of remote?.takers ?? []) card.end(shown);
      for (const surface of surfaces)
        surface.show(pairing.id, shown, pairing, {
          ...(why === undefined ? {} : { why }),
          ...(remote === undefined ? {} : { card: shownIn(remote, surface.browser).card }),
        });
      this.remoteHeard.delete(pairing.id);
      this.meetingPointDown.delete(pairing.id);
    }
    if (pairing.state === 'expired') {
      for (const surface of surfaces) surface.show(pairing.id, 'expired', pairing);
      log(`${pairing.agent}: the pairing link ${pairing.id} expired`);
      return;
    }
    // Cut at once: a closing handshake would leave the connection up to 30 seconds (each command checks too, agent.ts).
    for (const agent of this.pairedAgents.get(pairing.id) ?? []) agent.end(endedText(pairing));
    this.pairedAgents.delete(pairing.id);
    log(`${pairing.agent}: pairing ended (${pairing.why})`);
    if (pairing.install === undefined) return;
    // A remote pairing the person never confirmed gave no access: nothing to announce, no tab to close.
    const granted = pairing.remote === undefined || pairing.acked === true;
    const words = END_WORDS[pairing.why ?? ''] ?? (isStoppedFrom(pairing.why) ? pairing.why : undefined);
    if (granted) {
      this.options.notify?.(
        `Tabrika: ${pairing.agent}'s pairing with ${pairing.browser} ended${words === undefined ? '' : `: ${words}`}. Its tabs close.`,
      );
    }
    const browser = this.pairedBrowser(pairing);
    if (browser === undefined) return;
    // Its tabs close first, and only then does the browser hear the pairings without it, which drops its rules.
    if (granted) await this.closePairingTabs(browser, pairing);
    this.sendPairings(browser);
  }

  /** Closes an ended pairing's tabs: the browser is asked to (`closeTabs`, at most `CLOSE_TABS_MS`), then the relay
   * closes any left itself, as it does for an extension older than 0.11.0, which closes nothing. */
  private async closePairingTabs(browser: Browser, pairing: Pairing): Promise<void> {
    await browser.link
      .request('closeTabs', { pairing: pairing.id }, this.options.closeTabsMs ?? CLOSE_TABS_MS)
      .catch((error: unknown) => log(`${pairing.agent}: ${browser.name} did not close the pairing's tabs:`, error));
    await this.done(pairing.agent, [browser]).catch((error: unknown) =>
      log(`${pairing.agent}: tabs not closed:`, error),
    );
  }

  /** A remote link the relay had not seen opened in a browser: a new pairing waiting for the person, its card that
   * browser's alone. A link whose room is gone shows as expired, with nothing to allow; one that fails a check shows as
   * unknown, with the check's message. */
  private async remoteOpened(browser: Browser, event: RemoteLink): Promise<void> {
    const { agent, host: named } = event.remote;
    const surface = tabSurface(browser, event.tabId);
    /** The hub's host, while it is saved: the extension takes links of the saved hubs only, and one may be removed. */
    const takingHost = (): string => {
      const hub = this.hubs.taking(browser, named);
      if (hub === undefined) throw new PairingError(403, `tabrika: ${named} is not a hub saved on this computer`);
      // The card proves the agent's key before Allow (0.12.0): an extension older than that has no card to show.
      if (!hasKeys(browser)) throw new PairingError(426, OLDER_EXTENSION);
      return hub.host;
    };
    try {
      const started = await this.startLink(event, takingHost, (ask) => {
        ask.remote = remoteAsk(agent, (code) => ({ card: new KeyCard(agent, code), browser }));
      });
      if (started !== 'waiting') {
        surface.show(event.id, started === 'gone' ? 'expired' : started, undefined, { agent });
        return;
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      log(`${browser.name}: a remote pairing link was not taken: ${why}`);
      // The page says why: only a check's own message, never an error that could hold anything else.
      const shown = error instanceof PairingError ? { why } : {};
      if (!this.pairings.has(event.id)) {
        surface.show(event.id, 'unknown', undefined, shown);
        return;
      }
    }
    pairingEvent(this.allow, browser, { event: 'pairOpened', tabId: event.tabId, id: event.id, code: event.code });
  }

  /** The checks a local `POST /pair` makes, of a remote link the relay had not seen; then, once the meeting point says
   * its room is still there, its pairing and the relay's end of it. */
  private async startLink(
    { id, code, remote: { agent, forMs, sites: named } }: LinkRead,
    host: () => string,
    opened: (ask: PairingAsk) => void,
  ): Promise<'waiting' | 'no-sites' | 'gone'> {
    const at = host();
    if (!isAgentName(agent)) throw new PairingError(400, `tabrika: ${agent} is not an agent name`);
    // A link of the older form names no sites: once sites are required, it pairs nothing.
    if (named === undefined && this.sitesRequired) {
      log(`${agent}: a remote pairing link that names no sites opened (${id}); nothing to allow`);
      return 'no-sites';
    }
    let sites: Site[] | undefined;
    try {
      sites = named === undefined ? undefined : sitesFromText(named);
    } catch (error) {
      if (error instanceof GrantError) throw new PairingError(400, error.message);
      throw error;
    }
    if ([...this.agents].some((each) => each.name === agent && !this.isPaired(each))) {
      throw new PairingError(409, `tabrika: an agent named ${agent} is connected with the relay token`);
    }
    if (this.pairings.holding(agent) !== undefined) {
      throw new PairingError(409, `tabrika: ${agent} already has a pairing`);
    }
    const leftIn = await this.browsersWithTabsOf(agent);
    if (leftIn.length > 0)
      throw new PairingError(409, `tabrika: tabs of ${agent} are still open in ${leftIn.join(', ')}`);
    if (await this.roomGone(at, id, code)) {
      log(`${agent}: a remote pairing link opened whose room is gone (${id}); nothing to allow`);
      return 'gone';
    }
    // read again: a hub removed while its room was asked takes no link
    const remote = { host: host(), seat: linkBrowserSeat(code) };
    // The card proves the agent's key before Allow: the relay's end starts now, with the link's own ask, and the link
    // counts toward the waiting ones only once its agent connected.
    const pairing = this.pairings.remoteAsk(id, code, agent, forMs, remote, sites, true);
    opened(askOf(this.allow, id));
    this.remoteHeard.set(id, (this.options.clock ?? Date.now)());
    this.startRemote(pairing, code, { forMs, ...(sites === undefined ? {} : { sites }) });
    log(`${agent}: a remote pairing link opened (${id}), waiting 10 minutes for the person`);
    this.devices.visits.changed();
    return 'waiting';
  }

  /** Lets go of a link no browser takes from a device (0.22.0): the relay leaves its room, which stays, and knows nothing
   * of the link any more, as if it was never opened, so that the person opens it on this computer. */
  private letGo(pairing: Pairing): void {
    const { id, agent } = pairing;
    const end = this.remotes.get(id);
    this.remotes.delete(id);
    this.remoteHeard.delete(id);
    this.meetingPointDown.delete(id);
    this.pairings.letGo(pairing);
    end?.stop();
    log(`${agent}: no browser takes its link from a device (${id}): it waits to be opened on this computer`);
    for (const surface of closeAsk(this.allow, id)) surface.show(id, 'unknown', pairing, { letGo: true });
  }

  /** Whether the meeting point no longer holds a remote link's room: its 404 (ended, or never made) or 403 (the link's
   * seat opens nothing: not this link's room), asked with a control socket opened and closed at once. A meeting point
   * that does not answer in `ROOM_CHECK_MS` says nothing: the link is asked, and its page says when the meeting point
   * cannot be reached, as before. */
  private async roomGone(host: string, id: string, code: string): Promise<boolean> {
    const opening = this.meetingPointAt(host).control(id, linkBrowserSeat(code));
    const gone = opening.then(
      (socket) => {
        socket.close(1000, 'checked');
        return false;
      },
      (error: unknown) => error instanceof MeetingPointError && (error.status === 404 || error.status === 403),
    );
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ROOM_CHECK_MS);
    });
    const answer = await Promise.race([gone, late]);
    clearTimeout(timer);
    return answer;
  }

  /** The meeting point at a host: a pairing keeps the hub it was made through, whichever others the person saves. */
  private meetingPointAt(host: string): MeetingPoint {
    const known = this.meetingPoints.get(host) ?? meetingPointFrom(this.options.meetingPoint, host);
    this.meetingPoints.set(host, known);
    return known;
  }

  /** The relay's end of a remote pairing: with the link's code as its link opens (its card waits for the agent), with K
   * for a live pairing after a restart (a link that waited then ended at load). `asked`: the length and sites the link
   * named, which its first connection's key binds (the person may have kept less). */
  private startRemote(pairing: Pairing, code?: string, asked?: { forMs: number; sites?: Site[] }): void {
    const remote = pairing.remote;
    if (remote === undefined || this.remotes.has(pairing.id)) return;
    const linkSites = asked === undefined ? pairing.sites : asked.sites;
    const end = new BrowserEnd(
      this.meetingPointAt(remote.host),
      {
        id: pairing.id,
        agent: pairing.agent,
        forMs: asked?.forMs ?? pairing.forMs,
        ...(linkSites === undefined ? {} : { sites: sitesText(linkSites) }),
        seat: remote.seat,
        ...(code === undefined ? {} : { code }),
        ...(remote.key === undefined ? {} : { key: remote.key }),
      },
      {
        first: () => {
          this.heardFrom(pairing);
          if (end.state.key !== undefined) remote.key = end.state.key;
          this.pairings.changed(); // K first, then the seat's new secret (saved)
        },
        keys: () =>
          end.state.key === undefined
            ? this.remoteAskOf(pairing.id) !== undefined
            : (pairing.agentKey ?? this.remoteAskOf(pairing.id)?.proof?.agentFingerprint) !== undefined,
        ...(this.remoteAskOf(pairing.id) !== undefined
          ? { firstContact: (socket: TLSSocket, number: string) => firstContact(this.allow, pairing, socket, number) }
          : {}),
        saved: () => {
          remote.seat = end.state.seat;
          this.pairings.changed();
        },
        stream: (socket) => {
          this.remoteStream(pairing, socket).catch((error: unknown) => {
            log(`${pairing.agent}: a connection through the meeting point failed:`, error);
            socket.destroy();
          });
        },
        status: (state, why) => {
          if (state === 'gone') {
            // a link whose card waits ends with its room too (its agent stopped, or the room's time ran out)
            const open =
              this.pairings.live(pairing.id) ??
              (this.remoteAskOf(pairing.id) !== undefined ? this.pairings.waitingOne(pairing.id) : undefined);
            if (open !== undefined) void this.endPairing(pairing, why);
            return;
          }
          if (state === 'down') log(`${pairing.agent}: ${why}`);
          // a card that waits for its agent says when the meeting point cannot be reached, and waits on once it can
          const waits = this.remoteAskOf(pairing.id);
          if (state === 'down' && waits?.met === false && !this.meetingPointDown.has(pairing.id)) {
            this.meetingPointDown.add(pairing.id);
            for (const surface of this.allow.asks.get(pairing.id)?.surfaces ?? [])
              surface.show(pairing.id, 'meeting-point-down', pairing, { card: shownIn(waits, surface.browser).card });
          }
          if (state === 'up' && this.meetingPointDown.delete(pairing.id)) {
            this.remoteHeard.set(pairing.id, (this.options.clock ?? Date.now)());
            showCard(this.allow, pairing);
          }
        },
      },
    );
    this.remotes.set(pairing.id, end);
    end.start();
    // Confirmed before a restart: the meeting point hears it again, in case the first word never reached it.
    if (pairing.acked === true && pairing.until !== undefined) end.confirm(Date.parse(pairing.until));
  }

  /** What waits about a remote link: its cards, each with its browser. */
  private remoteAskOf(id: string): RemoteAsk | undefined {
    return this.allow.asks.get(id)?.remote;
  }

  /** The person allowed a remote link: its room is confirmed until the pairing's end. */
  private confirmRemote(pairing: Pairing): void {
    this.remoteHeard.delete(pairing.id);
    this.remotes.get(pairing.id)?.confirm(Date.parse(pairing.until ?? ''));
  }

  /** The person refused a remote link: the relay's end of it stops, and its room ends. */
  private async endRemote(id: string): Promise<void> {
    this.remoteHeard.delete(id);
    const end = this.remotes.get(id);
    this.remotes.delete(id);
    await end?.end();
  }

  /** The agent of a remote pairing that is not confirmed yet connected: it is still there. */
  private heardFrom(pairing: Pairing): void {
    if (this.remoteAskOf(pairing.id) !== undefined)
      this.remoteHeard.set(pairing.id, (this.options.clock ?? Date.now)());
  }

  /** Ends each remote link whose card waits for its agent and whose agent has not connected for `AGENT_SILENT_MS`: its
   * page says the agent never connected, and its room ends. A meeting point the relay cannot reach stops the count,
   * since no agent could connect then. */
  private endSilentRemotes(): void {
    const now = (this.options.clock ?? Date.now)();
    for (const [id, { remote }] of this.allow.asks) {
      if (remote?.met !== false || this.meetingPointDown.has(id)) continue;
      const heard = this.remoteHeard.get(id) ?? now;
      if (now - heard < AGENT_SILENT_MS) continue;
      const pairing = this.pairings.waitingOne(id);
      if (pairing === undefined) continue;
      log(`${pairing.agent}: the agent of a remote link never connected in ${AGENT_SILENT_MS / 1000} s; it ends`);
      void this.endPairing(pairing, NEVER_CONNECTED);
    }
  }

  /** A connection of a remote pairing with K, waiting for the person or live: one bound to a key proves it first (its
   * one frame), else it is refused, with nothing reaching the browser, and the person is told once. */
  private async remoteStream(pairing: Pairing, socket: TLSSocket): Promise<void> {
    if (this.pairings.live(pairing.id) === undefined && this.pairings.waitingOne(pairing.id) === undefined) {
      socket.destroy();
      return;
    }
    this.heardFrom(pairing);
    const bound = pairing.agentKey ?? this.remoteAskOf(pairing.id)?.proof?.agentFingerprint;
    if (bound !== undefined) {
      const refused = await checkLaterProof(socket, bound);
      if (refused !== undefined) {
        this.keyRefused(pairing, socket, refused);
        return;
      }
    }
    this.tunnelled.set(socket, pairing.id);
    this.http.emit('connection', socket);
    // the frame left the socket paused, with any bytes after it put back: the HTTP server reads on from them
    socket.resume();
  }

  /** Refuses a connection that did not prove a pairing's key: 403 on the connection, and the person told the first
   * time. */
  private keyRefused(pairing: Pairing, socket: TLSSocket, why: string): void {
    const body = JSON.stringify({ error: why });
    socket.on('error', () => {});
    socket.end(
      `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n` +
        `connection: close\r\n\r\n${body}`,
    );
    log(`${pairing.agent}: refused a connection that did not prove the pairing's key`);
    if (this.keyRefusalsTold.has(pairing.id)) return;
    this.keyRefusalsTold.add(pairing.id);
    this.options.notify?.(keyRefusedText(pairing.agent));
  }

  /** The agent is done: its tabs close in the browsers given (servedFor; its own only, for a paired agent). A browser
   * that fails is skipped. */
  private async done(agent: string, browsers: readonly Browser[]): Promise<number> {
    this.memory.forgetAgent(agent);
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
   * `/devtools/browser/<agent>[?browser=<name>][&tabs=all]`, `/done/<agent>`, `/downloads/<agent>`, `/status`,
   * `/proof/<nonce>`, `/files/<agent>?name=<name>` or `/downloads/<agent>/<id>`, from this user's own programs only:
   * never from a web page (it sends an Origin) or through another host name (DNS rebinding).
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
    const file = FILE_ROUTE.exec(pathname);
    if (file !== null) {
      const [, sender, owner, id = ''] = file;
      const agent = sender ?? owner ?? '';
      if (!isAgentName(agent) || (owner !== undefined && !DOWNLOAD_ID.test(id))) return undefined;
      if (paired !== undefined && agent !== paired.agent) {
        return { kind: 'refused', reason: `tabrika: this pairing is for ${paired.agent} only` };
      }
      if (owner !== undefined) return { kind: 'downloadFile', agent, id, auth };
      // An upload goes to a pairing's own folder. An agent with the relay token, or the MCP server's (the web only),
      // works on this computer and needs none.
      if (paired === undefined || paired.sites === undefined || searchParams.get('web') === 'only') {
        return {
          kind: 'refused',
          reason: 'tabrika: only a paired agent sends files to Tabrika; an agent on this computer uploads its own',
        };
      }
      return { kind: 'upload', agent, name: searchParams.get('name'), from: searchParams.get('from'), pairing: paired };
    }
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
    // The MCP server's agents ask for the web only (`?web=only`). A pairing that names its sites is held to them
    // instead, as an agent on this computer is on them (grant.ts: no file: page, no upload of a file it did not send);
    // one that names none, as only a relay that does not require sites holds, has no list to hold it and stays on the
    // web only.
    const webOnly = searchParams.get('web') === 'only' || (paired !== undefined && paired.sites === undefined);
    return { kind: 'connect', agent: value, browser, allTabs, pace, webOnly, auth };
  }

  /** Why a paired agent's pairing no longer holds, as the agent reads it; undefined while it is live. */
  private pairingGone(pairing: Pairing): string | undefined {
    return this.pairings.live(pairing.id) === undefined ? endedText(pairing) : undefined;
  }

  /** A tunnelled connection's pairing: served once the person allowed it (its Allow confirms the room, `acked`),
   * refused while it waits for them, none once ended. */
  private tunnelAuth(id: string): Auth | 'unconfirmed' | undefined {
    const pairing = this.pairings.live(id) ?? this.pairings.waitingOne(id);
    if (pairing?.remote === undefined) return undefined;
    return pairing.state === 'allowed' && pairing.acked === true ? { by: 'pairing', pairing } : 'unconfirmed';
  }

  /** The relay token, or the token of a live pairing. */
  private auth(candidate: string): Auth | undefined {
    const given = Buffer.from(candidate);
    if (given.length === this.config.token.length && timingSafeEqual(given, this.config.token)) return { by: 'token' };
    const pairing = this.pairings.byToken(candidate);
    return pairing === undefined ? undefined : { by: 'pairing', pairing };
  }
}

/** Why a remote link opened in a browser whose extension is older than 0.12.0 pairs nothing: it has no card. */
export const OLDER_EXTENSION =
  'tabrika: Tabrika in this browser is older than 0.12.0, which proves the agent before Allow: update it, then open the link again';

/** What the page of a waiting link says, in `why`, once the hub it goes through is not saved any more (0.20.0). */
export const HUB_REMOVED_WHY = 'tabrika: the hub this link goes through is not saved on this computer any more';

/** What a remote pairing's page shows when it ends before the person allowed it, and the `why` it says. */
function endShown(why: string | undefined): [PromptState | 'failed', string | undefined] {
  switch (why) {
    case OS_FAILED:
      return ['failed', undefined];
    case NEVER_CONNECTED:
      return ['stopped', undefined];
    case TOO_MANY:
      return ['stopped', TOO_MANY_WHY];
    case SIGNATURE_BAD:
      return ['signature-bad', undefined];
    case CODE_LOCKED:
      return ['code-locked', undefined];
    case HUB_REMOVED:
      return ['unknown', HUB_REMOVED_WHY];
    default:
      // a check's own message, which holds no token, code or seat
      return why?.startsWith('tabrika: ') === true ? ['unknown', why] : ['expired', undefined];
  }
}

/** Why `/done` or `/downloads` is refused for a name. */
const notAllowedText = (agent: string): string =>
  `tabrika: ${agent} is not a name the person allowed in a connected browser, nor a live pairing's; it connects first, ` +
  'and the person allows it';

/** What a paired agent reads once its pairing ended. */
const endedText = ({ agent, why }: Pairing): string =>
  `tabrika: ${agent}'s pairing ended (${isStoppedFrom(why) ? 'the person stopped it' : (why ?? 'it ended')}): ask the person again`;

/** A request's JSON body, at most MAX_BODY bytes; undefined when it is empty or not JSON. */
/** Node's own limit on receiving a whole request (5 minutes), on one request: the relay's server has none, so that a
 * file's routes keep their own clocks (files.ts). */
const REQUEST_MS = 300_000;

/** Cuts a request whose body has not all arrived within `ms`. */
function limitRequest(req: IncomingMessage, ms: number): void {
  if (req.complete) return;
  const timer = setTimeout(() => {
    if (!req.complete) req.socket.destroy();
  }, ms);
  timer.unref();
  req.once('end', () => clearTimeout(timer));
  req.once('close', () => clearTimeout(timer));
}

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
