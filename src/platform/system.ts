// Which system Tabrika is on, and where it keeps its files there.
//
// Tabrika runs on macOS and Windows. Everything below the entry points takes the system as a value, so the tests run
// the Windows paths on any computer; anything that is not Windows takes the macOS paths, which is how the tests run on
// Linux. Only the entry points (the installer, setup, the relay, the host and the CLI) refuse another system, with
// `requireSupported`.
import { homedir, release } from 'node:os';
import { posix, win32 } from 'node:path';

export type System = 'darwin' | 'win32';

/** An environment, as `process.env` or a copy of it. Passed in, so nothing deep inside reads `process.env`. */
export type Env = Readonly<Record<string, string | undefined>>;

export const UNSUPPORTED = 'tabrika: Tabrika runs on macOS and Windows';
export const OLD_WINDOWS = 'tabrika: Tabrika needs Windows 10 version 1809 or later';

/** The oldest Windows Tabrika is built and checked for: Windows 10 1809, build 17763. */
const OLDEST_WINDOWS_BUILD = 17_763;

/** The paths this system takes: Windows', or the macOS ones for any other (Linux runs the tests on them). */
export function systemOf(platform: NodeJS.Platform = process.platform): System {
  return platform === 'win32' ? 'win32' : 'darwin';
}

/** The one line that stops an entry point on this system, or undefined where Tabrika runs. `release` is `os.release()`:
 * on Windows `10.0.<build>`, Windows 11 included. */
export function unsupported(platform: NodeJS.Platform, osRelease: string): string | undefined {
  if (platform === 'darwin') return undefined;
  if (platform !== 'win32') return UNSUPPORTED;
  const [major, , build] = osRelease.split('.').map((part) => Number.parseInt(part, 10));
  if (major === undefined || build === undefined || Number.isNaN(major) || Number.isNaN(build)) return undefined;
  return major < 10 || (major === 10 && build < OLDEST_WINDOWS_BUILD) ? OLD_WINDOWS : undefined;
}

export interface SupportedOptions {
  platform?: NodeJS.Platform;
  release?: string;
  /** Says the line and ends the program: by default on stderr, exit 1. */
  stop?: (line: string) => never;
}

function exitWith(line: string): never {
  console.error(line);
  process.exit(1);
}

/** For an entry point only: the system, or its one line on stderr and exit 1 on a system Tabrika does not run on. */
export function requireSupported(options: SupportedOptions = {}): System {
  const platform = options.platform ?? process.platform;
  const line = unsupported(platform, options.release ?? release());
  if (line !== undefined) return (options.stop ?? exitWith)(line);
  return systemOf(platform);
}

/** A variable of a Windows environment: names there are case-insensitive, and a copy of `process.env` keeps whatever
 * case the system gave (`Path`, `SystemRoot`). */
export function envValue(env: Env, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper) return value;
  return undefined;
}

/** A path that starts at a drive's root, `C:\…`. A root-relative `\x` lands on whatever drive the current folder is on,
 * and a `\\server\share` path sends the person's sign-in to that server, so neither counts as absolute here. */
export function isDrivePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}

/** What `%SystemRoot%` may be: a drive's own `Windows` folder, in any case. */
const WINDOWS_FOLDER = /^[A-Za-z]:\\Windows$/i;

/** Windows' own folder, `%SystemRoot%`: the programs Tabrika runs from it (reg, icacls, whoami, PowerShell) are named by
 * their full path, never found on PATH or in the current folder. Taken only when it is the `\Windows` folder of a
 * drive, any drive, else `C:\Windows`: a relative path, a share or a folder of any other name is never taken for it. A
 * `\Windows` that someone made on another drive would be, by a program that sets this one's environment. */
export function systemRoot(env: Env): string {
  const root = envValue(env, 'SystemRoot');
  return root !== undefined && WINDOWS_FOLDER.test(root) ? root : 'C:\\Windows';
}

/** The full path of a program in `%SystemRoot%\System32`. */
export function system32(env: Env, program: string): string {
  return win32.join(systemRoot(env), 'System32', program);
}

/** Tabrika's folders on Windows. All sit in `%LOCALAPPDATA%\Tabrika`, in the person's own profile and out of the
 * roaming part a domain copies to a server. */
export interface WindowsFolders {
  /** `%LOCALAPPDATA%\Tabrika`: the one folder setup gives its access list, which the others inherit. */
  root: string;
  /** The token and Tabrika's state: the root, or TABRIKA_HOME. */
  home: string;
  /** The code. */
  app: string;
  /** The `tabrika` command, on the person's PATH. */
  bin: string;
  logs: string;
}

/** Tabrika's folders on Windows, from `env` and the person's profile folder (`os.homedir()`). A missing or relative
 * `%LOCALAPPDATA%` falls back to the profile's own `AppData\Local`, never to a folder relative to the current one. */
export function windowsFolders(env: Env, profile: string = homedir()): WindowsFolders {
  const local = envValue(env, 'LOCALAPPDATA');
  const root = win32.join(
    local !== undefined && isDrivePath(local) ? local : win32.join(profile, 'AppData', 'Local'),
    'Tabrika',
  );
  return {
    root,
    home: envValue(env, 'TABRIKA_HOME') || root,
    app: win32.join(root, 'app'),
    bin: win32.join(root, 'bin'),
    logs: win32.join(root, 'logs'),
  };
}

/** Tabrika's own folder, where the token and its state live: on macOS `~/.tabrika`, on Windows
 * `%LOCALAPPDATA%\Tabrika`; TABRIKA_HOME overrides both. */
export function homeFor(system: System, env: Env, profile: string = homedir()): string {
  if (system === 'win32') return windowsFolders(env, profile).home;
  return env.TABRIKA_HOME || posix.join(profile, '.tabrika');
}
