// One agent's driver host: `node src/driver/host.ts <agent>`, started by the CLI (client.ts), detached and hidden. It
// keeps the agent's one connection to the relay open between commands, as agent-browser's daemon does: the relay takes
// the debugger off a tab once no session uses it, so a connection per command would lose the tab's state. It serves
// the CLI on 127.0.0.1, at a port of its own, and says how to reach it in `<agent>.driver.json` (info.ts), with a token
// every call carries; the relay's own token reaches it only in its environment (TABRIKA_DRIVER_HEADERS), never in its
// arguments or a file. It runs one command at a time, whatever number of calls come. It ends at `done` or `close`, when
// the relay closes its connection, after 30 minutes with no command, a minute after its last command while it has no
// connection to the relay (none opened, or the relay refused it), once its file is gone or names another host (no one
// can reach it then: its token was only there), and when the CLI asks (`POST /stop`): a CLI of another version, or for
// another connection, replaces it. While it records a video it may be left idle for longer, and whatever ends it, the
// video it still records is ended first. It never makes Tabrika's home: a host started for a home that is gone ends at
// once.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { type System, systemOf } from '../platform/system.ts';
import { VERSION } from '../version/version.ts';
import { Cdp, ConnectError } from './cdp.ts';
import { dispatch, said } from './commands.ts';
import {
  agentsFolder,
  alive,
  connectionOf,
  type DriverInfo,
  driverProof,
  infoPath,
  proves,
  readInfo,
  tabsPath,
} from './info.ts';
import { inJson } from './json.ts';
import { failed } from './output.ts';
import { SETUP } from './page-setup.ts';
import { endRecording, isRecording } from './record.ts';
import { AgentTabs, NOTHING_SAVED, type SavedTabs } from './tabs.ts';
import { callerVariables, DRIVER_METHODS, type Method, type Output, type Wire } from './types.ts';

/** How long a host waits for a command before it ends. */
export const IDLE_MS = 30 * 60_000;
/** How long a host with no connection to the relay waits for a command before it ends: its first command never came,
 * or the relay refused the connection or is gone. A command that opens it keeps the host. */
export const UNLINKED_MS = 60_000;
/** How long a host that records a video waits for a command: the agent may be waiting for what it records to happen.
 * Not for good: a recording that was forgotten ends then, with its host. */
export const RECORDING_MS = 2 * 60 * 60_000;
/** How long the page may take to draw a video's last picture once the host ends, and how long the host waits for the
 * video at most: less than the CLI waits for an answer to its call to stop (client.ts). */
const LAST_PICTURE_MS = 2000;
const VIDEO_MS = 4000;
/** How often a host looks at its file, its connection and the time since its last command, at most. */
const CHECK_MS = 5000;
/** The most a call to the host may send. */
const MAX_BODY = 16 * 1024 * 1024;
const ALLOWED = new Set<string>(DRIVER_METHODS);

export interface HostOptions {
  agent: string;
  /** The relay's address for this agent, with its query, and the headers of its handshake. */
  url: string;
  headers: Record<string, string>;
  /** Tabrika's home: the host's files go in its `agents` folder. */
  home: string;
  idleMs?: number;
  /** How long it waits for a command while it records a video (RECORDING_MS). */
  recordingMs?: number;
  /** How long it waits for a command while it has no connection to the relay (UNLINKED_MS). */
  unlinkedMs?: number;
  /** How often it looks at its file, its connection and its idle time. */
  checkMs?: number;
  system?: System;
  /** Writes a file only the person may read, failing when one is there (src/cli/windows.ts on Windows). */
  writeSecret?: (path: string, text: string, replace: boolean) => void;
  othersRead?: (path: string) => boolean;
}

/** A running host: its port, and when it ended. */
export interface Host {
  readonly port: number;
  readonly ended: Promise<string>;
  stop(why: string): void;
}

/** Why a host does not start: another host of this agent serves its file. */
export class AnotherHost extends Error {}

/** agent-browser's words for a connection that was not made, which the CLI reads (src/cli/not-allowed.ts). */
export function connectFailure(error: unknown, system: System = systemOf()): Output {
  const failedTo = (why: string) => failed(`CDP connection failed: CDP WebSocket connect failed: ${why}`);
  if (!(error instanceof ConnectError)) return said(error);
  if (error.status > 0) return failedTo(`HTTP error: ${error.status} ${error.statusText}`.trim());
  if (error.code === 'ECONNREFUSED') {
    const number = system === 'win32' ? 10061 : 61;
    return failedTo(`IO error: Connection refused (os error ${number})`);
  }
  if (/timed out|timeout/i.test(error.message)) {
    return failed(`CDP connection failed: CDP connect to ${hostOf(error.message)} timed out`);
  }
  return failedTo(error.message);
}

