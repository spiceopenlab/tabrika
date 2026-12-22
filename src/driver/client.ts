// The CLI's end of Tabrika's own driver: it finds the agent's host from its file (info.ts), and starts a host when none
// serves this agent at this version and on this connection. Then, on one connection, the host proves it holds its
// token and only then gets it, with the command's words, the caller's folder and the few variables of the caller's a
// command reads (types.ts `CALLER_VARIABLES`), and gives back what to print. A host of another version,
// or kept for another connection (another browser, another pairing's token), is stopped and replaced; a file left by a
// host that is gone is replaced. A host that does not start says why, and a host that goes away during a command reads
// as agent-browser's dropped connection, which the CLI reconnects after (src/cli/resume.ts).
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { Agent, type ClientRequestArgs, request } from 'node:http';
import { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnOptions } from '../platform/command.ts';
import { type System, systemOf } from '../platform/system.ts';
import { VERSION } from '../version/version.ts';
import { readsStdin } from './args.ts';
import { alive, connectionOf, type DriverInfo, driverProof, infoPath, proves, readInfo } from './info.ts';
import { inJson } from './json.ts';
import { callerVariables, type Output } from './types.ts';

const HOST = fileURLToPath(new URL('./host.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** How long the CLI waits for a host it started: a first start on Windows may meet an antivirus's first look. */
export const START_WAIT_MS = 10_000;

/** A host the client started: its exit status once it stops. */
export interface Started {
  exited: Promise<number | null>;
}

export interface OwnDriverOptions {
  agent: string;
  /** The relay's address for the agent, with its query, and the headers of its handshake (the token). */
  cdpUrl: string;
  headers: Record<string, string>;
  /** Tabrika's home: the host's files are in its `agents` folder. */
  home: string;
  system?: System;
  version?: string;
  /** Starts a host with this environment: by default `node src/driver/host.ts <agent>`, detached and hidden. */
  start?: (env: NodeJS.ProcessEnv) => Started;
  waitMs?: number;
  /** Whether another account may read a file, on Windows (src/cli/windows.ts). */
  othersRead?: (path: string) => boolean;
  /** The caller's folder: paths a command names resolve from it. */
  cwd?: () => string;
  /** What the caller gives on stdin, read only for a command that asks for it (`eval --stdin`). */
  stdin?: () => Promise<string>;
  /** The caller's environment: the variables a command reads are sent from it with each call. */
  env?: NodeJS.ProcessEnv;
  /** Where what a host says as it ends goes: the caller's stderr. */
  say?: (text: string) => void;
}

/** The most a call may carry, as the host takes it. */
const MAX_STDIN = 16 * 1024 * 1024 - 64 * 1024;
/** How long a host may take to prove itself. */
const PROOF_MS = 2000;

/** The variables a host is started with and nothing else inherits: the relay's headers among them. */
const OWN_VARIABLES = /^(TABRIKA_DRIVER_|AGENT_BROWSER_CDP_HEADERS$)/;

export class OwnDriver {
  readonly name = 'own';
  /** A host ends with its connection to the relay, and gives up its file at once (host.ts). */
  readonly followsConnection = true;
  private readonly options: Required<Omit<OwnDriverOptions, 'othersRead' | 'start'>> &
    Pick<OwnDriverOptions, 'othersRead' | 'start'>;
  private readonly connection: string;
  /** What the caller gave on stdin, read once: a command run again after a lost connection sends it again, as the
   * caller's stdin has ended by then. */
  private given: Promise<string> | undefined;

  constructor(options: OwnDriverOptions) {
    this.options = {
      system: systemOf(),
      version: VERSION,
      waitMs: START_WAIT_MS,
      cwd: () => process.cwd(),
      stdin: readStdin,
      env: process.env,
      say: (text) => void (text === '' || process.stderr.write(text)),
      ...options,
    };
    this.connection = connectionOf(options.cdpUrl, options.headers);
  }

  /** Runs one command in the agent's session, starting its host when none serves it. */
  async run(args: string[]): Promise<Output> {
    // first, however long the caller takes: the host is then found and called at once
    let stdin: string | undefined;
    try {
      if (readsStdin(args)) {
        this.given ??= this.options.stdin();
        stdin = await this.given;
      }
    } catch (error) {
      return { status: 1, stdout: '', stderr: `✗ ${(error as Error).message}\n` };
    }
    let host: DriverInfo;
    try {
      host = await this.host();
    } catch (error) {
      return {
        status: 5,
        stdout: '',
        stderr: `tabrika: Tabrika's own driver did not start: ${(error as Error).message}\n`,
      };
    }
    const body = {
      args,
      cwd: this.options.cwd(),
      env: callerVariables(this.options.env),
      ...(stdin === undefined ? {} : { stdin }),
    };
    try {
      return await provenCall(host, '/run', body);
    } catch {
      // the host went away during the command: as agent-browser says a dropped connection
      return inJson(args, { status: 1, stdout: '', stderr: '✗ CDP connection closed\n' });
    }
  }

  /** Whether a host serves the agent, at this version and on this connection; one that does not is stopped. */
  async isRunning(): Promise<boolean> {
    return (await this.live()) !== undefined;
  }

  /** Starts the session: a background tab is throttled by the browser, so the agent's runs at full speed. */
  async begin(): Promise<void> {
    await this.run(['tab', 'keep', 'live']);
  }

  /** Ends the session: the host stops; the agent's tabs stay open. */
  async end(): Promise<void> {
    const path = infoPath(this.options.home, this.options.agent);
    const read = rawOf(path);
    const info = this.info();
    if (info !== undefined && alive(info.pid) && (await proves(info, nonce()))) this.options.say(await stopHost(info));
    removeIfStill(path, read);
  }

  private info(): DriverInfo | undefined {
    const { home, agent, system, othersRead } = this.options;
    return readInfo(home, agent, system, othersRead);
  }

  /** The agent's host when one runs, proves itself and is this one's; another is stopped, a dead one's file goes. */
  private async live(): Promise<DriverInfo | undefined> {
    const path = infoPath(this.options.home, this.options.agent);
    const read = rawOf(path);
    if (read === undefined) return undefined;
    const info = this.info();
    if (info === undefined || !alive(info.pid) || !(await proves(info, nonce()))) {
      // a file another account may read, or one no live host stands behind, is replaced; its token is sent nowhere.
      // Only that file: one a new host wrote meanwhile, another caller's, stays
      removeIfStill(path, read);
      return undefined;
    }
    if (info.version === this.options.version && info.connection === this.connection) return info;
    this.options.say(await stopHost(info));
    removeIfStill(path, read);
    return undefined;
  }

  /** The agent's host: the one running, else one started now, once its file is there and it proves itself. */
  private async host(): Promise<DriverInfo> {
    const found = await this.live();
    if (found !== undefined) return found;
    const { agent, cdpUrl, headers, home, waitMs } = this.options;
    const env: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !OWN_VARIABLES.test(name))),
      TABRIKA_DRIVER_URL: cdpUrl,
      TABRIKA_DRIVER_HOME: home,
      // the relay's token: in the host's environment alone, never in its arguments or a file
      TABRIKA_DRIVER_HEADERS: JSON.stringify(headers),
    };
    let exit: number | null | undefined;
    void (this.options.start ?? startHost(agent))(env).exited.then((code) => {
      exit = code;
    });
    const giveUpAt = Date.now() + waitMs;
    while (Date.now() < giveUpAt) {
      await new Promise((done) => setTimeout(done, 50));
      const now = await this.live();
      if (now !== undefined) return now;
      // 0: another host took the file at the same time; keep looking for it
      if (exit !== undefined && exit !== 0) throw new Error(`it stopped (exit ${exit})`);
    }
    throw new Error(`it gave no sign in ${waitMs / 1000} s`);
  }
}

