// A pairing's files on the person's computer (0.15.0). The files its agent sends with `tabrika upload` are saved in the
// pairing's own folder, `<Tabrika's folder>/uploads/<pairing id>/`, one new folder each, under caps per file, per pairing
// and on the disk's free space, each noted by the path it was sent from on the agent's computer. Its
// `DOM.setFileInputFiles` names its own files by those paths, and the browser gets the saved copies in their place
// (agent.ts); a path that is neither is refused (grant.ts). The folder goes when the pairing ends, or at the relay's
// start for a pairing it no longer holds. A download's bytes reach the agent from a regular file only, never through a
// symlink.
import { randomBytes } from 'node:crypto';
import { chmodSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { type FileHandle, open, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { isAbsolute, join, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { log } from './log.ts';

const MB = 1024 * 1024;

/** What one pairing may send, and how long a body may wait between two chunks. */
export interface UploadLimits {
  /** The largest file. */
  fileBytes: number;
  /** The most bytes a pairing's files hold in all. */
  pairingBytes: number;
  /** The most files a pairing sends. */
  pairingFiles: number;
  /** The free space an upload always leaves on the disk. */
  freeBytes: number;
  /** How long an upload's body may send nothing before it is cut and its partial file deleted, and a download's bytes
   * may wait for the agent to read them before it is cut; an upload also has this long beyond its time at the slowest
   * pace (`SLOWEST_BYTES_PER_SECOND`). */
  stallMs: number;
}

/** 100 MB a file, 500 MB and 100 files a pairing, 1 GB kept free, 60 s without a byte. */
export const UPLOAD_LIMITS: UploadLimits = {
  fileBytes: 100 * MB,
  pairingBytes: 500 * MB,
  pairingFiles: 100,
  freeBytes: 1024 * MB,
  stallMs: 60_000,
};

/** The longest file name, in characters, and in bytes as a disk writes it. */
const MAX_NAME_CHARS = 200;
const MAX_NAME_BYTES = 255;
/** The longest path a file is sent from, in characters. */
const MAX_FROM_CHARS = 1024;
/** An absolute path, in the form of either system, as the agent's computer may be either: `/home/a/report.pdf` or
 * `C:\Users\a\report.pdf` (`C:/…` too). A shared folder's path (`//host/share`, `\\host\share`) is not one. */
const ABSOLUTE_PATH = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/;
/** Windows' own device names, with or without an extension and spaces before it (`CON`, `nul.txt`, `CON .txt`, `COM1`,
 * `LPT9.log`, `CONIN$`). */
const RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\..*)?$/i;
/** The slowest pace an upload may keep: past its size at this pace and `stallMs` more, it is cut, so that a body sent a
 * byte at a time never holds its place for long. */
const SLOWEST_BYTES_PER_SECOND = 64 * 1024;
/** The downloads one pairing (or one agent with the relay token) may take at once. */
export const DOWNLOADS_AT_ONCE = 4;
/** How often, in bytes written, an upload reads the disk's free space again. */
const FREE_EVERY_BYTES = MB;
/** How much more of a body refused partway (a cap) is read and dropped so that its answer reaches the agent; past it the
 * connection is cut. */
const DROP_AT_MOST_BYTES = MB;

/** What an upload whose pairing ended, or a fetch of one's download, answers. */
const ENDED_TEXT = 'tabrika: the pairing ended before the file was saved';
/** The most downloads remembered as given in full (the oldest forgotten first). */
const TAKEN_AT_MOST = 4096;

/** A size as a cap is said: in MB from 1 MB, else in bytes (a test's small caps). */
const sizeText = (bytes: number): string => (bytes >= MB ? `${Math.floor(bytes / MB)} MB` : `${bytes} bytes`);

/** The folder that holds every pairing's uploads. */
export const uploadsRoot = (home: string): string => join(home, 'uploads');

/** A pairing's upload folder; throws on an id that is not one (a pairing id is 22 base64url characters). */
export function uploadFolder(home: string, pairing: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(pairing)) throw new Error('not a pairing id');
  return join(uploadsRoot(home), pairing);
}

/** Why a file name (already decoded from the address) is refused, as the agent reads it; undefined when it is taken. */
export function nameRefusal(name: string | null): string | undefined {
  const refused = (why: string) => `tabrika: the file name ${why}; rename the file and send it again`;
  if (name === null || name === '') return 'tabrika: name the file: PUT /files/<agent>?name=<file name>';
  if (/[/\\:]/.test(name)) return refused('holds a /, \\ or :');
  if (/\p{Cc}/u.test(name)) return refused('holds a control character');
  if (name.includes('..')) return refused('holds ..');
  if (/[. ]$/.test(name)) return refused('ends in a dot or a space');
  if (RESERVED_NAME.test(name)) return refused("is one of Windows' own device names (CON, PRN, AUX, NUL, COM, LPT)");
  if ([...name].length > MAX_NAME_CHARS) return refused(`is longer than ${MAX_NAME_CHARS} characters`);
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) return refused(`is longer than a disk takes (${MAX_NAME_BYTES} bytes)`);
  return undefined;
}

