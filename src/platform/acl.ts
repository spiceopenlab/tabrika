// Folder secrecy on Windows, and who the program runs as.
//
// On a Mac the token is hidden by a 0o700 folder; Windows ignores those modes, so Tabrika's folder gets an explicit
// access list instead: setup removes what it inherits and grants the person and SYSTEM alone, by SID (SIDs do not
// change with the system's language, names do). The relay and the host read the list back at start and stop when an
// allow entry names anyone but the person, SYSTEM or Administrators. `icacls /save` gives the list without its owner;
// the folder must sit in the person's own profile, where no other standard account can own it.
//
// icacls and whoami run through functions the tests replace, by their full path in System32, without a shell.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { win32 } from 'node:path';
import { spawnOptions } from './command.ts';
import { type Env, envValue, isDrivePath, type System, system32 } from './system.ts';

export const SYSTEM_SID = 'S-1-5-18';
export const ADMINISTRATORS_SID = 'S-1-5-32-544';
const EVERYONE_SID = 'S-1-1-0';

const SID = /^S-1-(?:\d+|0x[0-9A-F]{12})(?:-\d+)+$/i;

export const isSid = (text: string): boolean => SID.test(text);

/** What a person does when the list is wrong: setup sets it again. */
const FIX = 'run `tabrika install <browser>` again, which gives it to you alone';

/** The well-known accounts an SDDL names by two letters, with the name a person reads. Any other two letters name an
 * account that is not allowed either, and are said as they are. */
const ALIASES: Readonly<Record<string, readonly [sid: string, name: string]>> = {
  AC: ['S-1-15-2-1', 'All Application Packages'],
  AN: ['S-1-5-7', 'Anonymous Logon'],
  AU: ['S-1-5-11', 'Authenticated Users'],
  BA: [ADMINISTRATORS_SID, 'Administrators'],
  BG: ['S-1-5-32-546', 'Guests'],
  BO: ['S-1-5-32-551', 'Backup Operators'],
  BU: ['S-1-5-32-545', 'Users'],
  CG: ['S-1-3-1', 'Creator Group'],
  CO: ['S-1-3-0', 'Creator Owner'],
  IU: ['S-1-5-4', 'Interactive'],
  LS: ['S-1-5-19', 'Local Service'],
  NS: ['S-1-5-20', 'Network Service'],
  NU: ['S-1-5-2', 'Network'],
  OW: ['S-1-3-4', 'Owner Rights'],
  PU: ['S-1-5-32-547', 'Power Users'],
  RC: ['S-1-5-12', 'Restricted'],
  RD: ['S-1-5-32-555', 'Remote Desktop Users'],
  SU: ['S-1-5-6', 'Service'],
  SY: [SYSTEM_SID, 'SYSTEM'],
  WD: [EVERYONE_SID, 'Everyone'],
  WR: ['S-1-5-33', 'Write Restricted'],
};

const NAMES: ReadonlyMap<string, string> = new Map(Object.values(ALIASES).map(([sid, name]) => [sid, name]));

/** An account as a person reads it: its SID, and its name when it is a well-known one. */
function said(sid: string): string {
  const name = NAMES.get(sid);
  return name === undefined ? sid : `${sid} (${name})`;
}

/** icacls's arguments that give `path` to the person and SYSTEM alone: what it inherits removed, then full control
 * granted to each by SID (`*S-1-…`), never by a name. A folder's grants pass to what it holds; a file has none. */
export function icaclsSetArgs(path: string, sid: string, kind: 'folder' | 'file' = 'folder'): string[] {
  if (!isSid(sid)) throw new Error(`not a SID: ${sid}`);
  const inherit = kind === 'folder' ? '(OI)(CI)' : '';
  return [path, '/inheritance:r', '/grant:r', `*${sid}:${inherit}F`, `*${SYSTEM_SID}:${inherit}F`];
}

