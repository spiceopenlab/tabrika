// Starts the relay. On a Mac launchd keeps it running: setup installs its job (see launchAgent in src/setup/files.ts).
// On Windows the sign-in, the CLI and setup start it through src/relay/start.ts, and after an update it starts its own
// replacement before it exits.
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { privateApp } from '../../installer/src/checks.ts';
import type { IcaclsRunner, WhoamiReader } from '../platform/acl.ts';
import { requireSupported, type System, systemOf } from '../platform/system.ts';
import { apartLine, checkInBackground } from '../update/check.ts';
import { folderBuild, relayCode } from '../version/build.ts';
import { declared } from '../version/version.ts';
import { configOrExit, homeOf } from './config.ts';
import { log, toggleDebug } from './log.ts';
import { Relay, type RelayOptions } from './relay.ts';
import {
  BIND_RETRY_MS,
  bindRetrying,
  isProgram,
  notifier,
  type StartOptions,
  startProblem,
  startRelay,
} from './start.ts';

const packageJson = new URL('../../package.json', import.meta.url);
const root = fileURLToPath(new URL('../..', import.meta.url));

/** How long a relay asked to stop, or making way for newer code on Windows, may take to close before it exits anyway. */
const CLOSE_LIMIT_MS = 5_000;

export interface LeaveOptions {
  /** Ends the program: `process.exit` by default. */
  exit?: (code: number) => void;
  /** How long closing may take before the program exits anyway. */
  limitMs?: number;
}

/** Closes the relay, then exits 0. Closing waits for the connections to end, so a relay that must make way exits
 * anyway once `limitMs` has passed. */
export function closeAndExit(
  relay: Relay,
  { exit = (code) => process.exit(code), limitMs = CLOSE_LIMIT_MS }: LeaveOptions = {},
): void {
  const limit = setTimeout(() => exit(0), limitMs);
  limit.unref();
  void relay.close().finally(() => {
    clearTimeout(limit);
    exit(0);
  });
}

/** What the relay does on Windows once its folder holds newer code (its `onStale`): Windows has no launchd to start it
 * again, so it starts its replacement on the folder's code, which waits for the port while this one closes and exits.
 * Gives the replacement's process. */
export function makeWay(relay: Relay, starter: StartOptions, leave: LeaveOptions = {}): ChildProcess {
  const replacement = startRelay(starter);
  closeAndExit(relay, leave);
  return replacement;
}

/** What the relay does while agents work on Windows (its `onWork`): the look for a newer release an agent's command also
 * takes, which it cannot from inside an app Windows keeps apart. This relay is outside when the sign-in started it; one
 * a command inside such an app started looks for none, and says so in its log and its status (`apart`). Where it is
 * (`app`) never changes, so it is asked once, as the relay starts. On a Mac the command's own look is enough. */
export function lookWhileAgentsWork(
  home: string,
  system: System,
  {
    app = () => privateApp(process.env, homedir()),
    look = checkInBackground,
  }: { app?: () => string | undefined; look?: typeof checkInBackground } = {},
): Pick<RelayOptions, 'apart' | 'onWork'> {
  if (system !== 'win32') return {};
  const apart = app();
  if (apart !== undefined) {
    log(apartLine(apart));
    return { apart };
  }
  return {
    onWork: () => {
      try {
        if (look(home, system, { app: () => undefined }))
          log('looking for a newer release (its log: logs\\update.log)');
      } catch (error) {
        log('could not look for a newer release:', error);
      }
    },
  };
}

export interface RunOptions {
  platform?: NodeJS.Platform;
  /** `os.release()`, for the oldest Windows Tabrika runs on. */
  release?: string;
  env?: NodeJS.ProcessEnv;
  /** Who runs this and whether as administrator, on Windows (src/platform/acl.ts): the tests replace them. */
  whoami?: WhoamiReader;
  icacls?: IcaclsRunner;
  /** How long to wait for the agents' port while another relay holds it: 10 s on Windows, none on a Mac (launchd
   * starts the relay again). */
  bindMs?: number;
}

function exitWith(line: string): never {
  console.error(line);
  process.exit(1);
}

/** Runs the relay until it is stopped: a signal, `POST /stop`, or newer code in its folder. */
export async function runRelay(options: RunOptions = {}): Promise<Relay> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const system = systemOf(platform);
  const supported = { platform, ...(options.release === undefined ? {} : { release: options.release }) };
  if (system === 'win32') {
    // Before the token is read, or made: the folder holding it must be the person's alone.
    requireSupported(supported);
    const problem = startProblem({
      system,
      home: homeOf(env, system),
      elevation: true,
      ...(options.whoami === undefined ? {} : { whoami: options.whoami }),
      ...(options.icacls === undefined ? {} : { icacls: options.icacls }),
    });
    if (problem !== undefined) exitWith(problem);
  }
  const config = configOrExit(env, system);
  // Any other system stops here; a token that is not valid has said its own line first, as before.
  requireSupported(supported);

  const stop = (): void => void relay.close().finally(() => process.exit(0));
  const relay: Relay = new Relay(config, {
    folderVersion: () => declared(readFileSync(packageJson, 'utf8')),
    folderBuild: () => folderBuild(root),
    folderCode: () => relayCode(root),
    // A notification: what only the person can do.
    notify: notifier(system, { env }),
    // On a Mac launchd keeps the relay alive (KeepAlive): it starts again on the folder's code. Windows has none.
    onStale: system === 'win32' ? () => void makeWay(relay, { env, system }) : stop,
    onStop: () => closeAndExit(relay),
    ...lookWhileAgentsWork(config.home, system, { app: () => privateApp(env, homedir()) }),
  });
  const bindMs = options.bindMs ?? (system === 'win32' ? BIND_RETRY_MS : 0);
  if (bindMs === 0) await relay.listen();
  else if (!(await bindRetrying(() => relay.listen(), { ms: bindMs }))) {
    exitWith(
      `tabrika: port ${config.port} was still taken after ${Math.round(bindMs / 1000)} s (another relay, or another program), so this relay does not run`,
    );
  }
  // An update that landed while no agent was connected: make way for it now.
  relay.restartIfStale();

  // The debug toggle is a Mac's: Windows has no SIGUSR1.
  if (system === 'darwin') process.on('SIGUSR1', toggleDebug);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      log(`${signal}: stopping`);
      stop();
    });
  }
  return relay;
}

// Run as a program (launchd, the starter, `pnpm relay`); the tests import `runRelay` to run it as another system.
if (isProgram(import.meta)) await runRelay();