const nonce = (): string => randomBytes(16).toString('hex');

/** A file's text, or undefined when there is none to read. */
function rawOf(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** Removes a file only while it still holds what was read of it. */
function removeIfStill(path: string, read: string | undefined): void {
  if (read !== undefined && rawOf(path) === read) rmSync(path, { force: true });
}

/** The one connection a call to a host goes on: the host proves it holds its token on it, and only then is the token
 * sent, on the same connection. Should the host close it in between, the call fails: no second connection is opened,
 * so the token goes to no other program that took the port meanwhile. */
class OneConnection extends Agent {
  private opened = false;

  constructor() {
    super({ keepAlive: true, maxSockets: 1 });
  }

  override createConnection(
    options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    if (!this.opened) {
      this.opened = true;
      return super.createConnection(options, callback);
    }
    const refused = new Socket();
    queueMicrotask(() => refused.destroy(new Error('the driver host closed the connection it proved itself on')));
    return refused;
  }
}

/** A call to a host on one connection, its proof first: a host that does not prove it holds its token gets nothing. */
async function provenCall(
  info: DriverInfo,
  path: string,
  body: Record<string, unknown>,
  timeoutMs?: number,
): Promise<Output> {
  const connection = new OneConnection();
  try {
    const challenge = nonce();
    const proof = await new Promise<unknown>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: info.port, path: `/proof/${challenge}`, agent: connection },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            clearTimeout(timer);
            try {
              resolve((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { proof?: unknown }).proof);
            } catch (error) {
              reject(error);
            }
          });
          res.on('error', reject);
        },
      );
      // a timer of its own: a socket's time limit would stay on the connection for the call after it
      const timer = setTimeout(() => req.destroy(new Error('no proof in time')), PROOF_MS);
      req.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      req.end();
    });
    if (proof !== driverProof(info.token, challenge)) throw new Error('the driver host did not prove itself');
    return await call(info, path, body, timeoutMs, connection);
  } finally {
    connection.destroy();
  }
}

