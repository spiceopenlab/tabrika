// Pairing, the agent's side. `tabrika pair <agent> --token-file <path>` asks the relay for a link, needing no
// relay token; the person opens the link in the browser profile the agent may use and clicks Allow; the pairing's
// token goes to the file, and TABRIKA_TOKEN_FILE=<path> then makes `tabrika` and `tabrika mcp` work with it alone.
// With --remote the agent is on another computer and pairs through the meeting point (src/cli/tunnel.ts); its token
// file holds its seat there, the pairing's key and, from 0.12.0, which agent key paired it (`keyRef`, src/cli/keys.ts),
// and is replaced only by a rename under a lock; `<path>.check` holds the code while the person types it (with a relay
// older than 0.12.0, the number they compare), and `<path>.steps` where the pairing is, for `tabrika pair next` and
// `tabrika pair typed` (src/cli/pair-steps.ts). A token file is the person's alone: mode 600 on macOS and Linux, an
// access list of the person and SYSTEM on Windows (./windows.ts).
import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { powershellQuoted, shellQuoted } from '../../installer/src/checks.ts';
import { type System, systemOf } from '../platform/system.ts';
import { meetingPointHost } from '../relay/config.ts';
import { GrantError, grantText, parseSites, SITES_REQUIRED, type Site, sitesText } from '../relay/grant.ts';
import { MAX_FOR_MS, parseDuration } from '../relay/pairing.ts';
import { isKeyRef, type KeyRef } from './keys.ts';
import { othersWhoCanRead, writeSecretFile } from './windows.ts';

/** A pairing's token file, mode 600, written once by `tabrika pair`. */
export interface TokenFile {
  v: 1;
  /** The relay on this computer: `http://127.0.0.1:<port>`. */
  relay: string;
  pairing: string;
  token: string;
  agent: string;
}

export interface Paired extends TokenFile {
  port: number;
}

/** A remote pairing's token file, mode 600: written by `tabrika pair --remote` before the room exists, then replaced
 * (by rename, under `<path>.lock`) when the first handshake gives the key and when the seat's secret changes. */
export interface RemoteTokenFile {
  v: 1;
  /** The meeting point's host name. */
  remote: string;
  pairing: string;
  /** The agent's seat secret at the meeting point: the first one until both seats re-registered, then K's. */
  agentSeat: string;
  agent: string;
  /** K, base64url, once the first handshake is done. */
  key?: string;
  /** The agent key that paired it (0.12.0): its file or its signer, which `tabrika tunnel` signs every connection
   * with; and that key's fingerprint, which every connection must show. Neither for a pairing made with no key proof. */
  keyRef?: KeyRef;
  agentKey?: string;
}

/** How a command uses a token file: by an option, as a variable set before a command is an error in PowerShell, with the
 * path quoted as this computer's terminal reads it. */
export function runWith(tokenFile: string, system: System = systemOf()): string {
  const windows = system === 'win32';
  const path = windows ? powershellQuoted(tokenFile) : shellQuoted(tokenFile);
  return `${windows ? 'In PowerShell, run it' : 'Run it'} with \`tabrika --token-file ${path} <command>\`, or with the variable TABRIKA_TOKEN_FILE set to that path.`;
}

/** Either kind of token file, as `readTokenFile` gives it. */
export type AnyTokenFile = Paired | RemoteTokenFile;

export const isRemote = (file: AnyTokenFile): file is RemoteTokenFile => 'remote' in file;

const AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const PAIRING_ID = /^[A-Za-z0-9_-]{22}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
/** A DNS name with at least one dot, its last label not a number: never an address. */
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

/** The token file at `path`, checked; throws a message for the person when it is not one. On Windows, whose modes say
 * nothing, its access list must let no one but the person, SYSTEM and Administrators in. */
