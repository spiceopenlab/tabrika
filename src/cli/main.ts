#!/usr/bin/env node
// tabrika: agent-browser in the person's own browser, through the Tabrika relay. Each caller is an agent with its own
// agent-browser session and its own background tabs, grouped under its name.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  browserProblem,
  type Found,
  INSTALLABLE,
  installArgs,
  installUsage,
  lookFor,
} from '../../installer/src/browsers.ts';
import {
  commandLine,
  elevationProblem,
  forTerminal,
  npxLine,
  privateApp,
  privateAppText,
  stopText,
} from '../../installer/src/checks.ts';
import { argsOf, type Command, pathOf, spawnOptions } from '../platform/command.ts';
import { requireSupported, systemOf, windowsFolders } from '../platform/system.ts';
import type { Download } from '../relay/browser.ts';
import { type Config, configIfValid, configOrExit, DEFAULT_PORT, homeOf, proofOf } from '../relay/config.ts';
import { grantText } from '../relay/grant.ts';
import { pairingProof } from '../relay/pairing.ts';
import type { RelayStatus } from '../relay/relay.ts';
import { reloadAsk } from '../relay/reload-ask.ts';
import { HttpMeetingPoint } from '../relay/remote.ts';
import { startRelay, stopRelay } from '../relay/start.ts';
import { agentsAtWork } from '../setup/relay-busy.ts';
import {
  installedParts,
  leftToPerson,
  leftToPersonOnWindows,
  type Part,
  removeParts,
  removeWindowsParts,
  stateProblem,
  windowsParts,
} from '../setup/uninstall.ts';
import { apartLine, checkInBackground } from '../update/check.ts';
import { updateRuns } from '../update/lock.ts';
import { unfinishedLine } from '../update/unfinished.ts';
import { VERSION } from '../version/version.ts';
import { atInstall, notStarted } from './agent-browser.ts';
import { agentName } from './agent-name.ts';
import {
  EXTENSION_FOLDER,
  installed,
  launchdHolds,
  notLoaded,
  openExtensionsPage,
  portHeld,
  ROOT,
  setup,
  steps,
  waitForExtension,
} from './install.ts';
import { keyCommand, keysCommand } from './keys.ts';
import { meetingPointCommand } from './meeting-point.ts';
import { notAllowed } from './not-allowed.ts';
import { otherProgram } from './other-program.ts';
import { outOfStep } from './out-of-step.ts';
import { type AnyTokenFile, isRemote, type Paired, pair, parsePairArgs, readTokenFile } from './pair.ts';
import { agentBrowserProblem, pathAdvice, windowsPathAdvice } from './prerequisites.ts';
import { RECONNECT_WAITS_MS, runResuming } from './resume.ts';
import { downloadTarget, type TransferIo, type TransferRelay, download as takeDownload, upload } from './transfer.ts';
import {
  BROWSER_AWAY,
  NOT_PAIRED_YET,
  PAIRING_ENDED,
  pairRemote,
  type StartedTunnel,
  TunnelError,
  tunnelCommand,
  tunnelFor,
} from './tunnel.ts';
import {
  mayStartRelay,
  openExtensionsPageOnWindows,
  prepareFolders,
  RELAY_START_MS,
  secretPlaceProblem,
  toolCommand,
} from './windows.ts';

/** Windows' paths, or the Mac's on any other system. The CLI never stops on Linux: an agent paired from a Linux machine
 * (a sandbox, a container) runs it against a browser elsewhere. Setup, the relay and the host stop there instead, and
 * an old Windows stops here. */
const SYSTEM = systemOf() === 'win32' ? requireSupported() : systemOf();
const WINDOWS = SYSTEM === 'win32';
/** This computer, as a message names it. */
const COMPUTER = WINDOWS ? 'PC' : 'Mac';

const USAGE = `tabrika: drive your own browser (your sign-ins) in background tabs, with agent-browser.${
  WINDOWS
    ? `\nIn PowerShell: type tabrika.cmd, put a ref in quotes (tabrika.cmd click '@e3'), and set a variable first, for the