/** Why the path a file is sent from on the agent's computer (`from=`) is refused; undefined when it is taken, or not
 * given (the agent then names the saved path itself). */
export function fromRefusal(from: string | null): string | undefined {
  if (from === null) return undefined;
  if (ABSOLUTE_PATH.test(from) && [...from].length <= MAX_FROM_CHARS && !/\p{Cc}/u.test(from)) return undefined;
  return `tabrika: from= is the file's path on the agent's computer: an absolute path (/… or C:\\…) of at most ${MAX_FROM_CHARS} characters, with no control character`;
}

/** `DOM.setFileInputFiles`'s `files` with the saved path of each file the pairing sent in place of the path it was sent
 * from (`saved`); any other path stays as it is, for the upload rule (`onlySentFiles`) to judge. */
export function withSavedPaths(files: unknown, saved: (from: string) => string | undefined): unknown {
  if (!Array.isArray(files)) return files;
  return files.map((file: unknown) => (typeof file === 'string' ? (saved(file) ?? file) : file));
}

/** The paths of `DOM.setFileInputFiles`'s `files` as checked, when every one is a file the pairing sent: an absolute
 * path that, read with every symlink followed (`realpath`), is a regular file inside the pairing's upload folder, itself
 * read the same way; each is given as it was read, for the browser to open that path and no other. Undefined when one
 * is not: a relative path, a path in another folder (`uploads/p10` against `uploads/p1`), a symlink there that points
 * out, or another way of writing a path that does not read as one inside the folder (`\\?\C:\…`, other letter
 * cases). An empty list clears the form's field, and names no file. */
export function sentPaths(folder: string, files: unknown): string[] | undefined {
  if (!Array.isArray(files)) return undefined;
  if (files.length === 0) return [];
  let inside: string;
  try {
    inside = realpathSync(folder) + sep;
  } catch {
    return undefined; // no folder: the pairing sent nothing yet
  }
  const read: string[] = [];
  for (const file of files) {
    if (typeof file !== 'string' || !isAbsolute(file)) return undefined;
    try {
      const real = realpathSync(file);
      if (!real.startsWith(inside) || !lstatSync(real).isFile()) return undefined;
      read.push(real);
    } catch {
      return undefined;
    }
  }
  return read;
}

/** Whether every path of `DOM.setFileInputFiles`'s `files` is a file the pairing sent (`sentPaths`). */
export const onlySentFiles = (folder: string, files: unknown): boolean => sentPaths(folder, files) !== undefined;

/** Removes a file or folder, never throwing: a file still open (Windows) or held by another program is tried again a
 * little later, and what stays is logged. */
function remove(path: string, what: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error: unknown) =>
      log(`could not remove ${what}:`, (error as NodeJS.ErrnoException).code ?? error),
    );
  }
}

/** Writes every byte of a chunk: a write may take fewer bytes than it was given. */
async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let at = 0;
  while (at < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, at, bytes.length - at);
    if (bytesWritten <= 0) throw Object.assign(new Error('the disk took no byte'), { code: 'ENOSPC' });
    at += bytesWritten;
  }
}

