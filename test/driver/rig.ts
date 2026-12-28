// A real Chrome behind the real relay, for the driver's tests and for recording agent-browser's own text: Chrome runs
// headless on a new temporary profile, the relay runs on a temporary folder and a free port, and a FakeExtension
// (test/helpers.ts) stands for Tabrika's extension, passing the relay's tab requests and commands on to that Chrome and
// its events back. Fixture pages are served on 127.0.0.1. Nothing here touches the person's browser, profile or
// Tabrika folder, and `stop` ends every process the rig started, by the pid it holds.
//
// The tests that use it skip when this computer has no Chrome, unless TABRIKA_TEST_CHROME_REQUIRED=1 (CI) says one
// must be there. TABRIKA_TEST_CHROME names another Chrome or Chromium.
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Request, Target } from '../../extension/src/protocol.ts';
import { Cdp, type CdpEvent } from '../../src/driver/cdp.ts';
import type { Config } from '../../src/relay/config.ts';
import { hostLink } from '../../src/relay/extension-link.ts';
import { Relay, type RelayOptions } from '../../src/relay/relay.ts';
import { FakeExtension, freePort, INSTALL, NO_OS_CHECK, TOKEN, until } from '../helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const CLI = join(ROOT, 'src', 'cli', 'main.ts');
const FIXTURES = join(import.meta.dirname, 'fixtures');

/** Chrome on this computer: TABRIKA_TEST_CHROME, else where it usually is. */
export function chromePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.TABRIKA_TEST_CHROME) return env.TABRIKA_TEST_CHROME;
  const places =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : process.platform === 'win32'
        ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
            .filter((folder) => folder !== undefined)
            .map((folder) => join(folder, 'Google', 'Chrome', 'Application', 'chrome.exe'))
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return places.find((place) => existsSync(place));
}

/** For `it(…, withChrome, …)`: skipped without Chrome, unless the run says Chrome is required. */
export const withChrome = {
  skip:
    chromePath() === undefined && process.env.TABRIKA_TEST_CHROME_REQUIRED !== '1'
      ? 'no Chrome on this computer (TABRIKA_TEST_CHROME names one)'
      : false,
};

/** A headless Chrome on a temporary profile, and a CDP connection to it as a whole. */
export class Chrome {
  readonly url: string;
  readonly cdp: Cdp;
  private readonly child: ChildProcess;
  private readonly profile: string;

  private constructor(url: string, cdp: Cdp, child: ChildProcess, profile: string) {
    this.url = url;
    this.cdp = cdp;
    this.child = child;
    this.profile = profile;
  }

