// The files the commands write and read, all alike: a path as the caller gave it, from the caller's folder; one the
// driver names itself, in agent-browser's own folder, which only the person may read; one that holds sign-ins or what
// was sent with them, for the person alone wherever it goes; what the system says when a file cannot be written, in
// agent-browser's words; and the bytes the browser hands over a piece at a time (`IO.read`).
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { type System, systemOf } from '../platform/system.ts';
import { Failure } from './output.ts';
import type { Tab } from './types.ts';

/** A file error in the words agent-browser's system gives it. */
export function fileError(error: unknown): string {
  const { code, message } = error as NodeJS.ErrnoException;
  const known: Readonly<Record<string, string>> = {
    ENOENT: 'No such file or directory (os error 2)',
    EACCES: 'Permission denied (os error 13)',
    EPERM: 'Operation not permitted (os error 1)',
    EEXIST: 'File exists (os error 17)',
    ENOTDIR: 'Not a directory (os error 20)',
    EISDIR: 'Is a directory (os error 21)',
    ENOSPC: 'No space left on device (os error 28)',
    EROFS: 'Read-only file system (os error 30)',
  };
  return (code !== undefined ? known[code] : undefined) ?? message;
}

/** A path on another computer's shared folder: `\\host\share`, `//host/share`, and the `\\?\` and `\\.\` forms. */
const SHARE_PATH = /^[\\/]{2}/;

/** Refuses a path on another computer's shared folder before the disk is asked anything of it: Windows would send the
 * person's sign-in to that computer, which an agent may have been told to name (cli/transfer.ts holds the same). */
export function onThisComputer(path: string): string {
  if (SHARE_PATH.test(path.trim())) throw new Failure(`${path} is on a shared folder of another computer`);
  return path;
}

/** A path a command was given, from the caller's folder; never one on another computer. */
export function pathFrom(cwd: string, said: string): string {
  onThisComputer(said);
  return isAbsolute(said) ? said : resolvePath(cwd, said);
}

/** A path as the system takes it: an empty one names no file, never the caller's folder. */
function named(cwd: string, said: string): string {
  if (said === '') throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
  return pathFrom(cwd, said);
}

/** Where a file goes when the caller names none: a folder of agent-browser's (`kind`), named by the time. */
export function defaultFile(kind: string, name: string, extension: string, now = Date.now(), home = homedir()): string {
  return join(home, '.agent-browser', 'tmp', kind, `${name}-${now}.${extension}`);
}

/** How a secret's file is written on Windows, where a mode hides nothing: `windows.writeSecretFile`. */
type WindowsWriter = (path: string, text: string, options: { replace: boolean }) => void;

/** Writes a file of text that holds a secret (a sign-in, a request's headers), over any file already there, so that
 * only the person may read it. The text goes in a new file beside it, private from its first byte, which then takes the
 * name: an older file's wider mode is not kept, a link at the name is replaced and never followed, and nobody finds the
 * file half written. On Windows the file gets a list of its own, and must be in the person's own folders. `path` is a
 * whole one (`pathFrom`). */
export async function writeSecret(
  path: string,
  text: string | Buffer,
  { system = systemOf(), windows }: { system?: System; windows?: WindowsWriter } = {},
): Promise<void> {
  if (system === 'win32') {
    const write = windows ?? (await import('../cli/windows.ts')).writeSecretFile;
    write(path, typeof text === 'string' ? text : text.toString('utf8'), { replace: true });
    return;
  }
  const draft = join(dirname(path), `.tabrika-${randomBytes(9).toString('hex')}.tmp`);
  const file = await open(draft, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    await rename(draft, path);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
}

/** Writes a file: where the caller said (`cwd`), over one already there as agent-browser does; or, for a path the
 * driver named itself (`own`), in a folder it makes, which only the person may open. `secret`: only the person may read
 * it, wherever it goes, and it is a text (`writeSecret`). */
export async function save(
  said: string,
  bytes: Uint8Array | string,
  { cwd, own = false, secret = false }: { cwd: string; own?: boolean; secret?: boolean },
): Promise<void> {
  const file = named(cwd, said);
  if (own) await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  if (secret) await writeSecret(file, typeof bytes === 'string' ? bytes : Buffer.from(bytes));
  else await writeFile(file, bytes, own ? { mode: 0o600 } : {});
}

/** Reads a file the caller named. */
export const load = async (said: string, cwd: string): Promise<Buffer> => readFile(named(cwd, said));

/** How much of a stream the browser gives at a time: well under the megabyte a message to the relay may hold, as the
 * bytes grow by a third in base64 and a text by its escapes. */
const PIECE = 256 * 1024;
/** How long one piece may take. */
const PIECE_MS = 30_000;

/** Reads a stream the browser made (a PDF, a trace) to its end, and lets it go. */
export async function streamed(tab: Tab, handle: string): Promise<Buffer> {
  const pieces: Buffer[] = [];
  try {
    for (;;) {
      const { data, base64Encoded, eof } = (await tab.send('IO.read', { handle, size: PIECE }, PIECE_MS)) as {
        data?: string;
        base64Encoded?: boolean;
        eof?: boolean;
      };
      if (data !== undefined && data !== '') pieces.push(Buffer.from(data, base64Encoded === true ? 'base64' : 'utf8'));
      if (eof === true) return Buffer.concat(pieces);
    }
  } finally {
    await tab.send('IO.close', { handle }).catch(() => {});
  }
}