export function readTokenFile(path: string, system: System = systemOf()): AnyTokenFile {
  let file: Partial<TokenFile> & Partial<RemoteTokenFile>;
  const mode = statSync(path, { throwIfNoEntry: false })?.mode;
  if (system === 'win32') {
    const others = mode === undefined ? undefined : othersWhoCanRead(path);
    if (others !== undefined)
      throw new Error(`tabrika: ${path} is readable by others (${others}): ask for a new pairing`);
  } else if (mode !== undefined && (mode & 0o077) !== 0) {
    throw new Error(`tabrika: ${path} is readable by others: chmod 600 it, or ask for a new pairing`);
  }
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as typeof file;
  } catch (error) {
    // what is wrong with its text is said without the text, which holds the pairing's secrets
    const why = error instanceof SyntaxError ? 'it is not JSON' : (error as Error).message;
    throw new Error(`tabrika: cannot read the token file ${path}: ${why}`);
  }
  if (typeof file !== 'object' || file === null) throw new Error(`tabrika: ${path} is not a Tabrika token file`);
  if ('remote' in file) return remoteFile(path, file);
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(file.relay ?? '')?.[1]);
  const valid =
    file.v === 1 &&
    Number.isInteger(port) &&
    port > 0 &&
    port < 65_536 &&
    /^[A-Za-z0-9_-]{22}$/.test(file.pairing ?? '') &&
    /^[A-Za-z0-9_-]{43}$/.test(file.token ?? '') &&
    AGENT_NAME.test(file.agent ?? '');
  if (!valid) throw new Error(`tabrika: ${path} is not a Tabrika token file`);
  return { ...(file as TokenFile), port };
}

/** A remote token file's fields, each checked, and nothing else. */
function remoteFile(path: string, file: Partial<RemoteTokenFile> & Partial<TokenFile>): RemoteTokenFile {
  const valid =
    file.v === 1 &&
    typeof file.remote === 'string' &&
    HOST_NAME.test(file.remote) &&
    PAIRING_ID.test(file.pairing ?? '') &&
    SECRET.test(file.agentSeat ?? '') &&
    AGENT_NAME.test(file.agent ?? '') &&
    (file.key === undefined || SECRET.test(file.key)) &&
    (file.keyRef === undefined) === (file.agentKey === undefined) &&
    (file.keyRef === undefined || isKeyRef(file.keyRef)) &&
    (file.agentKey === undefined || SECRET.test(file.agentKey)) &&
    file.relay === undefined &&
    file.token === undefined;
  if (!valid) throw new Error(`tabrika: ${path} is not a Tabrika token file`);
  return remoteFields(file as RemoteTokenFile);
}

const remoteFields = ({
  v,
  remote,
  pairing,
  agentSeat,
  agent,
  key,
  keyRef,
  agentKey,
}: RemoteTokenFile): RemoteTokenFile => ({
  v,
  remote,
  pairing,
  agentSeat,
  agent,
  ...(key === undefined ? {} : { key }),
  ...(keyRef === undefined ? {} : { keyRef: 'file' in keyRef ? { file: keyRef.file } : { signer: keyRef.signer } }),
  ...(agentKey === undefined ? {} : { agentKey }),
});

/** Whether the token file at `path` names this pairing: a run's file, not one a new run with the same path wrote. */
export function holdsPairing(path: string, pairing: string): boolean {
  try {
    const file = JSON.parse(readFileSync(path, 'utf8')) as { pairing?: unknown } | null;
    return file?.pairing === pairing;
  } catch {
    return false;
  }
}

const fileText = (file: RemoteTokenFile): string => `${JSON.stringify(remoteFields(file))}\n`;

/** Writes a new remote token file, the person's alone; throws (EEXIST) when anything is at the path already. */
export function writeNewTokenFile(path: string, file: RemoteTokenFile): void {
  writeSecretFile(path, fileText(file));
}

/** How long a replacement waits for another's lock, and how old a lock may be before it is taken over (a tabrika that
 * stopped while holding it). */
export const LOCK_WAIT_MS = 5000;
export const LOCK_STALE_MS = 30_000;

/** Replaces a remote token file with `change(current)`: under `<path>.lock` (made with wx), by writing
 * `<path>.<pid>.tmp` (mode 600) beside it and renaming it over the file, so a reader sees the old file or the new one,
 * never half of one. Two replacements of one file run one after the other, each on the other's result. */
export async function updateTokenFile(
  path: string,
  change: (file: RemoteTokenFile) => RemoteTokenFile,
): Promise<RemoteTokenFile> {
  const lock = `${path}.lock`;
  const giveUpAt = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      // A lock older than this was left by a tabrika that stopped: take it over.
      if (since !== undefined && Date.now() - since > LOCK_STALE_MS) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > giveUpAt) throw new Error(`tabrika: ${path} stayed locked by another tabrika; try again`);
      await new Promise((done) => setTimeout(done, 25));
    }
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    const current = readTokenFile(path);
    if (!isRemote(current)) throw new Error(`tabrika: ${path} is not a remote pairing's token file`);
    const next = remoteFields(change(current));
    if (systemOf() === 'win32') {
      // drafted in Tabrika's own folder and moved over the file from there, never written beside it
      writeSecretFile(path, fileText(next), { replace: true });
      return next;
    }
    rmSync(tmp, { force: true });
    writeFileSync(tmp, fileText(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
    return next;
  } finally {
    rmSync(tmp, { force: true });
    rmSync(lock, { force: true });
  }
}