window ($env:TABRIKA_AGENT = 'research-1').`
    : ''
}

  tabrika <agent-browser command> [args]   e.g. tabrika open https://mail.google.com; tabrika snapshot -i
  tabrika download <selector> <path>       click what starts a download and copy the file to the path
  tabrika upload <selector> <file…>        put files in a file field (a paired agent sends them to Tabrika first)
  tabrika downloads                        the downloads your tabs started, and where each file is
  tabrika status                           the relay, the browsers connected, and your agent name
  tabrika version                          the versions of this code, the relay and each browser's extension
  tabrika install [chrome|brave|edge] [--profile <folder>]
                                           set Tabrika up on this ${COMPUTER} and in a browser (chrome by default), or in
                                           another profile of it (its folder, e.g. "Profile 1", from chrome://version)
  tabrika update                           bring Tabrika to the newest version now (it also does so by itself)
  tabrika mcp [add claude|codex]           serve the same tools over MCP, or add that server to Claude Code or Codex
  tabrika done                             close your tabs and end your browser session
  tabrika pair <agent> --read <site,…> --write <site,…> --token-file <path> [--for 1h] [--expect <browser>]
                                           ask for a link that lets an agent without access to this Mac's Tabrika
                                           use those sites (Read or Write each) in the browser profile where the
                                           person opens it and clicks Allow; they may keep fewer, or less access
  tabrika pair <agent> --remote <meeting point> --read <site,…> --write <site,…> --token-file <path> [--for 1h]
                [--key <file> | --key-signer <socket>] [--skip-known-code] [--require-keys]
                                           the same for an agent on another computer: run it there; the link goes
                                           through the person's meeting point, and the first time they type the code
                                           you see. Your key: agent.key in Tabrika's folder, made on first use, or the
                                           file or signer named; --skip-known-code: no code for a browser known both ways;
                                           --require-keys: refuse a browser whose Tabrika cannot prove its key
  tabrika key [--key <file> | --key-signer <socket>]
                                           your agent key's fingerprint (never the key)
  tabrika keys trust <fingerprint> [--key <file>]
                                           trust a browser key, only once the person said they typed its code
  tabrika meeting-point [<host> [--name <name>] | --off [<host>]]
                                           the meeting points this Mac's browsers take remote links from (Tabrika's
                                           page calls each a hub): the ones you deployed (README, "A meeting point of
                                           your own"). <host>: add one, checked before it is saved, or name a saved one
                                           again; --off: remove one, and end what was paired through it
  tabrika pairings                         the agents paired by a link, and until when
  tabrika unpair <agent>                   end that agent's pairing now and close its tabs
  tabrika uninstall [--yes [--now]]        list what Tabrika put on this ${COMPUTER}; with --yes, remove it (--now: even
                                           while agents work)
  tabrika name                             your agent name

An agent sees only the tabs it opened. TABRIKA_TABS=all lets it see and use the person's open tabs too.
TABRIKA_AGENT names the agent (give each parallel subagent its own). TABRIKA_BROWSER picks the browser when several
are connected, by any part of its name: chrome, brave, edge, or a profile's account (e.g. gmail). An agent stays in the
browser it started in until \`tabrika done\`. TABRIKA_PACE=polite spaces its page loads of one site (3 s apart, shared
by every agent); every agent leaves a site alone for a while when it answers "too many requests".
TABRIKA_TOKEN_FILE=<path> (or --token-file <path> before the command) makes a paired agent use its pairing's token
file instead of this Mac's Tabrika token; a remote pairing's runs through \`tabrika tunnel <path>\`, started by itself.`;

const RELAY_JOB = 'dev.tabrika.relay';
/** How long a click has to start a download, and the download to finish. */
const DOWNLOAD_START_MS = 15_000;
const DOWNLOAD_FINISH_MS = 10 * 60_000;
const DOWNLOAD_POLL_MS = 250;

class RelayClient {
  private readonly config: Config;
  private readonly base: string;

  /** Whose status to ask for, and the browser it asked for: the relay then says whether that agent's browser is here. */
  private readonly forAgent: string;

  /** The pairing whose token this client holds, when it is a paired agent's. */
  private readonly pairing: string | undefined;

  /** The relay is the person's on another computer, through this computer's tunnel (`tabrika tunnel`). */
  private readonly remote: boolean;

  constructor(config: Config, agent?: string, browser?: string, pairing?: string, remote = false) {
    this.config = config;
    this.pairing = pairing;
    this.remote = remote;
    this.base = `http://127.0.0.1:${config.port}`;
    const query = new URLSearchParams();
    if (agent !== undefined) query.set('agent', agent);
    if (browser !== undefined) query.set('browser', browser);
    this.forAgent = query.size > 0 ? `?${query}` : '';
  }

  get headers(): Record<string, string> {
    return { authorization: `Bearer ${this.config.token}` };
  }

  cdpUrl(agent: string, browser: string | undefined, allTabs: boolean, polite: boolean, webOnly = false): string {
    const query = new URLSearchParams();
    if (browser) query.set('browser', browser);
    if (allTabs) query.set('tabs', 'all');
    if (polite) query.set('pace', 'polite');
    if (webOnly) query.set('web', 'only');
    const search = query.size > 0 ? `?${query}` : '';
    return `ws://127.0.0.1:${this.config.port}/devtools/browser/${agent}${search}`;
  }

  /** The relay's version and the browsers connected, or undefined when the relay does not answer. */
  async status(): Promise<RelayStatus | undefined> {
    try {
      if (!(await this.isRelay())) return this.otherProgram();
      const response = await fetch(`${this.base}/status${this.forAgent}`, {
        headers: this.headers,
        // through the tunnel each request is a new connection through the meeting point
        signal: AbortSignal.timeout(this.remote ? 30_000 : 2000),
      });
      ended(response);
      if (!response.ok) return undefined;
      const body = (await response.json()) as RelayStatus | { browsers: string[] };
      // A relay older than 0.2.0 names the browsers alone.
      if (!('relay' in body)) return { relay: '', browsers: body.browsers.map((name) => ({ name, version: '' })) };
      return body;
    } catch {
      return undefined;
    }
  }

  /** The relay's status, after starting the relay if it is not running. */
  async start(): Promise<RelayStatus> {
    return (
      (await this.ensure()) ??
      fail(
        4,
        this.remote
          ? BROWSER_AWAY
          : ((this.pairing === undefined ? unfinishedLine(this.config.home) : undefined) ??
              'tabrika: the relay is not running. Run `tabrika install chrome` (or brave, edge): it starts it again.'),
      )
    );
  }

  /** The relay's status once the agent's browser is connected to it, waiting through the reconnect tries (a relay or
   * an extension that just restarted connects again within seconds); undefined if it did not come. */
  async withBrowser(): Promise<RelayStatus | undefined> {
    let status = await this.ensure();
    for (const wait of RECONNECT_WAITS_MS) {
      if (status?.agent?.several !== undefined || hasBrowser(status)) return status;
      await sleep(wait);
      status = await this.ensure();
    }
    return hasBrowser(status) ? status : undefined;
  }

