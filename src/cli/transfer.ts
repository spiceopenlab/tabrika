// A paired agent's files across computers (0.15.0). `tabrika upload` sends each file to the person's relay, which keeps
// it in the pairing's own folder there, noted by the file's path on this computer, then has agent-browser put the files
// in the form by those same paths, which agent-browser finds here, and the relay gives the browser the saved copies in
// their place; `tabrika download` takes
// a finished download's bytes from the relay into the path the agent named. The same for a pairing on the person's
// computer and for one through the meeting point, whose tunnel carries both routes. Nothing here reads where the
// person's browser saved a file. A module of its own, so that tests import it: src/cli/main.ts runs the CLI as it loads.
import { createReadStream, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { type IncomingMessage, request } from 'node:http';
import { basename, dirname, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Download } from '../relay/browser.ts';
import { nameRefusal, UPLOAD_LIMITS } from '../relay/files.ts';
import { compare } from '../version/version.ts';
import { PAIRING_ENDED } from './tunnel.ts';

/** The first relay that takes a paired agent's files and gives it its downloads' bytes. */
export const FILES_SINCE = '0.15.0';

/** What the agent reads against a relay older than `FILES_SINCE`. */
export const OLD_RELAY = `tabrika: the person's Tabrika is older than ${FILES_SINCE}, which takes no file from a paired agent and gives none: ask the person to update Tabrika on their computer (tabrika update), then try again.`;

/** How long a transfer may pass without a byte before it is cut. */
const STALL_MS = 60_000;
/** The largest answer read from the relay beside a download's bytes. */
const MAX_ANSWER = 64 * 1024;

/** The relay as a paired agent's command reaches it on 127.0.0.1: the person's own, or this computer's tunnel to it. */
export interface TransferRelay {
  port: number;
  /** The pairing's token, or the tunnel's local one. */
  token: string;
  /** The relay's version from its status, when the command read it. */
  version?: string;
}

/** What the transfer runs and prints. */
export interface TransferIo {
  /** agent-browser (or Tabrika's own driver) with these arguments, in the agent's own session. */
  run(
    args: string[],
  ): { status: number; stdout: string; stderr: string } | Promise<{ status: number; stdout: string; stderr: string }>;
  out(line: string): void;
  err(line: string): void;
}

/** A path on another computer's shared folder: `\\host\share`, `//host/share`, and the `\\?\` and `\\.\` forms. */
const SHARE_PATH = /^[\\/]{2}/;

/** Why a file cannot be sent, said before anything is sent: a shared folder's path (read before the disk is asked, as
 * Windows would send the person's sign-in to its host), one that is not there, a folder, or one over the size cap. */
export function sendRefusal(file: string, maxBytes = UPLOAD_LIMITS.fileBytes): string | undefined {
  if (SHARE_PATH.test(file.trim()))
    return `tabrika: ${file} is on a shared folder of another computer: copy it here first`;
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return `tabrika: ${file} is not there`;
  if (stat.isDirectory()) return `tabrika: ${file} is a folder: name each file in it`;
  if (!stat.isFile()) return `tabrika: ${file} is not a file`;
  if (stat.size > maxBytes) {
    return `tabrika: ${file} is over ${Math.floor(maxBytes / (1024 * 1024))} MB, the most a paired agent sends at once`;
  }
  return undefined;
}

/** Whether the relay's version says it takes no file (an unknown or unreadable one says nothing: its routes answer). */
function tooOld(version: string | undefined): boolean {
  if (version === undefined || version === '') return false;
  try {
    return compare(version, FILES_SINCE) < 0;
  } catch {
    return false;
  }
}

/** `tabrika upload <selector> <file…>` for a paired agent: every file checked first, nothing sent while one is refused;
 * then each sent (`PUT /files/<agent>`) with its path on this computer, every symlink followed (`&from=`), and
 * agent-browser's `upload` given those same paths: they are files here, as agent-browser checks before it asks the
 * browser, and the relay puts the person's saved copy of each in their place. */
export async function upload(
  relay: TransferRelay,
  agent: string,
  args: readonly string[],
  io: TransferIo,
): Promise<number> {
  const [selector, ...files] = args;
  if (selector === undefined || files.length === 0) {
    io.err('usage: tabrika upload <selector> <file…>');
    return 2;
  }
  const sending: { file: string; from: string }[] = [];
  for (const file of files) {
    let refused = sendRefusal(file);
    let from = '';
    if (refused === undefined) {
      try {
        from = realpathSync(file);
        refused = sendRefusal(from); // a symlink to a shared folder's file, say
      } catch {
        refused = `tabrika: ${file} is not there`;
      }
    }
    if (refused !== undefined) {
      io.err(refused);
      return 2;
    }
    sending.push({ file, from });
  }
  if (tooOld(relay.version)) {
    io.err(OLD_RELAY);
    return 4;
  }
  for (const { file, from } of sending) {
    let answer: { status: number; body: Record<string, unknown> };
    try {
      answer = await send(relay, agent, basename(file), from);
    } catch (error) {
      io.err(`tabrika: sending ${file} broke off: ${(error as Error).message}`);
      return 4;
    }
    const { status, body } = answer;
    if ((status === 200 || status === 201) && typeof body.path === 'string') continue;
    const said = typeof body.error === 'string' ? body.error : undefined;
    if (status === 404) io.err(OLD_RELAY);
    else if (status === 410) io.err(said ?? PAIRING_ENDED);
    else io.err(said ?? `tabrika: the person's Tabrika did not keep ${file} (${status})`);
    return status === 404 ? 4 : status === 410 ? 3 : 6;
  }
  const result = await io.run(['upload', selector, ...sending.map(({ from }) => from)]);
  if (result.stdout !== '') io.out(result.stdout.replace(/\n$/, ''));
  if (result.stderr !== '') io.err(result.stderr.replace(/\n$/, ''));
  return result.status;
}

/** One file to the relay, read from `from`, its path here: its bytes streamed with their length, the token in a header;
 * the relay's answer. */
function send(
  relay: TransferRelay,
  agent: string,
  name: string,
  from: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const query = new URLSearchParams({ name, from });
  return new Promise((done, failed) => {
    const sent = request(
      {
        host: '127.0.0.1',
        port: relay.port,
        method: 'PUT',
        path: `/files/${agent}?${query}`,
        headers: {
          authorization: `Bearer ${relay.token}`,
          'content-type': 'application/octet-stream',
          'content-length': statSync(from).size,
        },
      },
      (response) => {
        answerOf(response).then((body) => done({ status: response.statusCode ?? 0, body }), failed);
      },
    );
    sent.setTimeout(STALL_MS, () => sent.destroy(new Error(`nothing moved for ${STALL_MS / 1000} s`)));
    sent.on('error', failed);
    pipeline(createReadStream(from), sent).catch(failed);
  });
}

/** An answer's JSON body, at most MAX_ANSWER bytes; empty when it is not JSON. */
async function answerOf(response: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += (chunk as Buffer).length;
    if (size > MAX_ANSWER) break;
    chunks.push(chunk as Buffer);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Where a download goes: the path the agent named, or, for a folder (or a path that ends in a separator), that folder
 * with the file's own name. */
export function downloadTarget(path: string, name: string, windows = process.platform === 'win32'): string {
  const target = resolve(path);
  const folder =
    (windows ? /[\\/]$/.test(path) : path.endsWith('/')) ||
    statSync(target, { throwIfNoEntry: false })?.isDirectory() === true;
  return folder ? resolve(target, name) : target;
}

/** A download's name as the page suggested it, made safe to save under: its last part, control characters replaced;
 * `download` when nothing is left. */
export function savedName(suggested: string): string {
  const name = (suggested.split(/[\\/]/).at(-1) ?? '').replace(/\p{Cc}/gu, '_').trim();
  // the page chose it: it is held to the names the relay takes for an upload, else it is `download`
  return nameRefusal(name) === undefined ? name : 'download';
}

/** `tabrika download` for a paired agent, once its download finished: its bytes from the relay
 * (`GET /downloads/<agent>/<id>`) into the path the agent named, never over a file that is there. */
export async function download(
  relay: TransferRelay,
  agent: string,
  found: Download,
  path: string,
  io: TransferIo,
): Promise<number> {
  if (tooOld(relay.version)) {
    io.err(OLD_RELAY);
    return 4;
  }
  const target = downloadTarget(path, savedName(found.suggestedFilename));
  // the target first, as the relay gives each download once: a path that cannot be written never spends its fetch
  let handle: FileHandle;
  try {
    mkdirSync(dirname(target), { recursive: true });
    // never over a file that is there: a page chooses what it downloads, and a misled agent's path could be any
    handle = await open(target, 'wx', 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    io.err(
      code === 'EEXIST'
        ? `tabrika: ${target} already exists: give a new path.`
        : `tabrika: cannot write ${target} (${code ?? (error as Error).message}): give another path.`,
    );
    return 6;
  }
  /** Removes the target made above, empty or holding part of the bytes. */
  const drop = async () => {
    await handle.close().catch(() => {});
    rmSync(target, { force: true });
  };
  let response: IncomingMessage;
  try {
    response = await fetchBytes(relay, `/downloads/${agent}/${encodeURIComponent(found.id)}`);
  } catch (error) {
    await drop();
    io.err(`tabrika: the download of ${found.url} did not reach you: ${(error as Error).message}`);
    return 4;
  }
  if (response.statusCode !== 200) {
    const answer = await answerOf(response).catch(() => ({}) as Record<string, unknown>);
    response.destroy();
    await drop();
    const error = typeof answer.error === 'string' ? answer.error : undefined;
    // a relay older than 0.15.0 has no such route: its answer names none of the download
    const old = response.statusCode === 404 && (error === undefined || error === 'not found');
    // 410 with `taken`: the relay gave this download in full already; without it, the pairing ended
    const ended = response.statusCode === 410 && answer.taken !== true;
    if (old) io.err(OLD_RELAY);
    else if (ended) io.err(error ?? PAIRING_ENDED);
    else io.err(error ?? `tabrika: the person's Tabrika did not give ${found.url} (${response.statusCode})`);
    return old ? 4 : ended ? 3 : 6;
  }
  try {
    await pipeline(response, handle.createWriteStream());
  } catch (error) {
    response.destroy();
    await drop();
    io.err(`tabrika: the download of ${found.url} broke off: ${(error as Error).message}`);
    return 4;
  }
  const bytes = statSync(target).size;
  const length = Number(response.headers['content-length']);
  if (Number.isInteger(length) && length !== bytes) {
    rmSync(target, { force: true });
    io.err(`tabrika: the download of ${found.url} broke off after ${bytes} of ${length} bytes.`);
    return 4;
  }
  io.out(`✓ Downloaded ${found.url} to ${target} (${bytes} bytes)`);
  return 0;
}

/** A GET to the relay with the token in a header: its answer, the bytes still to read. */
function fetchBytes(relay: TransferRelay, path: string): Promise<IncomingMessage> {
  return new Promise((done, failed) => {
    const asked = request(
      { host: '127.0.0.1', port: relay.port, path, headers: { authorization: `Bearer ${relay.token}` } },
      done,
    );
    asked.setTimeout(STALL_MS, () => asked.destroy(new Error(`nothing moved for ${STALL_MS / 1000} s`)));
    asked.on('error', failed);
    asked.end();
  });
}