/** A finished download's file opened for reading: a regular file with one name, never through a symlink (`lstat`, then
 * opened without following one where the system can, and the file opened checked to be the one `lstat` read, by its
 * device and inode); undefined for any other, or one that is gone. */
export async function openDownload(path: string): Promise<{ handle: FileHandle; size: number } | undefined> {
  try {
    const named = lstatSync(path);
    if (!named.isFile() || named.nlink > 1) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (stat.isFile() && stat.nlink <= 1 && stat.dev === named.dev && stat.ino === named.ino) {
      return { handle, size: stat.size };
    }
    await handle.close();
  } catch {
    // gone, or turned into something else since
  }
  return undefined;
}

/** What an upload answers: its status and its JSON body. */
export type Saved = [number, { path: string } | { error: string }];

/** An upload being written: the bytes it holds so far, and what cuts it short. */
interface Writing {
  bytes: number;
  cut(why: Cut): void;
}

/** Why an upload was cut short: no byte for `stallMs`, slower than the slowest pace, its pairing ended, or a refused body
 * read too far. */
type Cut = 'stalled' | 'slow' | 'ended' | 'refused';

/** A file to save: its name, the path it was sent from on the agent's computer, and the size its request says (which
 * only sets its time: its bytes are counted as they arrive). */
export interface Upload {
  name: string | null;
  from?: string | null;
  bytes?: number;
}

/** The uploads of every pairing on this computer. */
export class Uploads {
  private readonly home: string;
  private readonly limits: UploadLimits;
  private readonly live: (pairing: string) => boolean;
  /** The files each pairing's folder holds, read from it at its first upload since the relay started, then counted. */
  private readonly kept = new Map<string, { files: number; bytes: number }>();
  /** The uploads being written now, by pairing. */
  private readonly writing = new Map<string, Set<Writing>>();
  /** Each pairing's saved files by the path they were sent from on its agent's computer, oldest first; a path sent again
   * names its newest file. Held while the relay runs: after a restart the agent sends its files again. */
  private readonly sent = new Map<string, Map<string, string>>();

  /** `live`: whether a pairing still holds; an upload that ends after its pairing deletes its file. */
  constructor(home: string, limits: Partial<UploadLimits>, live: (pairing: string) => boolean) {
    this.home = home;
    this.limits = { ...UPLOAD_LIMITS, ...limits };
    this.live = live;
  }