export interface PairOptions {
  agent: string;
  forMs?: number;
  expect?: string;
  tokenFile: string;
  /** The agent is on another computer: pair through the browser owner's meeting point at this host
   * (src/cli/tunnel.ts). */
  remote?: string;
  /** The sites it asks for (0.11.0), cleaned and sorted by host, each Read or Write (grant.ts). */
  sites?: Site[];
  /** What the cleaning changed, as the lines the CLI prints before it asks. */
  notes?: string[];
  /** The agent's key for a remote pairing (0.12.0): a key file, or a key signer's socket; neither, the default key
   * file in $TABRIKA_HOME (src/cli/keys.ts). */
  key?: string;
  keySigner?: string;
  /** Skip the code for a browser known on both sides (0.12.0, off by default): without it the agent asks for the code
   * at every pairing. */
  skipKnownCode?: boolean;
  /** Refuse a person's Tabrika that does not run the key proof (0.12.0, off by default): without it a relay older than
   * 0.12.0 pairs as before, with the number and no key. */
  requireKeys?: boolean;
}

export const PAIR_USAGE =
  'usage: tabrika pair <agent> [--read <site,…>] [--write <site,…>] [--for <1h|90m|2d>] [--expect <browser name>] --token-file <path>, or tabrika pair <agent> --remote <meeting point> [--read <site,…>] [--write <site,…>] [--for <1h|90m|2d>] [--key <file> | --key-signer <socket>] [--skip-known-code] [--require-keys] --token-file <path>';

/** The words after `pair` that are commands of their own (src/cli/pair-steps.ts), so no agent has one as its name. */
const PAIR_STEPS: readonly string[] = ['next', 'typed'];

/** Whether the word after `pair` is one of its own commands, not an agent's name. */
export const isPairStep = (word: string | undefined): boolean => word !== undefined && PAIR_STEPS.includes(word);

/** How `tabrika pair` reads its options. */
export interface PairArgsOptions {
  /** Whether it needs sites (grant.ts `SITES_REQUIRED` by default; tests set it). */
  sitesRequired?: boolean;
}

/** `--remote` with no address: Tabrika names no meeting point of its own. */
export const REMOTE_NEEDS_HOST =
  "tabrika: --remote needs the browser owner's meeting point, e.g. --remote pair.example.com. To deploy your own: https://github.com/spiceopenlab/tabrika#a-meeting-point-of-your-own";

/** Whether a pairing may last this long: whole seconds, from 1 minute to 7 days. */
export const validLength = (forMs: number): boolean =>
  Number.isInteger(forMs) && forMs % 1000 === 0 && forMs >= 60_000 && forMs <= MAX_FOR_MS;

/** The options of `tabrika pair`, or the message that says what is wrong with them. `--remote` takes the meeting
 * point's address, or TABRIKA_MEETING_POINT when no address follows it. `--read` and `--write` take sites, each a
 * comma list and each given as often as needed. */