/** icacls's arguments that write `path`'s list to `file`: a line with its name, then its list in SDDL. */
export function icaclsSaveArgs(path: string, file: string): string[] {
  return [path, '/save', file];
}

/** The text of what `icacls /save` wrote: UTF-16LE, with or without its byte order mark. */
export function savedText(saved: Buffer | string): string {
  if (typeof saved === 'string') return saved;
  if (saved[0] === 0xff && saved[1] === 0xfe) return saved.subarray(2).toString('utf16le');
  // Text of one byte per character never holds a zero byte; UTF-16LE of a name in Latin letters always does.
  return saved.includes(0) ? saved.toString('utf16le') : saved.toString('utf8');
}

/** Whom an SDDL list lets in: the SIDs granted anything besides the person, SYSTEM and Administrators, or the first
 * entry Tabrika cannot read. */
export type Grants = { others: string[] } | { unreadable: string };

const ALLOW = new Set(['A', 'OA', 'XA', 'ZA']);
const DENY = new Set(['D', 'OD', 'XD']);
/** Allow and deny entries with a condition carry it as a seventh part. */
const CONDITIONAL = new Set(['XA', 'ZA', 'XD']);

/** The parts of an SDDL string: owner (O), group (G), the list (D) and the audit list (S), split where a letter and a
 * colon stand outside any brackets. Undefined when the string is not made of such parts. */
function sddlParts(sddl: string): Map<string, string> | undefined {
  const parts = new Map<string, string>();
  let depth = 0;
  let current: string | undefined;
  let start = 0;
  for (let at = 0; at < sddl.length; at += 1) {
    const char = sddl[at];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (depth === 0 && sddl[at + 1] === ':' && char !== undefined && 'OGDS'.includes(char)) {
      if (current !== undefined) parts.set(current, sddl.slice(start, at));
      else if (at !== 0) return undefined;
      if (parts.has(char)) return undefined;
      current = char;
      start = at + 2;
      at += 1;
    }
  }
  if (depth !== 0 || current === undefined) return undefined;
  parts.set(current, sddl.slice(start));
  return parts;
}

/** The flags and entries of a list's part (`PAI(A;…)(A;…)`), or undefined when it is not a run of bracketed entries. */
function entriesOf(dacl: string): { flags: string; entries: string[] } | undefined {
  const open = dacl.indexOf('(');
  const flags = open === -1 ? dacl : dacl.slice(0, open);
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = open === -1 ? dacl.length : open; at < dacl.length; at += 1) {
    const char = dacl[at];
    if (char === '(') {
      if (depth === 0) start = at;
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) entries.push(dacl.slice(start + 1, at));
    } else if (depth === 0) return undefined;
  }
  return depth === 0 ? { flags, entries } : undefined;
}

/** Whom an SDDL list lets in besides `me`, SYSTEM and Administrators. Any allow entry counts, whatever its rights or
 * flags (one that only passes to what the folder will hold, `IO`, included); a deny entry takes nothing away from
 * the check, so it is passed over. A list with no `D:` part, or one marked NO_ACCESS_CONTROL, lets everyone in. */
export function grantsOf(sddl: string, me: string): Grants {
  const parts = sddlParts(sddl.trim());
  if (parts === undefined) return { unreadable: sddl.trim() };
  const dacl = parts.get('D');
  if (dacl === undefined) return { others: [EVERYONE_SID] };
  const list = entriesOf(dacl);
  if (list === undefined || !/^(?:P|AI|AR|NO_ACCESS_CONTROL)*$/.test(list.flags)) return { unreadable: dacl };
  if (list.flags.includes('NO_ACCESS_CONTROL')) return { others: [EVERYONE_SID] };
  const allowed = new Set([me.toUpperCase(), SYSTEM_SID, ADMINISTRATORS_SID]);
  const others: string[] = [];
  for (const entry of list.entries) {
    const fields = entry.split(';');
    const type = fields[0] ?? '';
    if (DENY.has(type)) continue;
    const shaped = CONDITIONAL.has(type) ? fields.length >= 7 : fields.length === 6;
    const account = fields[5] ?? '';
    if (!ALLOW.has(type) || !shaped) return { unreadable: `(${entry})` };
    // `LA` is this computer's built-in Administrator account, whose SID ends in -500 and differs on each computer: it is
    // always one of the Administrators, who are allowed, and icacls writes the person's own entry this way when they
    // are that account (as on a CI runner).
    if (account === 'LA') continue;
    let sid: string;
    if (/^[A-Z]{2}$/.test(account)) sid = ALIASES[account]?.[0] ?? account;
    else if (isSid(account)) sid = account.toUpperCase();
    else return { unreadable: `(${entry})` };
    if (!allowed.has(sid) && !others.includes(sid)) others.push(sid);
  }
  return { others };
}

