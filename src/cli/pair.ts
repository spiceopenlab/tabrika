// Pairing, the agent's side (ws#14736). `tabrika pair <agent> --token-file <path>` asks the relay for a link, needing no
// relay token; the person opens the link in the browser profile the agent may use and clicks Allow; the pairing's
// token goes to the file, and TABRIKA_TOKEN_FILE=<path> then makes `tabrika` and `tabrika mcp` work with it alone.
import { lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseDuration } from '../relay/pairing.ts';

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

const AGENT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** The token file at `path`, checked; throws a message for the person when it is not one. */
export function readTokenFile(path: string): Paired {
  let file: Partial<TokenFile>;
  const mode = statSync(path, { throwIfNoEntry: false })?.mode;
  if (mode !== undefined && (mode & 0o077) !== 0) {
    throw new Error(`tabrika: ${path} is readable by others: chmod 600 it, or ask for a new pairing`);
  }
  try {
    file = JSON.parse(readFileSync(path, 'utf8')) as Partial<TokenFile>;
  } catch (error) {
    throw new Error(`tabrika: cannot read the token file ${path}: ${(error as Error).message}`);
  }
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

export interface PairOptions {
  agent: string;
  forMs?: number;
  expect?: string;
  tokenFile: string;
}

export const PAIR_USAGE =
  'usage: tabrika pair <agent> [--for <8h|90m|2d>] [--expect <browser name>] --token-file <path>';

/** The options of `tabrika pair`, or the message that says what is wrong with them. */
export function parsePairArgs(args: readonly string[]): PairOptions | string {
  let agent: string | undefined;
  const options: Partial<PairOptions> = {};
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    const value = args[at + 1];
    if (arg === '--for' || arg === '--expect' || arg === '--token-file') {
      if (value === undefined || value.startsWith('--')) return `tabrika: ${arg} needs a value. ${PAIR_USAGE}`;
      at++;
      if (arg === '--token-file') options.tokenFile = value;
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
  if (options.tokenFile === undefined) return `tabrika: say where the token goes with --token-file. ${PAIR_USAGE}`;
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
}

interface State {
  state: 'waiting' | 'allowed' | 'refused' | 'expired' | 'ended';
  browser?: string;
  until?: string;
  token?: string;
  why?: string;
}

/** `tabrika pair`: the exit status, 0 once the token file is written. */
export async function pair(options: PairOptions, port: number, io: PairIo): Promise<number> {
  const problem = tokenFileProblem(options.tokenFile);
  if (problem !== undefined) return failed(io, 2, problem);
  const base = `http://127.0.0.1:${port}`;
  let asked: Asked;
  try {
    const response = await io.fetch(`${base}/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: options.agent,
        ...(options.forMs === undefined ? {} : { forMs: options.forMs }),
        ...(options.expect === undefined ? {} : { expect: options.expect }),
      }),
      signal: AbortSignal.timeout(5000),
    });
    const body = (await response.json().catch(() => ({}))) as Partial<Asked> & { error?: string };
    if (response.status !== 201) return failed(io, 3, body.error ?? `tabrika: the relay refused (${response.status})`);
    asked = body as Asked;
  } catch {
    return failed(io, 4, `tabrika: the relay does not answer on port ${port}. Is Tabrika running on this Mac?`);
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
    writeFileSync(options.tokenFile, `${JSON.stringify(file)}\n`, { mode: 0o600, flag: 'wx' });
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
        io.out(
          `tabrika: ${options.agent} can use ${state.browser ?? 'the browser'} until ${state.until ?? 'its end'}.`,
        );
        io.out(`Run it with TABRIKA_TOKEN_FILE=${options.tokenFile}`);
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