  static async start(): Promise<Chrome> {
    const file = chromePath();
    if (file === undefined) throw new Error('no Chrome found: set TABRIKA_TEST_CHROME to one');
    const profile = mkdtempSync(join(tmpdir(), 'tabrika-chrome-'));
    const args = [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-extensions',
      '--disable-sync',
      '--mute-audio',
      '--window-size=1280,800',
      // GitHub's Ubuntu runners give no user namespace to Chrome's sandbox; the pages are the fixtures alone
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      // the runners have no GPU: as agent-browser starts its own headless Chrome, its software GPU is taken at once,
      // and no tab's renderer is slowed as a background one. Chrome there still draws no picture of a background tab
      // at times, until a second capture asks for one (src/driver/capture.ts)
      ...(process.platform === 'darwin'
        ? []
        : [
            '--enable-unsafe-swiftshader',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows',
          ]),
      'about:blank',
    ];
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true });
    const portFile = join(profile, 'DevToolsActivePort');
    try {
      // Chrome makes the file, then writes it: a port, and a path on the next line
      const url = await until(
        () => {
          const text = existsSync(portFile) ? readFileSync(portFile, 'utf8') : '';
          const [, port, path] = /^(\d+)\r?\n(\/devtools\/browser\/[\w-]{36})/.exec(text) ?? [];
          return port === undefined ? undefined : `ws://127.0.0.1:${port}${path}`;
        },
        'Chrome to listen',
        20_000,
      );
      return new Chrome(url, await Cdp.connect(url), child, profile);
    } catch (error) {
      child.kill('SIGKILL');
      throw error;
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  async stop(): Promise<void> {
    this.cdp.close();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise((done) => this.child.once('exit', done));
      this.child.kill('SIGTERM');
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
    // Chrome may still be closing files in its profile for a moment
    for (let tries = 0; tries < 20; tries++) {
      try {
        rmSync(this.profile, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((done) => setTimeout(done, 100));
      }
    }
  }
}

/** The extension's part, played by a real Chrome: the relay's requests for tabs and commands go to Chrome, and its
 * events come back as the extension sends them. Each page target is a tab with a number of its own; a tab the relay
 * opened for an agent is that agent's. */
export class Bridge {
  /** Every command the relay sent to a tab, in order: what the browser received, and for which tab. */
  readonly received: { tabId: number; method: string; params: Record<string, unknown> }[] = [];
  private readonly chrome: Chrome;
  private readonly tabIds = new Map<string, number>();
  private readonly targets = new Map<number, Target>();
  private readonly sessions = new Map<number, string>();
  /** Child sessions (a tab's frames and workers) by their id, with their tab. */
  private readonly children = new Map<string, number>();
  private lastTab = 0;
  private extension: FakeExtension | undefined;

  private constructor(chrome: Chrome) {
    this.chrome = chrome;
    chrome.cdp.onEvent((event) => this.heard(event));
  }

  static async on(chrome: Chrome): Promise<Bridge> {
    const bridge = new Bridge(chrome);
    await chrome.cdp.send('Target.setDiscoverTargets', { discover: true });
    for (const info of (await chrome.cdp.send('Target.getTargets')).targetInfos as TargetInfo[]) {
      if (info.type === 'page') bridge.known(info);
    }
    return bridge;
  }

  /** The fake extension whose requests this answers, now. */
  serve(extension: FakeExtension): void {
    this.extension = extension;
    extension.forward = (request) => this.answer(request);
  }

  /** A tab of the person's, opened as they would: in no agent's group. */
  async personTab(url: string): Promise<Target> {
    const { targetId } = await this.chrome.cdp.send('Target.createTarget', { url, background: true });
    const target = this.known({ targetId: String(targetId), type: 'page', url, title: url });
    this.extension?.send({ event: 'tabCreated', target });
    return target;
  }

  /** The tabs as the extension lists them. */
  tabs(): Target[] {
    return [...this.targets.values()];
  }

  /** The tab of a target, by its id. */
  tab(targetId: string): Target | undefined {
    const tabId = this.tabIds.get(targetId);
    return tabId === undefined ? undefined : this.targets.get(tabId);
  }

  private known(info: TargetInfo, agent?: string): Target {
    let tabId = this.tabIds.get(info.targetId);
    if (tabId === undefined) {
      tabId = ++this.lastTab;
      this.tabIds.set(info.targetId, tabId);
    }
    const before = this.targets.get(tabId);
    const owner = agent ?? before?.agent;
    const target: Target = {
      targetId: info.targetId,
      tabId,
      url: info.url,
      title: info.title || info.url,
      ...(owner === undefined ? {} : { agent: owner }),
    };
    this.targets.set(tabId, target);
    return target;
  }

  private async answer(request: Request): Promise<{ result: unknown } | { error: string } | undefined> {
    const cdp = this.chrome.cdp;
    const failed = (error: unknown) => ({
      error: JSON.stringify({ code: (error as { code?: number }).code ?? -32000, message: (error as Error).message }),
    });
    try {
      switch (request.op) {
        case 'listTargets': {
          // as the extension asks the browser each time: the addresses and titles of now
          for (const info of (await cdp.send('Target.getTargets')).targetInfos as TargetInfo[]) {
            if (info.type === 'page' && this.tabIds.has(info.targetId)) this.known(info);
          }
          return { result: this.tabs() };
        }
        case 'openTab': {
          const { targetId } = await cdp.send('Target.createTarget', { url: request.url, background: true });
          const target = this.known(
            { targetId: String(targetId), type: 'page', url: request.url, title: request.url },
            request.agent,
          );
          this.extension?.send({ event: 'tabCreated', target });
          return { result: target };
        }
        case 'closeTab': {
          const target = this.targets.get(request.tabId);
          if (target !== undefined) await cdp.send('Target.closeTarget', { targetId: target.targetId });
          return { result: null };
        }
        case 'attach': {
          const target = this.targets.get(request.tabId);
          if (target === undefined) return { error: 'No tab with given id' };
          if (!this.sessions.has(request.tabId)) {
            const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
            this.sessions.set(request.tabId, String(sessionId));
          }
          return { result: target };
        }
        case 'detach': {
          const session = this.sessions.get(request.tabId);
          this.sessions.delete(request.tabId);
          for (const [child, tabId] of this.children) if (tabId === request.tabId) this.children.delete(child);
          if (session !== undefined) await cdp.send('Target.detachFromTarget', { sessionId: session }).catch(() => {});
          return { result: null };
        }
        case 'command': {
          const session = request.sessionId ?? this.sessions.get(request.tabId);
          if (session === undefined) return { error: 'Debugger is not attached to the tab' };
          this.received.push({ tabId: request.tabId, method: request.method, params: request.params ?? {} });
          return { result: await cdp.send(request.method, request.params ?? {}, session) };
        }
        default:
          return undefined;
      }
    } catch (error) {
      return failed(error);
    }
  }

  private heard({ method, params, sessionId }: CdpEvent): void {
    const extension = this.extension;
    if (sessionId === undefined) {
      const info = params.targetInfo as TargetInfo | undefined;
      if (method === 'Target.targetInfoChanged' && info?.type === 'page' && this.tabIds.has(info.targetId)) {
        extension?.send({ event: 'tabUpdated', target: this.known(info) });
      } else if (method === 'Target.targetDestroyed') {
        const tabId = this.tabIds.get(String(params.targetId));
        if (tabId === undefined) return;
        this.tabIds.delete(String(params.targetId));
        this.targets.delete(tabId);
        this.sessions.delete(tabId);
        extension?.send({ event: 'tabRemoved', tabId });
      } else if (method === 'Target.detachedFromTarget') {
        const tabId = [...this.sessions].find(([, session]) => session === params.sessionId)?.[0];
        if (tabId === undefined) return;
        this.sessions.delete(tabId);
        extension?.send({ event: 'detached', tabId, reason: 'target_closed' });
      }
      return;
    }
    const own = [...this.sessions].find(([, session]) => session === sessionId)?.[0];
    const tabId = own ?? this.children.get(sessionId);
    if (tabId === undefined) return;
    if (method === 'Target.attachedToTarget') {
      // a frame's process may hold a frame of yet another one: its session is the tab's too
      const child = (params as { sessionId?: unknown }).sessionId;
      if (typeof child === 'string') this.children.set(child, tabId);
    }
    extension?.event({ tabId, ...(own === undefined ? { sessionId } : {}), method, params });
  }
}

interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

/** What `/api/<name>` answers, for the commands on the network: JSON that says how it was asked (its method and its
 * `x-` headers, and its `Authorization` when one came), with the status `?status=` asks for, and the names of the cookies
 * it came with when `?cookies` asks. `/api/cookie` sets a sign-in cookie and a plain one, `/api/private` asks for a name
 * and a password (ana, open), and `/api/moved` sends to `/api/x`, or to what `?to=` says. */
function api(request: IncomingMessage, response: ServerResponse): void {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/api/moved') {
    response.writeHead(302, { location: url.searchParams.get('to') ?? '/api/x', 'cache-control': 'no-store' });
    response.end();
    return;
  }
  const signedIn = request.headers.authorization === `Basic ${Buffer.from('ana:open').toString('base64')}`;
  const asks = url.pathname === '/api/private' && !signedIn;
  response.writeHead(asks ? 401 : Number(url.searchParams.get('status') ?? 200), {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...(asks ? { 'www-authenticate': 'Basic realm="fixtures"' } : {}),
    ...(url.pathname === '/api/cookie'
      ? { 'set-cookie': ['session=s3cret; Path=/; HttpOnly', 'plain=1; Path=/'] }
      : {}),
  });
  const own = Object.entries(request.headers).filter(([name]) => name.startsWith('x-') || name === 'authorization');
  const cookies = (request.headers.cookie ?? '').split('; ').map((cookie) => cookie.split('=')[0]);
  response.end(
    JSON.stringify({
      path: url.pathname,
      method: request.method,
      headers: Object.fromEntries(own),
      ...(url.searchParams.has('cookies') ? { cookies } : {}),
    }),
  );
}

