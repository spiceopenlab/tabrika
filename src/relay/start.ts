// Starting and stopping the relay where no launchd keeps it (Windows), and what the relay and the host check before
// they run there.
//
// On Windows the relay starts at the person's sign-in (a Run value runs this file), from the CLI when it finds no
// relay, from setup, and from its own update exit (`onStale`). Each start is a detached Node with no window and no
// shell, its output in `logs\relay.log`. A new relay waits for the port while an old one closes (`bindRetrying`).
// Setup and uninstall stop it with `POST /stop`, which closes it cleanly: a signal would kill it outright on Windows.
//
// Run as a program, `node src/relay/start.ts` starts the relay unless one already answers, then exits.
import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type AclFiles,
  currentSid,
  elevationRefusal,
  folderProblem,
  type IcaclsRunner,
  type WhoamiReader,
} from '../platform/acl.ts';
import { spawnOptions } from '../platform/command.ts';
import { type Env, requireSupported, type System } from '../platform/system.ts';
import { toastRun } from '../platform/windows.ts';
import { type Config, configIfValid, homeOf, proofOf } from './config.ts';

/** The code folder this file belongs to: the relay's working folder. */
const APP = fileURLToPath(new URL('../..', import.meta.url));

/** How long a new relay waits for the agents' port while an old one closes. */
export const BIND_RETRY_MS = 10_000;

export interface StartOptions {
  env?: NodeJS.ProcessEnv;
  system?: System;
  /** The code folder: this one by default. */
  app?: string;
  /** Tabrika's folder, whose `logs` gets the relay's output: from `env` by default. */
  home?: string;
  /** Node's arguments: the relay's entry by default. */
  args?: readonly string[];
}

/** Starts the relay on its own, detached, with no window and no shell, and returns at once. */
export function startRelay(options: StartOptions = {}): ChildProcess {
  const env = options.env ?? process.env;
  const app = options.app ?? APP;
  const logs = join(options.home ?? homeOf(env, options.system), 'logs');
  mkdirSync(logs, { recursive: true });
  const out = openSync(join(logs, 'relay.log'), 'a');
  try {
    const child = spawn(
      process.execPath,
      [...(options.args ?? [join(app, 'src', 'relay', 'main.ts')])],
      spawnOptions({ cwd: app, env, detached: true, stdio: ['ignore', out, out] }),
    );
    // A relay that cannot start says nothing here: whoever started it asks /status and says so.
    child.on('error', () => {});
    child.unref();
    return child;
  } finally {
    closeSync(out);
  }
}

const base = (config: Config): string => `http://127.0.0.1:${config.port}`;
const bearer = (config: Config): Record<string, string> => ({ authorization: `Bearer ${config.token}` });

/** Whether the program on the agents' port is this person's relay: it proves it holds the token before it is sent. */
async function provesItself(config: Config): Promise<boolean> {
  const nonce = randomBytes(16).toString('hex');
  const response = await fetch(`${base(config)}/proof/${nonce}`, { signal: AbortSignal.timeout(2_000) });
  const { proof } = (await response.json().catch(() => ({}))) as { proof?: unknown };
  return response.ok && proof === proofOf(config.token, nonce);
}

/** Whether this person's relay answers `/status`; the token goes only to a program that proved it is the relay. */
export async function relayAnswers(config: Config): Promise<boolean> {
  try {
    if (!(await provesItself(config))) return false;
    const response = await fetch(`${base(config)}/status`, {
      headers: bearer(config),
      signal: AbortSignal.timeout(2_000),
    });
    await response.arrayBuffer();
    return response.ok;
  } catch {
    return false;
  }
}