export function parsePairArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  { sitesRequired = SITES_REQUIRED }: PairArgsOptions = {},
): PairOptions | string {
  let agent: string | undefined;
  const options: Partial<PairOptions> = {};
  const read: string[] = [];
  const write: string[] = [];
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    const value = args[at + 1];
    if (arg === '--remote') {
      // a host has a dot, an agent's name never has: `pair --remote my-agent …` names the agent, the host from the env
      if (value !== undefined && !value.startsWith('-') && value.includes('.')) {
        options.remote = value;
        at++;
      } else options.remote = env.TABRIKA_MEETING_POINT ?? '';
    } else if (arg === '--skip-known-code') {
      options.skipKnownCode = true;
    } else if (arg === '--require-keys') {
      options.requireKeys = true;
    } else if (
      arg === '--for' ||
      arg === '--expect' ||
      arg === '--token-file' ||
      arg === '--read' ||
      arg === '--write' ||
      arg === '--key' ||
      arg === '--key-signer'
    ) {
      if (value === undefined || value.startsWith('--')) return `tabrika: ${arg} needs a value. ${PAIR_USAGE}`;
      at++;
      if (arg === '--token-file') options.tokenFile = value;
      else if (arg === '--key') options.key = value;
      else if (arg === '--key-signer') options.keySigner = value;
      else if (arg === '--read') read.push(value);
      else if (arg === '--write') write.push(value);
      else if (arg === '--expect') options.expect = value;
      else {
        const forMs = parseDuration(value);
        if (forMs === undefined) return `tabrika: --for takes a duration such as 8h, 90m or 2d. ${PAIR_USAGE}`;
        options.forMs = forMs;
      }
    } else if (arg.startsWith('-') || agent !== undefined)
      return `tabrika: ${arg} is not an option of pair. ${PAIR_USAGE}`;
    else agent = arg;
  }
  if (agent === undefined || !AGENT_NAME.test(agent))
    return `tabrika: name the agent (letters, digits, - and _). ${PAIR_USAGE}`;
  if (isPairStep(agent)) return `tabrika: ${agent} is a command of pair: give the agent another name. ${PAIR_USAGE}`;
  if (options.tokenFile === undefined) return `tabrika: say where the token goes with --token-file. ${PAIR_USAGE}`;
  if (options.forMs !== undefined && options.forMs > MAX_FOR_MS) return 'tabrika: at most 7 days';
  if (read.length > 0 || write.length > 0) {
    const notes: string[] = [];
    try {
      options.sites = parseSites(read, write, notes);
    } catch (error) {
      if (error instanceof GrantError) return error.message;
      throw error;
    }
    // `--read ,` names no site: never an every-site ask.
    if (options.sites.length === 0) return `tabrika: name the sites ${agent} needs: --read <site> or --write <site>`;
    options.notes = notes;
  }
  if (options.sites === undefined && sitesRequired) {
    return `tabrika: name the sites ${agent} needs: --read <site> or --write <site>`;
  }
  if (options.remote !== undefined) {
    if (options.remote === '') return REMOTE_NEEDS_HOST;
    const host = meetingPointHost(options.remote);
    if (host === undefined) {
      return `tabrika: ${options.remote} is not a meeting point's address: a host name such as pair.example.com, with no https:// and no path`;
    }
    options.remote = host;
  }
  const keyed =
    options.key !== undefined ||
    options.keySigner !== undefined ||
    options.skipKnownCode === true ||
    options.requireKeys === true;
  if (options.remote === undefined && keyed) {
    return `tabrika: --key, --key-signer, --skip-known-code and --require-keys are for a remote pairing (--remote). ${PAIR_USAGE}`;
  }
  if (options.key !== undefined && options.keySigner !== undefined) {
    return `tabrika: --key or --key-signer, not both. ${PAIR_USAGE}`;
  }
  if (options.remote !== undefined && options.expect !== undefined) {
    return 'tabrika: --expect is for a pairing on this computer: a remote browser names itself, and the person types the code this command prints instead.';
  }
  if (options.remote !== undefined && options.forMs !== undefined && !validLength(options.forMs)) {
    return `tabrika: a pairing lasts from 1 minute to 7 days. ${PAIR_USAGE}`;
  }
  return { ...options, agent, tokenFile: options.tokenFile };
}

/** Why the token file cannot be written there, or undefined: the file must not exist yet, not even as a link. */
export function tokenFileProblem(path: string): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
    return `tabrika: ${path} already exists: pick a new path, or remove the old token file first`;
  }
  if (!lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory()) {
    return `tabrika: the folder of ${path} does not exist`;
  }
  return undefined;
}

export interface PairIo {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** What the agent reads: the link and the outcome. */
  out: (line: string) => void;
  /** Why it failed. */
  err: (line: string) => void;
}

/** How often the asker reads its pairing's state. */
export const READ_EVERY_MS = 2000;

interface Asked {
  id: string;
  link: string;
  claim: string;
  codeUntil: string;
  /** The sites as the relay holds them (0.11.0); none from an older relay. */
  sites?: Site[];
}

interface State {
  state: 'waiting' | 'allowed' | 'refused' | 'expired' | 'ended';
  browser?: string;
  until?: string;
  token?: string;
  why?: string;
  /** The sites the person kept, once allowed (0.11.0). */
  sites?: Site[];
}

/** What `tabrika pair` says when this computer's relay does not echo the sites it asked for: it is older than 0.11.0. */
export const relayTooOld = (agent: string): string =>
  `tabrika: this computer's Tabrika is older than 0.11.0 and cannot hold ${agent} to its sites: run tabrika update`;