/** Whom the list `icacls /save` wrote for one path lets in, read as `grantsOf` does. The file holds exactly two lines:
 * the path's name and its list; anything else is not what Tabrika asked for, and is not read. */
export function savedGrants(saved: Buffer | string, me: string): Grants {
  const lines = savedText(saved)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length !== 2 || lines[1] === undefined) return { unreadable: lines.join(' | ') };
  return grantsOf(lines[1], me);
}

/** The one line that stops the relay or the host when `path`'s list, as `icacls /save` wrote it, lets in anyone but
 * the person (`me`), SYSTEM or Administrators; undefined when it does not. */
export function aclProblem(saved: Buffer | string, me: string, path: string): string | undefined {
  const grants = savedGrants(saved, me);
  if ('unreadable' in grants)
    return `tabrika: ${path} has an access entry Tabrika cannot read, ${grants.unreadable}: ${FIX}`;
  const [first] = grants.others;
  return first === undefined ? undefined : `tabrika: ${path} lets ${said(first)} in: ${FIX}`;
}

/** Runs icacls with these arguments; true when it exits 0. */
export type IcaclsRunner = (args: readonly string[]) => boolean;

/** icacls from System32, with no window and no shell. */
export function icaclsRunner(env: Env = process.env): IcaclsRunner {
  const icacls = system32(env, 'icacls.exe');
  return (args) => spawnSync(icacls, args, spawnOptions({ stdio: 'ignore', timeout: 20_000 })).status === 0;
}

/** The files of the private folder icacls writes a saved list into: Node's on Windows, the tests' stand-ins elsewhere. */
export interface AclFiles {
  /** Makes a new folder whose name starts with `prefix`, and gives its path. */
  makeFolder: (prefix: string) => string;
  read: (path: string) => Buffer;
  remove: (folder: string) => void;
}

const aclFiles: AclFiles = {
  makeFolder: (prefix) => mkdtempSync(prefix),
  read: (path) => readFileSync(path),
  remove: (folder) => rmSync(folder, { recursive: true, force: true }),
};

/** Where a saved list is written and read: `%LOCALAPPDATA%` of `env`, which must sit in the person's `profile`. */
export interface AclPlace {
  /** `process.env` by default. */
  env?: Env;
  /** The person's profile folder, `os.homedir()` by default. */
  profile?: string;
  files?: AclFiles;
}

/** The folder a saved list's private folder is made in: `%LOCALAPPDATA%`, in the person's own profile, which no other
 * standard account can open. The temp folder is not used, as TEMP may name a folder another account can write to and
 * swap the file in before it is read. A `%LOCALAPPDATA%` outside the profile is refused with one line. */
export function aclScratch({ env = process.env, profile = homedir() }: AclPlace = {}):
  | { folder: string }
  | {
      problem: string;
    } {
  const local = envValue(env, 'LOCALAPPDATA');
  if (local === undefined || !isInside(local, profile)) {
    return {
      problem: `tabrika: %LOCALAPPDATA% (${local ?? 'not set'}) is not inside your profile folder (${profile}), so Tabrika cannot read an access list where no other account could change it`,
    };
  }
  return { folder: win32.normalize(local) };
}