/** Whether anything accepts a connection on 127.0.0.1:`port`. */
function listensOn(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** Whether process `pid` still runs; a pid that is not one counts as gone. */
function running(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Stops this person's relay through `POST /stop`: true once it answered and is gone (its port free, its process
 * ended), false when no relay of this token answered or it was still there after `waitMs`. */
export async function stopRelay(
  config: Config,
  { waitMs = BIND_RETRY_MS }: { waitMs?: number } = {},
): Promise<boolean> {
  let pid: unknown;
  try {
    if (!(await provesItself(config))) return false;
    const response = await fetch(`${base(config)}/stop`, {
      method: 'POST',
      headers: bearer(config),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return false;
    ({ pid } = (await response.json().catch(() => ({}))) as { pid?: unknown });
  } catch {
    return false;
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (!(await listensOn(config.port)) && !running(pid)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

/** Tries `listen` until it binds, while the port is taken (an old relay closing): true once bound, false when it was
 * still taken after `ms`. Any other error is thrown. */
export async function bindRetrying(
  listen: () => Promise<void>,
  { ms = BIND_RETRY_MS, every = 250 }: { ms?: number; every?: number } = {},
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      await listen();
      return true;
    } catch (error) {
      // Windows answers EACCES for a port another account's program holds for itself alone.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
      if (Date.now() >= deadline) return false;
    }
    await sleep(every);
  }
}

export interface StartChecks {
  system: System;
  /** Tabrika's folder. */
  home: string;
  /** The relay refuses to run as administrator; the host, which the browser starts, is not asked. */
  elevation: boolean;
  whoami?: WhoamiReader;
  icacls?: IcaclsRunner;
  /** The person's profile folder: `os.homedir()` by default. */
  profile?: string;
  /** Whose `%LOCALAPPDATA%` the list is read through, and the files of that read: the tests' stand-ins. */
  env?: Env;
  files?: AclFiles;
}

/** What the relay and the host check before they run on Windows: not as administrator (the relay), and Tabrika's
 * folder in the person's profile with an access list that lets no one else in. The one line that stops them, or
 * undefined; nothing is checked on macOS. */
export function startProblem({
  system,
  home,
  elevation,
  whoami,
  icacls,
  profile,
  env,
  files,
}: StartChecks): string | undefined {
  if (system !== 'win32') return undefined;
  if (elevation) {
    const refusal = elevationRefusal(system, whoami);
    if (refusal !== undefined) return refusal;
  }
  const sid = currentSid(whoami);
  if (sid === undefined) return 'tabrika: could not tell which account runs this (whoami gave no SID)';
  return folderProblem(home, {
    sid,
    profile: profile ?? homedir(),
    ...(icacls === undefined ? {} : { run: icacls }),
    ...(env === undefined ? {} : { env }),
    ...(files === undefined ? {} : { files }),
  });
}

/** Spawns a program and hears its errors: `spawn` itself, or the tests' stand-in. */
export type Spawner = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => { on(event: 'error', listener: (error: Error) => void): unknown };

/** How the relay tells the person something only they can do: a notification. The text never becomes code: on the
 * Mac it is an argument of the script, on Windows a variable of PowerShell's environment. */
export function notifier(
  system: System,
  { env = process.env, run = spawn }: { env?: NodeJS.ProcessEnv; run?: Spawner } = {},
): (text: string) => void {
  if (system === 'win32') {
    return (text) => {
      const toast = toastRun('Tabrika', text, env);
      void run(toast.file, toast.args, spawnOptions({ env: toast.env, stdio: 'ignore' })).on('error', () => {});
    };
  }
  return (text) =>
    void run(
      'osascript',
      ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Tabrika"', '-e', 'end run', text],
      { stdio: 'ignore' },
    ).on('error', () => {});
}

/** Whether the module of `meta` (its `import.meta`) is the program Node runs rather than a module imported: Node 24.2
 * and later say so; an earlier 24 is asked by the path it runs. */
export function isProgram(meta: { url: string; main?: boolean }): boolean {
  if (meta.main !== undefined) return meta.main;
  try {
    const entry = process.argv[1];
    return entry !== undefined && pathToFileURL(realpathSync(entry)).href === meta.url;
  } catch {
    return false;
  }
}

if (isProgram(import.meta)) {
  const system = requireSupported();
  // A token that is missing or not valid stops nothing here: the relay started says why in its log.
  const config = existsSync(join(homeOf(process.env, system), 'token'))
    ? configIfValid(process.env, system)
    : undefined;
  if (config === undefined || !(await relayAnswers(config))) startRelay({ system });
  process.exit(0);
}