/** Starts `node src/driver/host.ts <agent>` on its own: detached, with no window and nothing of this terminal, in the
 * code folder. */
function startHost(agent: string): (env: NodeJS.ProcessEnv) => Started {
  return (env) => {
    const child: ChildProcess = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', HOST, agent],
      spawnOptions({ detached: true, stdio: 'ignore', cwd: ROOT, env }),
    );
    const exited = new Promise<number | null>((done) => {
      child.once('exit', (code) => done(code));
      child.once('error', () => done(5));
    });
    child.unref();
    return { exited };
  };
}

/** Asks a host to stop, and waits a moment for it to be gone. It gives what the host says of what ended with it, such
 * as where the video it was recording is. */
async function stopHost(info: DriverInfo): Promise<string> {
  let said = '';
  try {
    said = (await provenCall(info, '/stop', {}, 5000)).stderr;
  } catch {
    // one that does not answer is stopped by the system
    try {
      process.kill(info.pid);
    } catch {
      // gone already
    }
  }
  for (let tries = 0; tries < 40 && alive(info.pid); tries++) await new Promise((done) => setTimeout(done, 50));
  return said;
}

/** A call to the host, with its token, on the connection it proved itself on, and its answer: no time limit but the
 * one given, as a command may wait long. */
function call(
  info: DriverInfo,
  path: string,
  body: Record<string, unknown>,
  timeoutMs: number | undefined,
  connection: OneConnection,
): Promise<Output> {
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: info.port,
        path,
        method: 'POST',
        agent: connection,
        headers: {
          authorization: `Bearer ${info.token}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text),
        },
        ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const answer = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Partial<Output>;
            if (res.statusCode !== 200) throw new Error(`the driver host answered ${res.statusCode}`);
            resolve({
              status: typeof answer.status === 'number' ? answer.status : 1,
              stdout: String(answer.stdout ?? ''),
              stderr: String(answer.stderr ?? ''),
            });
          } catch (error) {
            reject(error);
          }
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('no answer in time')));
    req.on('error', reject);
    req.end(text);
  });
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_STDIN) {
        chunks.push(chunk);
        return;
      }
      // more than the host takes: none of it is held, and the command is not sent
      chunks.length = 0;
      process.stdin.destroy();
      reject(new Error(`stdin holds more than the ${MAX_STDIN} bytes a command takes`));
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
}