const hostOf = (text: string): string => /\d+\.\d+\.\d+\.\d+:\d+/.exec(text)?.[0] ?? '127.0.0.1';

const defaultWrite = (path: string, text: string, replace: boolean): void => {
  if (!replace) {
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    return;
  }
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, text, { mode: 0o600 });
  renameSync(draft, path);
};

/** Starts a host: it listens, then claims the agent's file, or throws `AnotherHost` when a live one holds it. */
export async function startHost(options: HostOptions): Promise<Host> {
  const { agent, url, headers, home, idleMs = IDLE_MS, unlinkedMs = UNLINKED_MS, system = systemOf() } = options;
  const recordingMs = Math.max(idleMs, options.recordingMs ?? RECORDING_MS);
  const checkMs = options.checkMs ?? Math.min(CHECK_MS, Math.max(10, Math.min(idleMs, unlinkedMs) / 4));
  const write = options.writeSecret ?? defaultWrite;
  const token = randomBytes(32).toString('base64url');
  const connection = connectionOf(url, headers);
  const allTabs = new URL(url).searchParams.get('tabs') === 'all';
  agentsFolderIn(home);
  // a command may take long (a wait), so a request has no time limit; its headers still come within 10 s
  const server = createServer({ requestTimeout: 0, headersTimeout: 10_000 });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const info: DriverInfo = { v: 1, port, token, pid: process.pid, version: VERSION, connection };
  try {
    await claim(home, agent, info, write, system, options.othersRead);
  } catch (error) {
    server.close();
    throw error;
  }

  let finish: (why: string) => void = () => {};
  const ended = new Promise<string>((resolve) => {
    finish = resolve;
  });
  let cdp: Cdp | undefined;
  let open: { wire: Wire; tabs: AgentTabs } | undefined;
  let pendingSave: SavedTabs | undefined;
  let busy = false;
  let stopping: string | undefined;
  let stopped = false;
  let lastUsed = Date.now();
  let queue: Promise<unknown> = Promise.resolve();

  /** Gives up the agent's file while it still names this host: no caller reaches it from then on. */
  const release = (): void => {
    const now = readInfo(home, agent, system, options.othersRead);
    if (now?.pid === info.pid && now.port === info.port && now.token === info.token) {
      rmSync(infoPath(home, agent), { force: true });
    }
  };
  /** Ends the video under way, if any, so that its file is whole; what became of it, for the person. */
  const videoEnded = (): Promise<string> | undefined => {
    const ending = open === undefined ? undefined : endRecording(open.wire, LAST_PICTURE_MS);
    if (ending === undefined) return undefined;
    const said = ending.then(
      ({ lines }) => `${lines.join('\n')}\n`,
      (error: unknown) => `⚠ ${(error as Error).message}\n`,
    );
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('⚠ The recording took too long to end\n'), VIDEO_MS);
    });
    return Promise.race([said, late]).finally(() => clearTimeout(timer));
  };
  /** Ends what the session has running and set: the video, and what holds in a tab of the person's. */
  const sessionEnded = async (): Promise<string> => {
    const said = await videoEnded();
    await open?.tabs.end();
    return `${said ?? ''}${open?.tabs.told() ?? ''}`;
  };
  const stop = (why: string): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    release();
    const leave = (): void => {
      cdp?.close();
      server.close();
      server.closeAllConnections();
      finish(why);
    };
    if (open === undefined) leave();
    else void sessionEnded().then(leave, leave);
  };
  /** Ends now, or once the command at work has its answer. */
  const stopSoon = (why: string): void => {
    stopping ??= why;
    if (!busy) stop(why);
  };
  /** Whether the agent's file still names this host. One whose file is gone (Tabrika's home removed, or a CLI that
   * replaced it) or names another host is reached by no one. A file it cannot read for now is taken as its own. */
  const holdsFile = (): boolean => {
    let text: string;
    try {
      text = readFileSync(infoPath(home, agent), 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    try {
      const now = JSON.parse(text) as Partial<DriverInfo>;
      return now.pid === info.pid && now.port === info.port && now.token === info.token;
    } catch {
      return false;
    }
  };
  const timer = setInterval(() => {
    if (!holdsFile()) {
      stopSoon('its file no longer names it');
      return;
    }
    if (busy) return;
    const quiet = Date.now() - lastUsed;
    if (quiet >= (open !== undefined && isRecording(open.wire) ? recordingMs : idleMs)) stop('idle');
    else if (cdp?.open !== true && quiet >= unlinkedMs) stop('no connection to the relay');
  }, checkMs);
  timer.unref();

  const savedTabs = (): SavedTabs => {
    try {
      const saved = JSON.parse(readFileSync(tabsPath(home, agent), 'utf8')) as SavedTabs;
      return saved.v === 1 && typeof saved.labels === 'object' ? { ...NOTHING_SAVED, ...saved } : NOTHING_SAVED;
    } catch {
      return NOTHING_SAVED;
    }
  };

  /** The connection, opened at the first command and again after one that was refused; once open, its close ends
   * the host. */
  const connected = async (): Promise<{ wire: Wire; tabs: AgentTabs }> => {
    if (cdp?.open === true && open !== undefined) return open;
    const opened = await Cdp.connect(url, headers);
    cdp = opened;
    // the relay restarted, or the browser left: at once no caller reaches this host, so each one's next command
    // starts a new host, and none ends the one another caller started meanwhile
    void opened.closed.then(() => {
      release();
      stopSoon('the relay closed the connection');
    });
    const wire: Wire = {
      send: (method: Method, params, sessionId, timeoutMs) => {
        // the list is the type's; a method that is not on it never leaves, whatever a cast let through
        if (!ALLOWED.has(method)) return Promise.reject(new Error(`the driver does not send ${method}`));
        return opened.send(method, params, sessionId, timeoutMs);
      },
      onEvent: (listener) => opened.onEvent(listener),
      next: (method, sessionId, timeoutMs, match) => opened.next(method, sessionId, timeoutMs, match),
    };
    const tabs = new AgentTabs(wire, {
      allTabs,
      setup: SETUP,
      saved: savedTabs(),
      save: (saved) => {
        pendingSave = saved;
      },
    });
    open = { wire, tabs };
    return open;
  };

  const run = async (
    args: string[],
    cwd: string,
    stdin: string | undefined,
    env: Readonly<Record<string, string>>,
  ): Promise<Output> => {
    let reached: { wire: Wire; tabs: AgentTabs };
    try {
      reached = await connected();
    } catch (error) {
      return inJson(args, connectFailure(error, system));
    }
    const session = {
      agent,
      ...reached,
      end: () => {
        stopping ??= 'the session ended';
      },
    };
    try {
      const output = await dispatch(args, { session, cwd, env, ...(stdin === undefined ? {} : { stdin }) });
      // a session that ends says so once its video is whole, and where it is
      const told = `${reached.tabs.told()}${stopping === undefined ? '' : await sessionEnded()}`;
      return told === '' ? output : { ...output, stderr: `${output.stderr}${told}` };
    } finally {
      if (pendingSave !== undefined) {
        try {
          write(tabsPath(home, agent), `${JSON.stringify(pendingSave)}\n`, true);
          pendingSave = undefined;
        } catch {
          // kept for the next command: a host that ends first leaves the labels of before
        }
      }
    }
  };

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) answer(res, 400, { error: 'a request the driver could not read' });
      else res.destroy();
    });
  });

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // a page in a browser, or a name that resolves here, gets nothing (DNS rebinding)
    if (req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${port}`) {
      answer(res, 403, { error: 'not for this caller' });
      return;
    }
    const proof = /^\/proof\/([0-9a-f]{32,128})$/.exec(req.url ?? '');
    if (req.method === 'GET' && proof !== null) {
      answer(res, 200, { proof: driverProof(token, proof[1] ?? '') });
      return;
    }
    if (!holdsToken(req.headers.authorization, token)) {
      answer(res, 401, { error: 'the driver host takes calls with its token only' });
      return;
    }
    if (req.method === 'POST' && req.url === '/stop') {
      // whoever asked finds the video whole once it has its answer, which says where it is
      const said = await sessionEnded();
      answer(res, 200, { stopped: true, stderr: said }, () => stop('asked to stop'));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/run') {
      answer(res, 404, { error: 'no such call' });
      return;
    }
    const body = JSON.parse(await read(req)) as { args?: unknown; cwd?: unknown; stdin?: unknown; env?: unknown };
    const args = Array.isArray(body.args) ? body.args.map(String) : [];
    const cwd = typeof body.cwd === 'string' ? body.cwd : process.cwd();
    const stdin = typeof body.stdin === 'string' ? body.stdin : undefined;
    // the caller's own settings, by name: the host's environment is the first caller's, and is never read for them
    const env = callerVariables(body.env);
    // once answered, or once its caller went away (a stopped CLI): a host that is ending stops then
    let gone = false;
    let afterAnswer = (): void => {};
    res.once('close', () => {
      gone = true;
      afterAnswer();
    });
    const job = queue.then(async () => {
      busy = true;
      try {
        // a host that is ending opens no new connection: the CLI reconnects through a new host
        return stopping !== undefined || stopped
          ? inJson(args, failed('CDP connection closed'))
          : await run(args, cwd, stdin, env);
      } finally {
        busy = false;
        lastUsed = Date.now();
      }
    });
    queue = job.catch(() => {});
    const output = await job;
    afterAnswer = () => {
      if (stopping !== undefined) stop(stopping);
    };
    if (gone) afterAnswer();
    else answer(res, 200, { ...output });
  };

  return { port, ended, stop };
}

/** The `agents` folder of Tabrika's home, made when it is not there; the home itself is never made, so a host started
 * after its home was removed (an uninstall, a test's folder) does not bring it back. */
function agentsFolderIn(home: string): void {
  try {
    mkdirSync(agentsFolder(home), { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Claims the agent's file, whole and only when no live host holds it: a link never replaces a file, so of two hosts
 * started at once one serves and the other stops. A file left by a dead host, or one that does not prove it, goes. */
async function claim(
  home: string,
  agent: string,
  info: DriverInfo,
  write: (path: string, text: string, replace: boolean) => void,
  system: System,
  othersRead: ((path: string) => boolean) | undefined,
): Promise<void> {
  const path = infoPath(home, agent);
  const text = `${JSON.stringify(info)}\n`;
  for (let attempt = 0; ; attempt++) {
    try {
      if (system === 'win32') write(path, text, false);
      else {
        const draft = `${path}.${process.pid}.tmp`;
        rmSync(draft, { force: true });
        writeFileSync(draft, text, { mode: 0o600, flag: 'wx' });
        try {
          linkSync(draft, path);
        } finally {
          rmSync(draft, { force: true });
        }
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
    }
    const holder = readInfo(home, agent, system, othersRead);
    if (holder !== undefined && alive(holder.pid) && (await proves(holder, randomBytes(16).toString('hex')))) {
      throw new AnotherHost(`another driver host serves ${agent}`);
    }
    rmSync(path, { force: true });
  }
}

function holdsToken(header: string | undefined, token: string): boolean {
  const given = Buffer.from(/^Bearer (\S+)$/.exec(header ?? '')?.[1] ?? '');
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function answer(res: ServerResponse, status: number, body: Record<string, unknown>, then?: () => void): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body), then);
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** The host as its own program: its settings from the environment, which it then forgets. */
async function main(): Promise<number> {
  const agent = process.argv[2] ?? '';
  const { TABRIKA_DRIVER_HEADERS: headers, TABRIKA_DRIVER_URL: url, TABRIKA_DRIVER_HOME: home } = process.env;
  delete process.env.TABRIKA_DRIVER_HEADERS;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(agent) || url === undefined || home === undefined || headers === undefined) {
    console.error('usage: TABRIKA_DRIVER_URL=… TABRIKA_DRIVER_HOME=… TABRIKA_DRIVER_HEADERS=… host.ts <agent>');
    return 2;
  }
  const system = systemOf();
  const windows = system === 'win32' ? await import('../cli/windows.ts') : undefined;
  let host: Host;
  try {
    host = await startHost({
      agent,
      url,
      headers: JSON.parse(headers) as Record<string, string>,
      home,
      system,
      ...(windows === undefined
        ? {}
        : {
            writeSecret: (path: string, text: string, replace: boolean) =>
              windows.writeSecretFile(path, text, { replace }),
            othersRead: (path: string) => windows.othersWhoCanRead(path) !== undefined,
          }),
    });
  } catch (error) {
    if (error instanceof AnotherHost) return 0;
    console.error(`tabrika: ${(error as Error).message}`);
    return 1;
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => host.stop(signal));
  await host.ended;
  return 0;
}

/** Whether this file runs as the program, by its real path or by a link to it: `import.meta.main` needs Node 24.2, and
 * Tabrika runs on 24.0. */
const isMain = (): boolean => {
  try {
    return (
      process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
};

if (isMain()) {
  const status = await main();
  // a socket still closing never keeps an ended host alive
  setTimeout(() => process.exit(status), 500).unref();
  process.exitCode = status;
}
