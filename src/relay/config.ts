// Where Tabrika keeps its files, the port agents connect to, and the token they must present. The relay, the CLI and
// the native host all read it the same way.
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Config {
  /** Private to this user (mode 700): the token, the port, and the socket the extension's host connects to. */
  home: string;
  socketPath: string;
  /** Agents connect to 127.0.0.1 on this port. */
  port: number;
  token: Buffer;
}

export const DEFAULT_PORT = 9339;

/** A config Tabrika cannot run with: a file the person can fix, so its message is said alone, as one line. */
export class ConfigError extends Error {}

export function homeOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.TABRIKA_HOME || join(homedir(), '.tabrika');
}

/** The port: TABRIKA_PORT, else the one `pnpm run setup` saved, else 9339. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = homeOf(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const port = Number(env.TABRIKA_PORT || readText(join(home, 'port')) || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new ConfigError(`tabrika: not a port: ${port}`);
  return { home, socketPath: join(home, 'relay.sock'), port, token: Buffer.from(readToken(join(home, 'token'))) };
}

/** The config, or its one line on stderr and exit 1 when it is not valid: for the relay, setup and the CLI, whose
 * person fixes the file and needs no stack to do it. */
export function configOrExit(env: NodeJS.ProcessEnv = process.env): Config {
  try {
    return loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
}

/** The config, or undefined when it is not valid: for `tabrika uninstall`, which must still run past a bad token. */
export function configIfValid(env: NodeJS.ProcessEnv = process.env): Config | undefined {
  try {
    return loadConfig(env);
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
 * the token, so a program that took the relay's port gets nothing.
 */
export function proofOf(token: Buffer, nonce: string): string {
  return createHmac('sha256', token).update(nonce).digest('hex');
}