/** What `icacls /save` writes for `path`, or undefined when it fails or `aclScratch` refuses its folder. It writes into
 * a new folder made in `%LOCALAPPDATA%` for this read alone, removed after. */
export function readAcl(path: string, run: IcaclsRunner = icaclsRunner(), place: AclPlace = {}): Buffer | undefined {
  const scratch = aclScratch(place);
  if ('problem' in scratch) return undefined;
  const files = place.files ?? aclFiles;
  let folder: string | undefined;
  try {
    folder = files.makeFolder(win32.join(scratch.folder, 'tabrika-acl-'));
    const file = win32.join(folder, 'acl');
    if (!run(icaclsSaveArgs(path, file))) return undefined;
    return files.read(file);
  } catch {
    return undefined;
  } finally {
    if (folder !== undefined) files.remove(folder);
  }
}

/** The one line that stops the relay or the host when `path`'s list lets anyone else in, or cannot be read. */
export function aclCheck(
  path: string,
  sid: string,
  run: IcaclsRunner = icaclsRunner(),
  place: AclPlace = {},
): string | undefined {
  const scratch = aclScratch(place);
  if ('problem' in scratch) return scratch.problem;
  const saved = readAcl(path, run, place);
  if (saved === undefined) return `tabrika: could not read the access list of ${path}: ${FIX}`;
  return aclProblem(saved, sid, path);
}

/** Whether `path` is `folder` or inside it, on Windows: drive paths, compared without case. */
export function isInside(path: string, folder: string): boolean {
  if (!isDrivePath(path) || !isDrivePath(folder)) return false;
  const child = win32.normalize(path).toLowerCase().replace(/\\+$/, '');
  const parent = win32.normalize(folder).toLowerCase().replace(/\\+$/, '');
  return child === parent || child.startsWith(`${parent}\\`);
}

export interface FolderCheck {
  /** The person's SID (`currentSid`). */
  sid: string;
  /** The person's profile folder, `os.homedir()`. */
  profile: string;
  run?: IcaclsRunner;
  /** Whose `%LOCALAPPDATA%` the list is read through: `process.env` by default. */
  env?: Env;
  files?: AclFiles;
}

/** What the relay and the host check at start, on Windows: Tabrika's folder is in the person's profile, and its list
 * lets no one else in. The one line that stops them, or undefined. */
export function folderProblem(folder: string, { sid, profile, run, env, files }: FolderCheck): string | undefined {
  if (!isInside(folder, profile)) {
    return `tabrika: ${folder} is outside your profile folder (${profile}), where another account could own it: keep Tabrika's folder in your profile (leave TABRIKA_HOME unset)`;
  }
  return aclCheck(folder, sid, run, placeOf(profile, env, files));
}

/** An `AclPlace` with only what was given, as the options take no `undefined`. */
function placeOf(profile: string | undefined, env: Env | undefined, files: AclFiles | undefined): AclPlace {
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(env === undefined ? {} : { env }),
    ...(files === undefined ? {} : { files }),
  };
}

/** Gives `path` to the person and SYSTEM alone, then reads its list back: one line when that fails, else undefined.
 * `/grant:r` replaces the named accounts' entries only, so an explicit entry for anyone else, left by an earlier tool or
 * a policy, is removed by its SID before the list is read again. */
export function setAcl(
  path: string,
  sid: string,
  {
    kind = 'folder',
    run = icaclsRunner(),
    place = {},
  }: { kind?: 'folder' | 'file'; run?: IcaclsRunner; place?: AclPlace } = {},
): string | undefined {
  const scratch = aclScratch(place);
  if ('problem' in scratch) return scratch.problem;
  if (!run(icaclsSetArgs(path, sid, kind))) return `tabrika: could not set the access list of ${path} (icacls failed)`;
  const saved = readAcl(path, run, place);
  if (saved === undefined) return `tabrika: could not read the access list of ${path} (icacls failed)`;
  const grants = savedGrants(saved, sid);
  if ('others' in grants) for (const other of grants.others) if (isSid(other)) run([path, '/remove:g', `*${other}`]);
  return aclCheck(path, sid, run, place);
}

