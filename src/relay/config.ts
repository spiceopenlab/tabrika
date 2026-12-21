// Where Tabrika keeps its files, the port agents connect to, and the token they must present. The relay, the CLI and
// the native host all read it the same way.
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isInside } from '../platform/acl.ts';
import { homeFor, type System, systemOf } from '../platform/system.ts';

/** How the browsers' host reaches the relay: a socket file only this user can open (macOS), or loopback TCP, where
 * both ends prove they hold the token before any message passes (Windows; src/relay/link-proof.ts). */
export type LinkKind = 'socket' | 'tcp';

export interface Config {
  /** Private to this user (mode 700 on macOS, its access list on Windows): the token, the port, and how the
   * extension's host reaches the relay. */
  home: string;
  /** The socket the host connects to on the socket link. */
  socketPath: string;
  /** The extension's link; a config without one, as the tests build, takes the socket. */
  link?: LinkKind;
  /** Agents connect to 127.0.0.1 on this port. */
  port: number;
  token: Buffer;
}

export const DEFAULT_PORT = 9339;

/** A config Tabrika cannot run with: a file the person can fix, so its message is said alone, as one line. */
export class ConfigError extends Error {}

/** Tabrika's own folder: `~/.tabrika` on macOS, `%LOCALAPPDATA%\Tabrika` on Windows; TABRIKA_HOME wins on both. */
export function homeOf(env: NodeJS.ProcessEnv = process.env, system: System = systemOf()): string {
  return homeFor(system, env);
}

/** The extension's link on this system: the socket file on macOS, loopback TCP on Windows, which has no file a
 * socket's mode keeps private. */
export const linkOf = (system: System): LinkKind => (system === 'win32' ? 'tcp' : 'socket');

/** Where the relay saves the port of its TCP link, for the host to read. */
export const linkPortPath = (home: string): string => join(home, 'link-port');

/** The port the relay saved for its TCP link, or undefined when there is none or it is not a port. */
export function savedLinkPort(home: string): number | undefined {
  const text = readText(linkPortPath(home));
  if (text === undefined || !/^[0-9]{1,5}$/.test(text)) return undefined;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

/** The port: TABRIKA_PORT, else the one `pnpm run setup` saved, else 9339. On Windows the folder must sit in the
 * person's profile (`profile`, `os.homedir()`): one elsewhere inherits a list that lets other accounts in, so no token
 * is made or read there. A path check alone; the list itself is read where it costs one icacls, by the relay and the
 * host at start, never by each command. */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  system: System = systemOf(),
  profile: string = homedir(),
): Config {
  const home = homeOf(env, system);
  if (system === 'win32' && !isInside(home, profile)) {
    throw new ConfigError(
      `tabrika: ${home} is outside your profile folder (${profile}), where another account could own it: keep Tabrika's folder in your profile (leave TABRIKA_HOME unset)`,
    );
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = Number(env.TABRIKA_PORT || readText(join(home, 'port')) || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError(`tabrika: not a port: ${port}`);
  return {
    home,
    socketPath: join(home, 'relay.sock'),
    link: linkOf(system),
    port,
    token: Buffer.from(readToken(join(home, 'token'))),
  };
}

/** The config, or its one line on stderr and exit 1 when it is not valid: for the relay, setup and the CLI, whose
 * person fixes the file and needs no stack to do it. */
export function configOrExit(
  env: NodeJS.ProcessEnv = process.env,
  system: System = systemOf(),
  profile: string = homedir(),
): Config {
  try {
    return loadConfig(env, system, profile);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

/** The config, or undefined when it is not valid: for `tabrika uninstall`, which must still run past a bad token. */
export function configIfValid(
  env: NodeJS.ProcessEnv = process.env,
  system: System = systemOf(),
  profile: string = homedir(),
): Config | undefined {
  try {
    return loadConfig(env, system, profile);
  } catch (error) {
    if (error instanceof ConfigError) return undefined;
    throw error;
  }
}

/** A meeting point's address: a DNS name, lower case, with no scheme, port or path. */
const MEETING_POINT_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The host a text names as a meeting point, lower-cased; undefined when it is not a DNS name. */
export function meetingPointHost(text: string): string | undefined {
  const host = text.trim().toLowerCase();
  return MEETING_POINT_HOST.test(host) ? host : undefined;
}

/** Where `tabrika meeting-point` keeps the address of this person's own meeting point. */
export const meetingPointPath = (home: string): string => join(home, 'meeting-point');

/** The meeting point this computer's browsers take remote links from, or undefined: Tabrika names none of its own, so
 * remote pairing is off until the person deploys one and saves its address. */
export function savedMeetingPoint(home: string): string | undefined {
  const text = readText(meetingPointPath(home));
  return text === undefined ? undefined : meetingPointHost(text);
}

/** Where the relay keeps whether the person turned on the check at Allow (0.13.1): `on` in the file; no file is off. */
export const osCheckPath = (home: string): string => join(home, 'os-check');

/** Whether the relay asks Touch ID or Windows Hello before it records an Allow (src/relay/os-check.ts): off by default,
 * and off for a file that says anything but `on`. Only a missing file is off by its absence: a file the relay cannot
 * read (its access, a folder in its place, a disk error) is on, so each Allow still asks and the menu shows it on;
 * deleting the file turns it off (README). Read at each use, so the relay and a restart agree. */
export function savedOsCheck(home: string): boolean {
  let text: string;
  try {
    text = readFileSync(osCheckPath(home), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT';
  }
  return text.trim() === 'on';
}

/** Turns the check at Allow on or off. On is written beside, then moved into place, private to this user; off removes
 * the file. The relay asks the computer before it turns the check on or off (src/relay/allow-check.ts). */
export function saveOsCheck(home: string, on: boolean): void {
  const path = osCheckPath(home);
  if (!on) {
    rmSync(path, { force: true });
    return;
  }
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(draft, 'on\n', { mode: 0o600, flag: 'wx' });
  try {
    renameSync(draft, path);
  } finally {
    rmSync(draft, { force: true });
  }
}

/** What a token file holds: 32 random bytes in hex (a line end, LF or CRLF, is trimmed). */
const TOKEN = /^[0-9a-f]{64}$/;

/** The token, made on first use. Only this user can read it. A file that is empty, unreadable or holds anything else
 * stops whoever reads it: an empty token would match a request that sends none. */
function readToken(path: string): string {
  if (!existsSync(path)) makeToken(path);
  const token = readText(path);
  if (token === undefined || !TOKEN.test(token)) {
    throw new ConfigError(
      `tabrika: the token in ${path} is not valid: remove that file, then run \`tabrika install <browser>\` again to make a new one`,
    );
  }
  return token;
}

/** Writes a new token beside `path`, whole, then links it into place: a reader finds no file or a whole one, never an
 * empty one, and of two first starts at once the first link wins and both read it. */
function makeToken(path: string): void {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(draft, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(draft, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    rmSync(draft, { force: true });
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return undefined;
  }
}

/**
 * The relay's answer to a nonce: proof that it holds the token, without sending it. The CLI asks for it before it sends
 * the token, so a program that took the relay's port gets nothing. It signs `tabrika proof: <nonce>` (0.11.0), never the
 * bare nonce, so no other HMAC of the token can be taken from it; a CLI, a tunnel or setup refuses a relay that signs
 * the bare nonce.
 */
export function proofOf(token: Buffer, nonce: string): string {
  return createHmac('sha256', token).update(`tabrika proof: ${nonce}`).digest('hex');
}