  /** Saves one streamed upload of a pairing as `<its folder>/<16 random hex>/<name>`: the folders mode 700, the file
   * made new (never over one) with mode 600, its bytes counted as they arrive (never by `Content-Length`), and noted by
   * `from`, the path it was sent from on the agent's computer. A cap passed, a body that stalls, crawls or breaks off,
   * or a pairing that ends before the last byte leaves no file. */
  async save(pairing: string, upload: Upload, body: Readable): Promise<Saved> {
    const { name } = upload;
    const from = upload.from ?? null;
    if (!this.live(pairing)) return [410, { error: ENDED_TEXT }];
    const refused = nameRefusal(name) ?? fromRefusal(from);
    if (refused !== undefined || name === null) return [400, { error: refused ?? 'tabrika: name the file' }];
    const folder = uploadFolder(this.home, pairing);
    const kept = this.keptOf(pairing, folder);
    const writing = this.writing.get(pairing) ?? new Set<Writing>();
    if (kept.files + writing.size >= this.limits.pairingFiles) {
      return [413, { error: `tabrika: a pairing sends at most ${this.limits.pairingFiles} files` }];
    }
    this.makeFolder(folder);
    if (this.free(folder) < this.limits.freeBytes) return [507, { error: this.fullText() }];
    const own = join(folder, randomBytes(8).toString('hex'));
    mkdirSync(own, { mode: 0o700 });
    const path = join(own, name);
    const cut: { by?: Cut } = {};
    const mine: Writing = {
      bytes: 0,
      cut: (why) => {
        cut.by ??= why;
        body.destroy(new Error(why));
      },
    };
    writing.add(mine);
    this.writing.set(pairing, writing);
    let handle: FileHandle | undefined;
    let saved = false;
    try {
      try {
        handle = await open(path, 'wx', 0o600);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOSPC'
          ? [507, { error: this.fullText() }]
          : [400, { error: 'tabrika: the file name is not one this computer takes; name the file another way' }];
      }
      const stopped = await this.receive(pairing, folder, kept, mine, body, handle, upload.bytes);
      await handle.close();
      handle = undefined;
      if (cut.by === 'stalled') {
        return [408, { error: `tabrika: the upload sent nothing for ${Math.round(this.limits.stallMs / 1000)} s` }];
      }
      if (cut.by === 'slow') {
        return [408, { error: `tabrika: the upload was slower than ${SLOWEST_BYTES_PER_SECOND / 1024} KB a second` }];
      }
      if (cut.by === 'ended' || !this.live(pairing)) return [410, { error: ENDED_TEXT }];
      if (stopped !== undefined) return stopped;
      kept.files += 1;
      kept.bytes += mine.bytes;
      if (from !== null) this.noteSent(pairing, from, path);
      saved = true;
      return [201, { path }];
    } finally {
      writing.delete(mine);
      if (writing.size === 0 && this.writing.get(pairing) === writing) this.writing.delete(pairing);
      // the file is closed before it is removed, as Windows removes no open file
      await handle?.close().catch(() => {});
      if (!saved) remove(own, 'a partial upload');
      // a pairing that ended while this was written: its folder goes, whatever was left in it
      if (!this.live(pairing)) this.end(pairing);
    }
  }

  /** Writes a body's bytes to the file as they arrive, each cap checked first: why it stopped short (a cap, the disk,
   * or a body that broke off), or undefined once its last byte is written. A body cut for a stall, a crawl or the
   * pairing's end also ends here; the caller reads why. `said`: the size its request says, else the file's cap. */
  private async receive(
    pairing: string,
    folder: string,
    kept: { bytes: number },
    mine: Writing,
    body: Readable,
    handle: FileHandle,
    said: number | undefined,
  ): Promise<Saved | undefined> {
    let stopped: Saved | undefined;
    let stall: NodeJS.Timeout | undefined;
    const wait = () => {
      clearTimeout(stall);
      stall = setTimeout(() => mine.cut('stalled'), this.limits.stallMs);
    };
    const size = Math.min(said ?? this.limits.fileBytes, this.limits.fileBytes);
    const slowest = setTimeout(
      () => mine.cut('slow'),
      this.limits.stallMs + (Math.max(size, 0) / SLOWEST_BYTES_PER_SECOND) * 1000,
    );
    let freeAt = 0;
    let dropped = 0;
    wait();
    try {
      for await (const chunk of body) {
        wait();
        const bytes = chunk as Buffer;
        if (stopped !== undefined) {
          // refused partway: the rest is read and dropped, a little of it, so the answer reaches the agent
          dropped += bytes.length;
          if (dropped > DROP_AT_MOST_BYTES) mine.cut('refused');
          continue;
        }
        mine.bytes += bytes.length;
        stopped = this.overCap(pairing, kept, mine.bytes);
        if (stopped === undefined && mine.bytes - freeAt >= FREE_EVERY_BYTES) {
          freeAt = mine.bytes;
          if (this.free(folder) < this.limits.freeBytes) stopped = [507, { error: this.fullText() }];
        }
        if (stopped === undefined) {
          try {
            await writeAll(handle, bytes);
          } catch (error) {
            // a full disk is answered like a cap: the rest of the body is dropped, so that the agent reads why
            if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error;
            stopped = [507, { error: this.fullText() }];
          }
        }
      }
      return stopped;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') return [507, { error: this.fullText() }];
      // the body broke off, or was cut (a stall, the pairing's end, a refusal read too far)
      if (body.destroyed) return stopped ?? [400, { error: 'tabrika: the upload broke off before its end' }];
      throw error;
    } finally {
      clearTimeout(stall);
      clearTimeout(slowest);
    }
  }