/** `tabrika pair`: the exit status, 0 once the token file is written. */
export async function pair(options: PairOptions, port: number, io: PairIo): Promise<number> {
  const problem = tokenFileProblem(options.tokenFile);
  if (problem !== undefined) return failed(io, 2, problem);
  for (const note of options.notes ?? []) io.out(note);
  const base = `http://127.0.0.1:${port}`;
  let asked: Asked;
  try {
    const response = await io.fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: options.agent,
        ...(options.sites === undefined ? {} : { sites: options.sites }),
        ...(options.forMs === undefined ? {} : { forMs: options.forMs }),
        ...(options.expect === undefined ? {} : { expect: options.expect }),
      }),
      signal: AbortSignal.timeout(5000),
    });
    const body = (await response.json().catch(() => ({}))) as Partial<Asked> & { error?: string };
    if (response.status !== 201) return failed(io, 3, body.error ?? `tabrika: the relay refused (${response.status})`);
    asked = body as Asked;
  } catch {
    const computer = systemOf() === 'win32' ? 'PC' : 'Mac';
    return failed(io, 4, `tabrika: the relay does not answer on port ${port}. Is Tabrika running on this ${computer}?`);
  }
  // A relay that does not echo the sites would pair every site: the link is never given, and nobody can answer it (it
  // lapses in 10 minutes, as a link of an interrupted ask does).
  if (options.sites !== undefined) {
    if (!Array.isArray(asked.sites)) return failed(io, 1, relayTooOld(options.agent));
    if (sitesText(asked.sites) !== sitesText(options.sites)) {
      return failed(
        io,
        1,
        `tabrika: this computer's Tabrika did not take the sites ${options.agent} asked for; no link was given: run tabrika update, then ask again`,
      );
    }
  }
  io.out(
    `Open this link in the browser profile ${options.agent} may use, and click Allow there. It works once, for 10 minutes:`,
  );
  io.out(asked.link);
  const claim = { authorization: `Claim ${asked.claim}` };
  const giveUpAt = Date.parse(asked.codeUntil) + 30_000;
  for (;;) {
    await io.sleep(READ_EVERY_MS);
    let state: State;
    try {
      const response = await io.fetch(`${base}/pair/${asked.id}/state`, {
        headers: claim,
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return failed(io, 3, 'tabrika: the relay no longer knows this pairing (it may have restarted)');
      state = (await response.json()) as State;
    } catch {
      if (io.now() > giveUpAt) return failed(io, 4, 'tabrika: the relay stopped answering; no pairing was made');
      continue; // the relay restarts: read again
    }
    if (state.state === 'waiting') {
      if (io.now() > giveUpAt) return failed(io, 3, 'tabrika: nobody answered the link in 10 minutes');
      continue;
    }
    if (state.state === 'allowed' && state.token !== undefined) {
      return keep(options, asked, state, base, claim, io);
    }
    if (state.state === 'expired') return failed(io, 3, 'tabrika: nobody answered the link in 10 minutes');
    if (state.state === 'refused') return failed(io, 3, `tabrika: the person refused ${options.agent}'s pairing`);
    return failed(io, 3, `tabrika: the pairing ended: ${state.why ?? 'without a reason'}`);
  }
}

/** Writes the token file, then tells the relay the token is taken; a relay that never hears it ends the pairing. */
async function keep(
  options: PairOptions,
  asked: Asked,
  state: State,
  base: string,
  claim: Record<string, string>,
  io: PairIo,
): Promise<number> {
  const file: TokenFile = { v: 1, relay: base, pairing: asked.id, token: state.token ?? '', agent: options.agent };
  try {
    writeSecretFile(options.tokenFile, `${JSON.stringify(file)}\n`);
  } catch (error) {
    return failed(io, 2, `tabrika: cannot write ${options.tokenFile}: ${(error as Error).message}; nothing kept`);
  }
  for (let tries = 0; tries < 5; tries++) {
    try {
      const response = await io.fetch(`${base}/pair/${asked.id}/ack`, {
        method: 'POST',
        headers: claim,
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        if (options.sites !== undefined && Array.isArray(state.sites) && state.until !== undefined) {
          io.out(`tabrika: ${options.agent} is paired with ${state.browser ?? 'the browser'}.`);
          io.out(grantText(state.sites, state.until));
        } else {
          io.out(
            `tabrika: ${options.agent} can use ${state.browser ?? 'the browser'} until ${state.until ?? 'its end'}.`,
          );
        }
        io.out(runWith(options.tokenFile));
        return 0;
      }
      break;
    } catch {
      await io.sleep(1000);
    }
  }
  rmSync(options.tokenFile, { force: true });
  return failed(io, 4, 'tabrika: the relay did not take the token back in time; the pairing ends by itself');
}

function failed(io: PairIo, status: number, message: string): number {
  io.err(message);
  return status;
}