/** The fixture pages, at `/<name>` on 127.0.0.1, and what they fetch, at `/api/<name>`. */
export class Fixtures {
  readonly port: number;
  /** The host and the path of each request that came, and whether it came with an `Authorization`. */
  readonly asked: { url: string; signed: boolean }[];
  private readonly server: Server;

  private constructor(server: Server, asked: { url: string; signed: boolean }[]) {
    this.server = server;
    this.asked = asked;
    this.port = (server.address() as AddressInfo).port;
  }

  static async start(): Promise<Fixtures> {
    const pages = new Set(readdirSync(FIXTURES).filter((name) => name.endsWith('.html')));
    const asked: { url: string; signed: boolean }[] = [];
    const server = createServer((request, response) => {
      const { host, authorization } = request.headers;
      asked.push({ url: `${host}${request.url}`, signed: authorization !== undefined });
      if (request.url?.startsWith('/api/')) {
        api(request, response);
        return;
      }
      const name = `${(request.url ?? '/').split(/[?#]/)[0]?.replace(/^\//, '') || 'form'}.html`;
      if (!pages.has(name)) {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(readFileSync(join(FIXTURES, name)));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return new Fixtures(server, asked);
  }

  url(path: string): string {
    return `http://127.0.0.1:${this.port}${path}`;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

export interface RigOptions {
  /** The relay's options, beside the test's defaults. */
  relay?: RelayOptions;
  /** The extension's link to the relay: the loopback link with its proofs, which Windows uses, on any system. */
  loopback?: boolean;
}

/** What the CLI printed and how it ended. */
export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** Chrome, the relay before it with a fake extension that is Chrome's, and the fixtures; `cli` runs `tabrika` as an
 * agent does, with this relay's folder and port. */
export class Rig {
  readonly chrome: Chrome;
  readonly bridge: Bridge;
  readonly fixtures: Fixtures;
  readonly config: Config;
  /** A folder of stand-ins for programs the CLI must never reach here (launchctl, which would start the person's own
   * relay), first on its PATH. */
  readonly bin: string;
  relay: Relay;
  extension: FakeExtension;
  private readonly options: RelayOptions;

  private constructor(parts: {
    chrome: Chrome;
    bridge: Bridge;
    fixtures: Fixtures;
    config: Config;
    bin: string;
    relay: Relay;
    extension: FakeExtension;
    options: RelayOptions;
  }) {
    this.chrome = parts.chrome;
    this.bridge = parts.bridge;
    this.fixtures = parts.fixtures;
    this.config = parts.config;
    this.bin = parts.bin;
    this.relay = parts.relay;
    this.extension = parts.extension;
    this.options = parts.options;
  }

  static async start(options: RigOptions = {}): Promise<Rig> {
    const chrome = await Chrome.start();
    let fixtures: Fixtures | undefined;
    try {
      fixtures = await Fixtures.start();
      const bridge = await Bridge.on(chrome);
      // on Windows under the person's own folder by its long name: the runner's tmpdir() is its short 8.3 name
      // (C:\Users\RUNNER~1\...), which the driver's check of a home inside the profile folder rightly refuses
      const temp = process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'Temp') : tmpdir();
      const home = mkdtempSync(join(temp, 'tabrika-rig-'));
      const config: Config = {
        home,
        socketPath: join(home, 'relay.sock'),
        port: await freePort(),
        token: Buffer.from(TOKEN),
        ...(process.platform === 'win32' || options.loopback === true ? { link: 'tcp' as const } : {}),
      };
      writeFileSync(join(home, 'token'), TOKEN, { mode: 0o600 });
      // just checked: no command of the tests starts an update
      writeFileSync(join(home, 'update-checked'), `${new Date().toISOString()}\n`);
      const bin = join(home, 'test-bin');
      mkdirSync(bin);
      if (process.platform !== 'win32') {
        writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 0\n');
        chmodSync(join(bin, 'launchctl'), 0o755);
      }
      const relayOptions: RelayOptions = { quietMs: 0, osCheck: NO_OS_CHECK, ...options.relay };
      const relay = new Relay(config, relayOptions);
      await relay.listen();
      const extension = await linked(config, bridge);
      await until(() => relay.browserNames().length === 1 || undefined, 'the browser to connect', 5000);
      return new Rig({ chrome, bridge, fixtures, config, bin, relay, extension, options: relayOptions });
    } catch (error) {
      await fixtures?.stop();
      await chrome.stop();
      throw error;
    }
  }

  get home(): string {
    return this.config.home;
  }

  /** The relay stops and starts again on the same folder and port, and the browser connects to it again: its tabs
   * stay open. */
  async restartRelay(): Promise<void> {
    await this.relay.close();
    this.extension.close();
    this.relay = new Relay(this.config, this.options);
    await this.relay.listen();
    this.extension = await linked(this.config, this.bridge);
    await until(() => this.relay.browserNames().length === 1 || undefined, 'the browser to connect again', 5000);
  }

  /** The environment of an agent's `tabrika` on this rig. */
  env(agent: string, more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const own = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(TABRIKA_|AGENT_BROWSER_)/.test(name)),
    );
    return {
      ...own,
      PATH: `${this.bin}${delimiter}${process.env.PATH ?? ''}`,
      // a file the driver names itself goes in the home folder: here never the person's (on Windows a private file must
      // be in the person's own folders, so it stays theirs)
      ...(process.platform === 'win32' ? {} : { HOME: this.home }),
      TABRIKA_HOME: this.home,
      TABRIKA_PORT: String(this.config.port),
      TABRIKA_AGENT: agent,
      TABRIKA_DRIVER: 'own',
      ...more,
    };
  }

  /** Runs `tabrika <args>` as an agent named `agent`, in `cwd`. */
  cli(args: string[], agent = 'drv-1', more: NodeJS.ProcessEnv = {}, cwd = this.home): Promise<Ran> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', CLI, ...args],
        { cwd, env: this.env(agent, more), encoding: 'utf8', timeout: 90_000, windowsHide: true },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
          resolve({ code, stdout, stderr });
        },
      );
    });
  }

  /** The pids of the driver hosts this rig's agents left, from their files. */
  hostPids(): number[] {
    const agents = join(this.home, 'agents');
    if (!existsSync(agents)) return [];
    return readdirSync(agents)
      .filter((name) => name.endsWith('.driver.json'))
      .map((name) => {
        try {
          return Number((JSON.parse(readFileSync(join(agents, name), 'utf8')) as { pid?: unknown }).pid);
        } catch {
          return Number.NaN;
        }
      })
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }

  async stop(): Promise<void> {
    for (const pid of this.hostPids()) {
      try {
        process.kill(pid);
      } catch {
        // already gone
      }
    }
    await this.relay.close().catch(() => {});
    this.extension.close();
    await this.fixtures.stop();
    await this.chrome.stop();
    rmSync(this.home, { recursive: true, force: true });
  }
}

/** A fake extension on the relay's link, answered by Chrome: the socket on macOS and Linux, the loopback link (after
 * its proof) on Windows. */
async function linked(config: Config, bridge: Bridge): Promise<FakeExtension> {
  const socket =
    config.link === 'tcp' ? await hostLink(config, { retryMs: 50, signal: AbortSignal.timeout(10_000) }) : undefined;
  if (config.link === 'tcp' && socket === undefined) throw new Error('the relay did not take the extension link');
  // with an install id, as an extension of 0.7.0 or later says it: the relay then takes its pairing answers
  const extension = await FakeExtension.connect(
    socket ?? config.socketPath,
    'Google Chrome',
    undefined,
    undefined,
    undefined,
    INSTALL,
  );
  bridge.serve(extension);
  return extension;
}