  /** The saved path of the newest file a pairing sent from this path on its agent's computer, or undefined. */
  savedFrom(pairing: string, from: string): string | undefined {
    return this.sent.get(pairing)?.get(from);
  }

  /** Notes a saved file by the path it was sent from, as the newest; never more paths than a pairing sends files. */
  private noteSent(pairing: string, from: string, path: string): void {
    const sent = this.sent.get(pairing) ?? new Map<string, string>();
    sent.delete(from);
    sent.set(from, path);
    for (const oldest of sent.keys()) {
      if (sent.size <= this.limits.pairingFiles) break;
      sent.delete(oldest);
    }
    this.sent.set(pairing, sent);
  }

  /** A pairing ended: its uploads in flight stop, its paths sent from are forgotten, and its folder goes. Never throws: a
   * file Windows still holds open goes once its upload closes it, or a little later. */
  end(pairing: string): void {
    for (const each of this.writing.get(pairing) ?? []) each.cut('ended');
    this.kept.delete(pairing);
    this.sent.delete(pairing);
    remove(uploadFolder(this.home, pairing), "an ended pairing's uploads");
  }

  /** At the relay's start: removes the folder of each pairing it no longer holds; the number removed. */
  sweep(held: ReadonlySet<string>): number {
    let removed = 0;
    let names: string[];
    try {
      names = readdirSync(uploadsRoot(this.home));
    } catch {
      return 0; // no uploads yet
    }
    for (const name of names) {
      if (held.has(name)) continue;
      remove(join(uploadsRoot(this.home), name), "an ended pairing's uploads");
      removed += 1;
    }
    return removed;
  }

  /** Why an upload stops at this many bytes, or undefined: the file's cap, or the pairing's with the others in flight. */
  private overCap(pairing: string, kept: { bytes: number }, bytes: number): Saved | undefined {
    if (bytes > this.limits.fileBytes) {
      return [413, { error: `tabrika: a file sent is at most ${sizeText(this.limits.fileBytes)}` }];
    }
    let inFlight = 0;
    for (const each of this.writing.get(pairing) ?? []) inFlight += each.bytes;
    if (kept.bytes + inFlight > this.limits.pairingBytes) {
      return [413, { error: `tabrika: a pairing's files hold at most ${sizeText(this.limits.pairingBytes)} in all` }];
    }
    return undefined;
  }

  /** What a pairing's folder holds: counted from the disk once, then as each upload is saved. */
  private keptOf(pairing: string, folder: string): { files: number; bytes: number } {
    let kept = this.kept.get(pairing);
    if (kept !== undefined) return kept;
    kept = { files: 0, bytes: 0 };
    let names: string[] = [];
    try {
      names = readdirSync(folder);
    } catch {
      // no folder yet
    }
    for (const name of names) {
      try {
        for (const file of readdirSync(join(folder, name))) {
          const stat = lstatSync(join(folder, name, file));
          if (!stat.isFile()) continue;
          kept.files += 1;
          kept.bytes += stat.size;
        }
      } catch {
        // not a folder of uploads
      }
    }
    this.kept.set(pairing, kept);
    return kept;
  }

  /** The uploads folder and the pairing's, private to this user (mode 700 outside Windows, where Tabrika's folder has
   * its own access list). */
  private makeFolder(folder: string): void {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') return;
    chmodSync(uploadsRoot(this.home), 0o700);
    chmodSync(folder, 0o700);
  }

  /** The disk's free space for this user, where the folder is. */
  private free(folder: string): number {
    const { bavail, bsize } = statfsSync(folder);
    return bavail * bsize;
  }

  private fullText(): string {
    return `tabrika: the person's disk keeps ${sizeText(this.limits.freeBytes)} free; the file does not fit`;
  }
}

/** What a fetch of a download's bytes came to: sent in full, cut short, or not served (no such file, its owner's
 * fetches at their most, another fetch of it being sent, sent in full already, or its pairing ended). */
export type Served = 'sent' | 'cut' | 'missing' | 'busy' | 'fetching' | 'taken' | 'ended';