  /** The relay's status, after asking launchd (on Windows, the starter) to start it if it does not answer; undefined
   * if it still does not. */
  async ensure(): Promise<RelayStatus | undefined> {
    let status = await this.status();
    if (status) return status;
    // a paired agent's relay is the person's to start
    if (this.pairing === undefined) {
      if (!WINDOWS) spawnSync('launchctl', ['kickstart', `gui/${process.getuid?.()}/${RELAY_JOB}`], spawnOptions());
      // a relay another command started in the last 30 s may still be starting: it is waited for, never doubled
      else if (mayStartRelay(this.config.home)) startRelay({ system: SYSTEM });
    }
    // a cold start on Windows (Node, whoami, icacls, an antivirus's first look) takes far longer than launchd's
    const waitMs = WINDOWS && this.pairing === undefined ? RELAY_START_MS : 5000;
    for (let tries = 0; tries < waitMs / 250 && !status; tries++) {
      await sleep(250);
      status = await this.status();
    }
    return status;
  }

  async done(agent: string): Promise<number> {
    try {
      const response = await fetch(`${this.base}/done/${agent}`, {
        method: 'POST',
        headers: this.headers,
        signal: AbortSignal.timeout(this.remote ? 30_000 : 10_000),
      });
      ended(response);
      return ((await response.json()) as { closed?: number }).closed ?? 0;
    } catch {
      return 0;
    }
  }

  /** The downloads the agent's own tabs started, oldest first. */
  async downloads(agent: string): Promise<Download[]> {
    const response = await fetch(`${this.base}/downloads/${agent}`, {
      headers: this.headers,
      signal: AbortSignal.timeout(this.remote ? 30_000 : 5000),
    });
    ended(response);
    if (!response.ok) return fail(4, `tabrika: the relay did not list your downloads (${response.status}).`);
    return ((await response.json()) as { downloads: Download[] }).downloads;
  }

  private otherProgram(): never {
    const paired = this.pairing !== undefined;
    return fail(4, otherProgram(this.config.port, { windows: WINDOWS, home: this.config.home, paired }));
  }

  /** The program on the port proves it holds the token, before the token is sent to it. Throws when nothing answers. */
  private async isRelay(): Promise<boolean> {
    const nonce = randomBytes(16).toString('hex');
    const query = this.pairing === undefined ? '' : `?pairing=${this.pairing}`;
    const response = await fetch(`${this.base}/proof/${nonce}${query}`, { signal: AbortSignal.timeout(2000) });
    if (this.pairing !== undefined && response.status === 404) return fail(3, PAIRING_ENDED);
    const { proof } = (await response.json().catch(() => ({}))) as { proof?: unknown };
    const expected =
      this.pairing === undefined
        ? proofOf(this.config.token, nonce)
        : pairingProof(this.config.token.toString(), nonce);
    return response.ok && proof === expected;
  }