// Who runs this: the person's SID, and whether the process is elevated. Both come from whoami, which every supported
// Windows has in System32, read by SID so the system's language changes nothing.

/** Runs whoami with these arguments: what it printed, or undefined when it failed. */
export type WhoamiReader = (args: readonly string[]) => string | undefined;

export const WHOAMI_USER: readonly string[] = ['/user', '/fo', 'csv', '/nh'];
export const WHOAMI_GROUPS: readonly string[] = ['/groups', '/fo', 'csv', '/nh'];

/** whoami from System32, with no window and no shell. */
export function whoamiReader(env: Env = process.env): WhoamiReader {
  const whoami = system32(env, 'whoami.exe');
  return (args) => {
    const result = spawnSync(whoami, args, spawnOptions({ encoding: 'utf8', timeout: 10_000 }));
    return result.status === 0 ? result.stdout : undefined;
  };
}

/** The fields of one CSV line as whoami writes it: each quoted, `""` for a quote inside. */
export function csvFields(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (quoted && char === '"' && line[at + 1] === '"') {
      field += '"';
      at += 1;
    } else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else field += char;
  }
  fields.push(field);
  return fields;
}

const nonEmptyLines = (output: string): string[] => output.split(/\r?\n/).filter((line) => line.trim() !== '');

/** The SID in what `whoami /user /fo csv /nh` printed: one line, the account's name then its SID. */
export function parseUserSid(output: string): string | undefined {
  const [line, ...rest] = nonEmptyLines(output);
  if (line === undefined || rest.length > 0) return undefined;
  const sid = csvFields(line).at(-1)?.trim();
  return sid !== undefined && isSid(sid) ? sid.toUpperCase() : undefined;
}

/** The mandatory label's level in what `whoami /groups /fo csv /nh` printed (its SID column holds `S-1-16-<level>`):
 * 8192 for a normal window, 12288 for one run as administrator, 16384 for SYSTEM. The highest when several appear. */
export function parseIntegrity(output: string): number | undefined {
  let level: number | undefined;
  for (const line of nonEmptyLines(output)) {
    const label = /^S-1-16-(\d+)$/i.exec(csvFields(line)[2]?.trim() ?? '');
    if (label?.[1] !== undefined) level = Math.max(level ?? 0, Number(label[1]));
  }
  return level;
}

/** The level from which a process runs as administrator: High, `S-1-16-12288`. */
export const HIGH_INTEGRITY = 12_288;

/** The person's SID, or undefined when whoami gives none. */
export function currentSid(read: WhoamiReader = whoamiReader()): string | undefined {
  const output = read(WHOAMI_USER);
  return output === undefined ? undefined : parseUserSid(output);
}

/** Whether this process runs as administrator; undefined when whoami gives no level. */
export function isElevated(read: WhoamiReader = whoamiReader()): boolean | undefined {
  const output = read(WHOAMI_GROUPS);
  const level = output === undefined ? undefined : parseIntegrity(output);
  return level === undefined ? undefined : level >= HIGH_INTEGRITY;
}

export const ELEVATED = 'tabrika: run this in a normal window, not as administrator';
export const ELEVATION_UNKNOWN =
  'tabrika: could not tell whether this window runs as administrator (whoami gave no level), so Tabrika does not run';

/** The one line that stops setup or the relay run as administrator on Windows, where what they made would belong to
 * Administrators rather than the person; a level whoami cannot give stops them too. Undefined on macOS. */
export function elevationRefusal(system: System, read: WhoamiReader = whoamiReader()): string | undefined {
  if (system !== 'win32') return undefined;
  const elevated = isElevated(read);
  if (elevated === undefined) return ELEVATION_UNKNOWN;
  return elevated ? ELEVATED : undefined;
}