/** The bytes of finished downloads the relay serves (`GET /downloads/<agent>/<id>`), each to its owner (a pairing, or an
 * agent with the relay token): until one fetch has sent every byte, then never again; at most `DOWNLOADS_AT_ONCE` at a
 * time an owner; cut when the agent reads nothing for `stallMs`, and when its pairing ends. */
export class Downloads {
  private readonly stallMs: number;
  /** What cuts each fetch being sent now, by owner. */
  private readonly sending = new Map<string, Set<() => void>>();
  /** The downloads sent in full, as `<owner> <id>`, oldest first; at most `TAKEN_AT_MOST`. */
  private readonly taken = new Set<string>();
  /** The downloads being sent now, as `<owner> <id>`: one fetch of each at a time. */
  private readonly fetching = new Set<string>();

  constructor(stallMs: number) {
    this.stallMs = stallMs;
  }

  /** Answers with a finished download's bytes when it may (`owner`: a pairing's id, or `agent <name>`; `live`: whether
   * its pairing still holds), else says why not and answers nothing. */
  async send(
    owner: string,
    id: string,
    path: string | undefined,
    res: ServerResponse,
    live: () => boolean = () => true,
  ): Promise<Served> {
    const key = `${owner} ${id}`;
    if (!live()) return 'ended';
    if (this.taken.has(key)) return 'taken';
    if (this.fetching.has(key)) return 'fetching';
    const sending = this.sending.get(owner) ?? new Set<() => void>();
    if (sending.size >= DOWNLOADS_AT_ONCE) return 'busy';
    const cut = () => res.destroy(new Error('cut'));
    sending.add(cut);
    this.sending.set(owner, sending);
    this.fetching.add(key);
    let file: { handle: FileHandle; size: number } | undefined;
    try {
      file = path === undefined ? undefined : await openDownload(path);
      if (file === undefined) return 'missing';
      // its pairing ended, or the agent left, while the file opened
      if (!live()) return 'ended';
      if (res.destroyed) return 'cut';
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': file.size,
        'cache-control': 'no-store',
      });
      const sent = await this.stream(file, res, cut);
      if (sent !== file.size) {
        res.destroy();
        return 'cut';
      }
      this.took(key);
      return 'sent';
    } catch {
      res.destroy();
      return 'cut';
    } finally {
      await file?.handle.close().catch(() => {});
      this.fetching.delete(key);
      sending.delete(cut);
      if (sending.size === 0 && this.sending.get(owner) === sending) this.sending.delete(owner);
    }
  }

  /** Notes a download as given in full, forgetting the oldest past `TAKEN_AT_MOST`. */
  private took(key: string): void {
    this.taken.add(key);
    for (const oldest of this.taken) {
      if (this.taken.size <= TAKEN_AT_MOST) break;
      this.taken.delete(oldest);
    }
  }

  /** The file's bytes into the answer, the clock reset at each chunk taken and each drain: past `stallMs` without
   * either, the agent reads nothing, and the answer is cut. The bytes sent. */
  private async stream(file: { handle: FileHandle; size: number }, res: ServerResponse, cut: () => void) {
    if (file.size === 0) {
      res.end();
      return 0;
    }
    let sent = 0;
    let stall: NodeJS.Timeout | undefined;
    const wait = () => {
      clearTimeout(stall);
      stall = setTimeout(cut, this.stallMs);
    };
    async function* counted(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
      for await (const chunk of source) {
        sent += chunk.length;
        wait();
        yield chunk;
      }
    }
    res.on('drain', wait);
    wait();
    try {
      await pipeline(file.handle.createReadStream({ start: 0, end: file.size - 1, autoClose: false }), counted, res);
    } finally {
      clearTimeout(stall);
      res.off('drain', wait);
    }
    return sent;
  }

  /** A pairing ended: its fetches being sent are cut, and what it took is forgotten. */
  end(owner: string): void {
    for (const cut of this.sending.get(owner) ?? []) cut();
    for (const key of this.taken) if (key.startsWith(`${owner} `)) this.taken.delete(key);
  }
}