  /** The pairings, waiting or live (relay token). */
  async pairings(): Promise<{ agent: string; state: string; browser?: string; until?: string }[]> {
    if (!(await this.isRelay())) return this.otherProgram();
    const response = await fetch(`${this.base}/pairings`, { headers: this.headers, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return fail(4, `tabrika: the relay did not list its pairings (${response.status}).`);
    return ((await response.json()) as { pairings: { agent: string; state: string }[] }).pairings;
  }

  /** Tells the relay the saved meeting points changed, so its browsers hear it now: false when no relay answers, and
   * `old` when it is one of before 0.20.0, which reads another file and ends nothing. */
  async meetingPointChanged(): Promise<boolean | 'old'> {
    try {
      if (!(await this.isRelay())) return false;
      const response = await fetch(`${this.base}/meeting-point`, {
        method: 'POST',
        headers: this.headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return false;
      const heard = (await response.json().catch(() => ({}))) as { hubs?: unknown };
      return Array.isArray(heard.hubs) ? true : 'old';
    } catch {
      return false;
    }
  }

  /** Ends an agent's pairing (relay token): 1 when there was one. */
  async unpair(agent: string): Promise<number> {
    if (!(await this.isRelay())) return this.otherProgram();
    const response = await fetch(`${this.base}/unpair/${agent}`, {
      method: 'POST',
      headers: this.headers,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return fail(4, `tabrika: the relay did not end it (${response.status}).`);
    return ((await response.json()) as { ended: number }).ended;
  }
}

class AgentBrowser {
  private readonly agent: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cdpUrl: string;
  private readonly home: string | undefined;
  private found: Command | string | undefined;

  /** `home`: Tabrika's folder, whose tools.json keeps agent-browser's full path on Windows; none for a paired agent. */
  constructor(agent: string, cdpUrl: string, headers: Record<string, string>, home?: string) {
    this.agent = agent;
    this.cdpUrl = cdpUrl;
    this.home = home;
    // The token goes in a header, through the environment: never in a URL or on a command line.
    this.env = { ...process.env, AGENT_BROWSER_CDP_HEADERS: JSON.stringify(headers) };
  }

  /** agent-browser by its name on macOS, by its full path on Windows (never one in the current folder), found once. */
  private command(): Command | string {
    this.found ??= toolCommand('agent-browser', {
      system: SYSTEM,
      env: process.env,
      ...(this.home === undefined ? {} : { home: this.home }),
    });
    return this.found;
  }

  run(args: string[]): { status: number; stdout: string; stderr: string } {
    const command = this.command();
    if (typeof command === 'string') return fail(5, command);
    const result = spawnSync(
      command.file,
      argsOf(command, ['--session', this.agent, '--cdp', this.cdpUrl, ...args]),
      spawnOptions({ encoding: 'utf8', env: this.env, maxBuffer: 256 * 1024 * 1024 }),
    );
    const stopped = notStarted(result, command, { system: SYSTEM, env: process.env });
    if (stopped !== undefined) return fail(5, stopped);
    return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  }

  /** What agent-browser printed for these arguments, or nothing when it cannot be found or run. */
  private quietly(args: string[]): string {
    const command = this.command();
    if (typeof command === 'string') return '';
    return spawnSync(command.file, argsOf(command, args), spawnOptions({ encoding: 'utf8' })).stdout ?? '';
  }

  isRunning(): boolean {
    return this.quietly(['session', 'list'])
      .split(/\r?\n/)
      .some((line) => line.trim() === this.agent);
  }

  /** A background tab is throttled by the browser: keep the agent's tab running at full speed. */
  begin(): void {
    this.run(['tab', 'keep', 'live']);
  }

  end(): void {
    this.quietly(['--session', this.agent, 'close']);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A remote pairing's tunnel answers 410 once the pairing has ended. */
function ended(response: Response): void {
  if (response.status === 410) fail(3, PAIRING_ENDED);
}

/** Whether the agent's browser is connected (a relay older than 0.2.0 says only whether any is). */
function hasBrowser(status: RelayStatus | undefined): status is RelayStatus {
  if (status === undefined) return false;
  return status.agent === undefined ? status.browsers.length > 0 : status.agent.browser !== null;
}

/** Which relay and which connection of the agent's browser its connection was made on: it changes when either
 * restarts, and not when another browser does. */
function connectionOf({ started, agent }: RelayStatus): string {
  return `${started ?? ''} ${agent?.browser ?? ''} ${agent?.since ?? ''}`;
}

/** The MCP clients `tabrika mcp add` knows, and how each adds a local server. */
const MCP_CLIENTS: Record<string, (name: string, command: string[]) => string[]> = {
  claude: (name, command) => ['mcp', 'add', '--scope', 'user', name, '--', ...command],
  codex: (name, command) => ['mcp', 'add', name, '--', ...command],
};

/** `tabrika mcp` serves the same tools over MCP (stdio, on this computer only); `tabrika mcp add claude|codex` adds it
 * to that tool for this user. The command names this Node and this folder, so it needs nothing on PATH. Claude Code and
 * Codex run by their names on macOS, by their full paths on Windows (`home`'s tools.json, else found on PATH). */
function mcp(args: string[], home: string | undefined): number {
  const server = fileURLToPath(new URL('../mcp/main.ts', import.meta.url));
  const command = [process.execPath, server];
  if (args[0] !== 'add')
    return spawnSync(command[0] ?? 'node', command.slice(1), spawnOptions({ stdio: 'inherit' })).status ?? 1;
  const client = (args[1] ?? '').toLowerCase();
  const add = Object.hasOwn(MCP_CLIENTS, client) ? MCP_CLIENTS[client] : undefined;
  if (add === undefined) {
    return fail(2, `tabrika: say which tool to add the MCP server to: ${Object.keys(MCP_CLIENTS).join(' or ')}.`);
  }
  const found = toolCommand(client, { system: SYSTEM, env: process.env, ...(home === undefined ? {} : { home }) });
  const result =
    typeof found === 'string'
      ? { error: new Error(found), status: null }
      : spawnSync(found.file, argsOf(found, add('tabrika', command)), spawnOptions({ stdio: 'inherit' }));
  if (result.error) {
    console.error(`tabrika: ${client} is not on PATH. Add this local MCP server by hand: ${command.join(' ')}`);
    return 5;
  }
  return result.status ?? 1;
}

function fail(code: number, message: string): never {
  console.error(said(message));
  process.exit(code);
}

/** A line of Tabrika's own with its commands as this computer's terminal takes them. */
const said = (line: string): string => forTerminal(WINDOWS, line);

/** Clicks what starts a download in the agent's tab, waits for the browser to save the file, and copies it to the path
 * (a folder, or a path ending in `/`, keeps the file's name). The browser's own copy stays in the person's downloads,
 * like any download. A paired agent (`transfer`) hears of its download without where it was saved, and takes its bytes
 * from the relay (transfer.ts, 0.15.0). */
async function download(
  relay: RelayClient,
  browser: AgentBrowser,
  agent: string,
  args: string[],
  transfer?: { relay: TransferRelay; io: TransferIo },
): Promise<number> {
  const [selector, path] = args;
  if (selector === undefined || path === undefined || args.length !== 2) {
    return fail(2, 'usage: tabrika download <selector> <path>');
  }
  const before = new Set((await relay.downloads(agent)).map(({ id }) => id));
  const click = browser.run(['click', selector]);
  if (click.status !== 0) {
    process.stderr.write(click.stdout + click.stderr);
    return click.status;
  }
  const started = Date.now();
  let found: Download | undefined;
  for (;;) {
    found = (await relay.downloads(agent)).find(({ id }) => !before.has(id));
    if (found !== undefined && found.state !== 'inProgress') break;
    const waited = Date.now() - started;
    if (found === undefined && waited > DOWNLOAD_START_MS) {
      return fail(6, `tabrika: clicking ${selector} started no download in ${DOWNLOAD_START_MS / 1000} s.`);
    }
    if (waited > DOWNLOAD_FINISH_MS) return fail(6, `tabrika: ${found?.url} still downloading after 10 minutes.`);
    await new Promise((resolve) => setTimeout(resolve, DOWNLOAD_POLL_MS));
  }
  if (found.state === 'completed' && transfer !== undefined) {
    return takeDownload(transfer.relay, agent, found, path, transfer.io);
  }
  if (found.state !== 'completed' || found.path === undefined) {
    return fail(6, `tabrika: the download of ${found.url} ${found.state === 'canceled' ? 'was canceled' : 'failed'}.`);
  }
  const target = downloadTarget(path, basename(found.path), WINDOWS);
  mkdirSync(dirname(target), { recursive: true });
  // Never over a file that is there: a page chooses what it downloads, and a path given by a misled agent could be any.
  try {
    copyFileSync(found.path, target, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return fail(6, `tabrika: ${target} already exists: give a new path. The file is at ${found.path}.`);
  }
  console.log(`✓ Downloaded ${found.url} to ${target} (${statSync(target).size} bytes)`);
  return 0;
}

/** `tabrika uninstall` lists what Tabrika put on this Mac or PC; with --yes it takes it away, once no agent works (or
 * with --now). It runs before anything else, so a computer without Tabrika gets no token from it. */
async function uninstall(argv: string[]): Promise<number> {
  const root = fileURLToPath(new URL('../..', import.meta.url)).replace(WINDOWS ? /[\\/]+$/ : /\/+$/, '');
  const state = homeOf();
  const where = { user: homedir(), state, root };
  const windows = WINDOWS ? { ...where, folders: windowsFolders(process.env), env: process.env } : undefined;
  const ofWindows = windows === undefined ? undefined : windowsParts(windows);
  const parts: Part[] = ofWindows ?? installedParts(where);
  const problem = stateProblem(where);
  const left = (WINDOWS ? leftToPersonOnWindows(root, state) : leftToPerson(root)).map(
    (line) => `  - ${line.replaceAll('\n', '\n    ')}`,
  );
  // the relay is asked only when it can be: its token is there and valid (a bad one never stops the removal)
  const config = existsSync(join(state, 'token')) ? configIfValid() : undefined;
  const working = config === undefined ? undefined : await agentsAtWork(config);
  if (!argv.includes('--yes')) {
    console.log(
      parts.length === 0
        ? `Nothing of Tabrika is set up on this ${COMPUTER}.`
        : `Tabrika put these on this ${COMPUTER}:`,
    );
    for (const { what, path } of parts) console.log(`  ${what}: ${path}`);
    if (problem !== undefined) console.log(`Its state folder is left alone: ${problem}.`);
    if (working) console.log(`${working} agent(s) work in the browser now: removing Tabrika cuts them off.`);
    if (parts.length > 0) {
      console.log(
        said('Run `tabrika uninstall --yes` to remove them (and its MCP server from Claude Code or Codex, if added).'),
      );
    }
    console.log(`\nNot removed by it, and left to you:\n${left.join('\n')}`);
    return 0;
  }
  if (working && !argv.includes('--now')) {
    return fail(
      3,
      `tabrika: ${working} agent(s) work in the browser now. Run it again once they are done, or with --yes --now to cut them off.`,
    );
  }
  // an update that runs now installs and sets up again what this takes away
  if (problem === undefined && updateRuns(state))
    return fail(
      3,
      'tabrika: an update runs now. Run `tabrika uninstall --yes` again once it is done, in a few minutes.',
    );
  // On Windows the relay is stopped first through its token-only route; one that does not answer has nothing to stop.
  const { done, failed } =
    windows === undefined || ofWindows === undefined
      ? removeParts(parts, { uid: process.getuid?.() ?? 0, state, root })
      : removeWindowsParts(ofWindows, {
          ...windows,
          relayStopped: config === undefined || working === undefined || (await stopRelay(config)),
        });
  for (const line of done) console.log(line);
  for (const line of failed) console.error(`tabrika: ${line}`);
  if (problem !== undefined) console.log(`Its state folder was left alone: ${problem}.`);
  console.log(`\nLeft to you:\n${left.join('\n')}`);
  return failed.length === 0 ? 0 : 1;
}

/** The line for a terminal whose PATH does not have the folder of the `tabrika` command; undefined when it does. */
const pathLine = (): string | undefined =>
  WINDOWS
    ? windowsPathAdvice(pathOf(process.env), windowsFolders(process.env).bin)
    : pathAdvice(process.env.PATH ?? '', homedir());

/** A command as this terminal runs it: `tabrika`, when it is installed and on this PATH, else through npx, which any
 * terminal has. */
function lineOf(args: readonly string[]): string {
  const command = WINDOWS
    ? join(windowsFolders(process.env).bin, 'tabrika.cmd')
    : join(homedir(), '.local/bin/tabrika');
  const here = existsSync(command) && pathLine() === undefined;
  return here ? commandLine(WINDOWS, args) : npxLine(WINDOWS, VERSION, args);
}

/** What an install found on this computer. */
interface Ready {
  key: string;
  profile?: string;
  browser: Found;
  blocked: boolean;
}

/** Asks for everything `tabrika install` needs before it changes anything, and stops with all that is missing at once:
 * the browser, agent-browser, a normal window and the relay's port. A program Windows keeps apart is said alone. */
async function beforeInstall(args: string[]): Promise<Ready> {
  const wanted = installArgs(args);
  const usage = installUsage(wanted);
  if (usage !== undefined) return fail(2, usage);
  const again = ['install', ...args];
  const app = WINDOWS ? privateApp(process.env, homedir()) : undefined;
  if (app !== undefined)
    return fail(3, `tabrika: ${privateAppText(app, 'Tabrika cannot be installed', npxLine(WINDOWS, VERSION, again))}`);
  const look = lookFor(WINDOWS, process.env, homedir());
  const problems = [
    browserProblem(wanted.key, { windows: WINDOWS, look, line: (key) => lineOf(['install', key]) }),
    WINDOWS ? elevationProblem(process.env) : undefined,
  ];
  let blocked = false;
  const agentBrowser = toolCommand('agent-browser', { system: SYSTEM, env: process.env });
  if (typeof agentBrowser === 'string') problems.push(agentBrowserProblem(undefined, SYSTEM));
  else {
    const ran = spawnSync(agentBrowser.file, argsOf(agentBrowser, ['--version']), spawnOptions({ encoding: 'utf8' }));
    const answer = atInstall(ran, agentBrowser, { system: SYSTEM, env: process.env });
    blocked = answer.blocked;
    problems.push(answer.problem);
  }
  const config = existsSync(join(homeOf(), 'token')) ? configIfValid() : undefined;
  const port = config?.port ?? relayPort();
  const kept = (): boolean => !WINDOWS && launchdHolds(port, `gui/${process.getuid?.()}/${RELAY_JOB}`);
  problems.push(await portHeld(port, config, { windows: WINDOWS, kept }));
  const missing = problems.filter((problem) => problem !== undefined);
  const browser = look(wanted.key);
  if (missing.length > 0 || browser === undefined) return fail(3, `tabrika: ${stopText(missing, lineOf(again))}`);
  return { ...wanted, browser, blocked };
}

/** Sets Tabrika up, then waits for the browser's extension to connect at this folder's version. */
async function install(relay: RelayClient, args: string[], { key, profile, browser, blocked }: Ready): Promise<number> {
  const target = INSTALLABLE[key];
  if (target === undefined) return 2;
  const again = lineOf(['install', ...args]);
  if (!setup())
    return fail(5, `tabrika: setup failed: the lines above say why. Once that is done, run this again:\n  ${again}`);
  const ofBrowser = (name: string) => name.toLowerCase().includes(key);
  const named = async () => (await relay.start()).browsers.filter(({ name }) => ofBrowser(name));
  // Another profile: the extension that connects next, in a profile not connected before, is the one installed.
  const before = new Set(profile === undefined ? [] : (await named()).map(({ name }) => name));
  const connected = async () => (await named()).find(({ name }) => !before.has(name))?.version;
  const now = await connected();
  if (now === undefined) {
    const shown = { exe: browser.place, folder: EXTENSION_FOLDER, steps: steps(target, WINDOWS) };
    if (WINDOWS) openExtensionsPageOnWindows(shown, profile);
    else openExtensionsPage(target, profile);
  } else if (now !== VERSION)
    console.log(`${target.app} has Tabrika ${now || 'from before 0.2.0'}: it updates itself now.`);
  const say = (line: string): void => console.log(line);
  const { ready, found } = await waitForExtension({ app: target.app, version: VERSION, connected, say });
  if (!ready) return fail(6, notLoaded(target, { windows: WINDOWS, version: VERSION, found, again }));
  const several = (await relay.start()).browsers.length > 1;
  const advice = pathLine();
  console.log(installed(target, { key, version: VERSION, blocked, several, line: lineOf, advice }));
  return 0;
}

/** Starts an update in the background when one is due (src/update/check.ts): the agent's command does not wait for it.
 * Inside an app Windows keeps apart it starts none, and the relay does it. */
function checkForUpdate(config: Config): void {
  try {
    checkInBackground(config.home, SYSTEM);
  } catch (error) {
    // The check never stops the agent's command: the next one tries again.
    console.error(`tabrika: could not check for an update: ${(error as Error).message}`);
  }
}

const NO_BROWSER =
  'tabrika: no browser is connected. Open Chrome, Brave or Edge, and on its extensions page (chrome://extensions) ' +
  'check that Tabrika and Developer mode are both on. Not installed in that browser yet: `tabrika install chrome` (or brave, edge).';

/** The port of this Mac's relay, read without its token: TABRIKA_PORT, else the one setup saved, else 9339. */
function relayPort(): number {
  const saved = (() => {
    try {
      return readFileSync(join(homeOf(), 'port'), 'utf8').trim();
    } catch {
      return '';
    }
  })();
  const port = Number(process.env.TABRIKA_PORT || saved || DEFAULT_PORT);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : DEFAULT_PORT;
}

/** A paired agent's settings, from its token file: no file of this Mac's Tabrika is read or made. */
function pairedConfig(paired: Paired, tokenFile: string): Config {
  const home = join(dirname(resolve(tokenFile)), `.tabrika-${paired.agent}`);
  return { home, socketPath: '', port: paired.port, token: Buffer.from(paired.token) };
}

/** The commands a paired agent may not run: they need this Mac's own Tabrika. */
const NOT_PAIRED = new Set(['install', 'update', 'uninstall', 'pairings', 'unpair', 'meeting-point']);

/** The commands that need no relay: a remote pairing starts no tunnel for them. */
const NO_RELAY = new Set(['', '-h', '--help', 'help', 'name']);

/** Starts `tabrika tunnel <token file>` on its own, detached, with nothing of this command's terminal. */
function startTunnelProcess(tokenFile: string): StartedTunnel {
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), 'tunnel', resolve(tokenFile)],
    // pins no folder of the caller's: on Windows the code folder, since `/` is the current folder's drive
    spawnOptions({ detached: true, stdio: 'ignore', cwd: WINDOWS ? ROOT : '/' }),
  );
  const exited = new Promise<number | null>((done) => {
    child.once('exit', (code) => done(code));
    child.once('error', () => done(5));
  });
  child.unref();
  return { exited };
}

/** A remote pairing's settings: its tunnel on this computer, found or started, as if it were a relay here. */
async function remotePaired(file: AnyTokenFile, tokenFile: string, command: string): Promise<Paired> {
  if (!isRemote(file)) return file;
  if (NO_RELAY.has(command)) return { v: 1, relay: '', pairing: file.pairing, token: '', agent: file.agent, port: 0 };
  if (file.key === undefined) return fail(2, NOT_PAIRED_YET);
  try {
    const tunnel = await tunnelFor(tokenFile, file.pairing, () => startTunnelProcess(tokenFile));
    const relay = `http://127.0.0.1:${tunnel.port}`;
    return { v: 1, relay, pairing: file.pairing, token: tunnel.token, agent: file.agent, port: tunnel.port };
  } catch (error) {
    return fail(error instanceof TunnelError ? error.code : 4, (error as Error).message);
  }
}

async function main(args: string[]): Promise<number> {
  let argv = args;
  let tokenFile = process.env.TABRIKA_TOKEN_FILE || undefined;
  if (argv[0] === '--token-file') {
    if (argv[1] === undefined || argv[1] === '') return fail(2, 'usage: tabrika --token-file <path> <command>');
    tokenFile = argv[1];
    argv = argv.slice(2);
  }
  if (argv[0] === 'pair') {
    const options = parsePairArgs(argv.slice(1));
    if (typeof options === 'string') return fail(2, options);
    // refused before the person is asked, not once they clicked Allow
    const misplaced = WINDOWS ? secretPlaceProblem(resolve(options.tokenFile)) : undefined;
    if (misplaced !== undefined) return fail(2, misplaced);
    const io = {
      sleep,
      now: Date.now,
      out: (line: string) => console.log(said(line)),
      err: (line: string) => console.error(said(line)),
    };
    if (options.remote !== undefined) {
      return pairRemote(options, { ...io, meetingPoint: new HttpMeetingPoint(options.remote), home: homeOf() });
    }
    return pair(options, relayPort(), { ...io, fetch });
  }
  if (argv[0] === 'key' || argv[0] === 'keys') {
    const io = {
      home: homeOf(),
      out: (line: string) => console.log(said(line)),
      err: (line: string) => console.error(said(line)),
    };
    return argv[0] === 'key' ? keyCommand(argv.slice(1), io) : keysCommand(argv.slice(1), io);
  }
  if (argv[0] === 'tunnel') {
    const status = await tunnelCommand(argv.slice(1));
    // a meeting point socket still closing never keeps a stopped tunnel alive
    setTimeout(() => process.exit(status), 2000).unref();
    return status;
  }
  let paired: Paired | undefined;
  let remote = false;
  if (tokenFile !== undefined) {
    let file: AnyTokenFile;
    try {
      file = readTokenFile(tokenFile);
    } catch (error) {
      return fail(2, (error as Error).message);
    }
    if (NOT_PAIRED.has(argv[0] ?? ''))
      return fail(2, `tabrika: a paired agent (TABRIKA_TOKEN_FILE) cannot run ${argv[0]}`);
    if (process.env.TABRIKA_TABS === 'all')
      return fail(2, "tabrika: a paired agent sees its own tabs only, never the person's");
    remote = isRemote(file);
    paired = await remotePaired(file, tokenFile, argv[0] ?? '');
  }
  if (argv[0] === 'uninstall') return uninstall(argv.slice(1));
  const ready = argv[0] === 'install' ? await beforeInstall(argv.slice(1)) : undefined;
  // On Windows Tabrika's folder is the person's alone before the config below makes the token in it.
  const unshared = WINDOWS && argv[0] === 'install' ? prepareFolders(process.env) : undefined;
  if (unshared !== undefined) return fail(3, unshared);
  const config = paired === undefined || tokenFile === undefined ? configOrExit() : pairedConfig(paired, tokenFile);
  const agent = paired?.agent ?? agentName(process.env, process.cwd());
  const relay = new RelayClient(config, agent, process.env.TABRIKA_BROWSER || undefined, paired?.pairing, remote);
  const cdpUrl = relay.cdpUrl(
    agent,
    process.env.TABRIKA_BROWSER || undefined,
    paired === undefined && process.env.TABRIKA_TABS === 'all',
    process.env.TABRIKA_PACE === 'polite',
    process.env.TABRIKA_WEB_ONLY === '1',
  );
  const browser = new AgentBrowser(agent, cdpUrl, relay.headers, paired === undefined ? config.home : undefined);
  /** An update of this computer's Tabrika that did not finish: why the relay may not answer. */
  const sayUnfinished = (): void => {
    const line = paired === undefined ? unfinishedLine(config.home) : undefined;
    if (line !== undefined) console.error(said(line));
  };
  /** A relay that looks for no update, on Windows: why, and what the person can do. */
  const sayApart = ({ apart }: RelayStatus): void => {
    if (apart !== undefined) console.error(`tabrika: ${apartLine(apart)}`);
  };

  switch (argv[0]) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      console.log(USAGE);
      return 0;
    case 'name':
      console.log(agent);
      return 0;
    case 'status': {
      const status = await relay.start();
      sayUnfinished();
      sayApart(status);
      if (status.browsers.length === 0) return fail(3, NO_BROWSER);
      const names = status.browsers.map(({ name }) => name).join(', ');
      console.log(`ok: relay on 127.0.0.1:${config.port}; browsers: ${names}; you are ${agent}`);
      // A paired agent whose pairing names its sites: what the person kept, and until when, in this computer's zone.
      if (status.grant !== undefined) console.log(grantText(status.grant.sites, status.grant.until));
      for (const line of outOfStep(status, VERSION)) console.error(said(line));
      return 0;
    }
    case 'version':
    case '--version':
    case '-v': {
      const status = await relay.status();
      console.log(`tabrika ${VERSION}`);
      sayUnfinished();
      if (status === undefined) {
        console.log('relay: not running');
        return 0;
      }
      console.log(`relay ${status.relay || 'older than 0.2.0'}`);
      sayApart(status);
      for (const { name, version } of status.browsers)
        console.log(`${name} extension ${version || 'older than 0.2.0'}`);
      for (const line of outOfStep(status, VERSION)) console.error(said(line));
      return 0;
    }
    case 'install': {
      if (ready === undefined) return 2;
      return install(relay, argv.slice(1), ready);
    }
    case 'update': {
      const runner = fileURLToPath(new URL('../update/main.ts', import.meta.url));
      const cwd = WINDOWS ? ROOT : undefined;
      return spawnSync(process.execPath, [runner], spawnOptions({ stdio: 'inherit', cwd })).status ?? 1;
    }
    case 'mcp':
      return mcp(argv.slice(1), paired === undefined ? config.home : undefined);
    case 'pairings': {
      for (const { agent: name, state, browser: where, until } of await relay.pairings()) {
        console.log(`${name}\t${state}\t${where ?? '-'}\t${until ?? '-'}`);
      }
      return 0;
    }
    case 'meeting-point':
      return meetingPointCommand(argv.slice(1), {
        home: config.home,
        meetingPointAt: (host) => new HttpMeetingPoint(host),
        tell: () => relay.meetingPointChanged(),
        out: (line) => console.log(said(line)),
        err: (line) => console.error(said(line)),
      });
    case 'unpair': {
      const name = argv[1];
      if (name === undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) return fail(2, 'usage: tabrika unpair <agent>');
      const ended = await relay.unpair(name);
      console.log(
        ended > 0 ? `tabrika: ended ${name}'s pairing and closed its tabs` : `tabrika: ${name} has no pairing`,
      );
      return 0;
    }
    case 'done': {
      const closed = (await relay.withBrowser()) ? await relay.done(agent) : 0;
      browser.end();
      rmSync(join(config.home, 'agents', `${agent}.connected`), { force: true });
      console.log(`tabrika: closed your ${closed} tab(s) and ended your session (${agent})`);
      return 0;
    }
  }

  if (paired === undefined) checkForUpdate(config);
  await relay.start();
  const status = await relay.withBrowser();
  if (status === undefined) return fail(3, NO_BROWSER);
  const mine = status.browsers.find(({ name }) => name === status.agent?.browser);
  if (mine?.needsReload) return fail(3, `tabrika: ${reloadAsk(mine.name)}`);
  const several = status.agent?.several;
  if (several !== undefined) {
    return fail(
      3,
      `tabrika: TABRIKA_BROWSER matches ${several.join(', ')}: name one more closely, e.g. by its account.`,
    );
  }
  if (argv[0] === 'downloads') {
    for (const { state, path, suggestedFilename, url } of await relay.downloads(agent)) {
      console.log(`${state}\t${path ?? suggestedFilename}\t${url}`);
    }
    return 0;
  }
  // agent-browser keeps the agent's connection open between commands, and does not notice when the relay or a browser
  // restarted under it (a command then waits 30 s for nothing): a connection older than both is opened again first.
  const connectedTo = join(config.home, 'agents', `${agent}.connected`);
  mkdirSync(dirname(connectedTo), { recursive: true, mode: 0o700 });
  const current = connectionOf(status);
  const before = existsSync(connectedTo) ? readFileSync(connectedTo, 'utf8') : '';
  if (!browser.isRunning()) browser.begin();
  else if (before !== current) {
    browser.end();
    browser.begin();
  }
  writeFileSync(connectedTo, current);
  // A paired agent's files cross to the person's computer through the relay (0.15.0), local or through the tunnel:
  // what it uploads it sends there first, and what it downloads comes back as bytes.
  const transfer =
    paired === undefined
      ? undefined
      : {
          relay: { port: config.port, token: config.token.toString(), version: status.relay },
          io: {
            run: (args: string[]) => browser.run(args),
            out: (line: string) => console.log(line),
            err: (line: string) => console.error(line),
          },
        };
  if (argv[0] === 'upload' && transfer !== undefined && process.env.TABRIKA_WEB_ONLY !== '1') {
    return upload(transfer.relay, agent, argv.slice(1), transfer.io);
  }
  // agent-browser's own download refuses a browser it did not launch: Tabrika's follows the browser's download instead.
  if (argv[0] === 'download') return download(relay, browser, agent, argv.slice(1), transfer);
  const result = await runResuming(argv, {
    run: (args) => browser.run(args),
    relayUp: async () => hasBrowser(await relay.ensure()),
    reconnect: async () => {
      browser.end();
      browser.begin();
      const now = await relay.status();
      if (now !== undefined) writeFileSync(connectedTo, connectionOf(now));
    },
    ...(paired === undefined
      ? {
          notAllowed: async (said: string, tries: number) => {
            const allTabs = process.env.TABRIKA_TABS === 'all';
            const word = async () => (await relay.status())?.agent?.word?.[allTabs ? 'all' : 'own'];
            const why = await notAllowed(said, tries, { agent, allTabs, word });
            if (why !== undefined) browser.end(); // the next command connects anew
            return why;
          },
        }
      : {}),
    own: said,
    sleep,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) {
    // A page left to another extension's frame: say so, instead of only a dropped connection.
    for (const notice of (await relay.status())?.agent?.notices ?? []) process.stderr.write(`tabrika: ${notice}\n`);
  }
  return result.status;
}

process.exitCode = await main(process.argv.slice(2));
