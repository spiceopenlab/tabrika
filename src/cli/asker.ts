// Which program wants the person's browser, and where: the tool that runs the command, and the folder it works in. The
// person allows the two together once (0.28.0), so this says what that one click covers, and it is careful: no tool, or
// a folder as wide as the home folder, has no asker, and its agent is asked by name.
//
// The tool comes from a table, by a variable each tool sets in the shells it runs. The folder is the real path of the
// git repository's top folder, found by reading files. No program is ever run to find it, git included: a folder can say
// which program its git runs. A worktree counts as its main repository only when each names the other: a folder that
// only claims to be one is its own.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import { askerIn, type Tool } from '../../extension/src/pairing.ts';
import type { Asker } from '../../extension/src/protocol.ts';
import { type Env, type System, systemOf } from '../platform/system.ts';

/** Each tool, the variable it sets in every shell it runs, and the name it gives an MCP server. */
const TABLE: readonly { tool: Tool; variable: string; client: string }[] = [
  { tool: 'Claude Code', variable: 'CLAUDECODE', client: 'claude-code' },
  { tool: 'Codex', variable: 'CODEX_THREAD_ID', client: 'codex-mcp-client' },
];

/** What this reads of a disk: the tests give Windows' as a table. Nothing here throws: what cannot be read is not
 * there. */
export interface Files {
  /** The real path, through every link and as the disk spells it. */
  real(path: string): string | undefined;
  /** What tells a folder from every other, whatever the path to it, and the disk it is on. */
  id(path: string): { disk: string; id: string } | undefined;
  /** What stands at this very path: a link is a link, whatever it leads to. */
  kind(path: string): 'folder' | 'file' | 'other' | undefined;
  /** The text of a small plain file; never of a link's, nor of anything that is no plain file. */
  read(path: string): string | undefined;
}

/** Where the command runs. */
export interface Place {
  system: System;
  cwd: string;
  /** The person's home folder, by each way there is to ask for it. */
  homes: readonly string[];
  temps: readonly string[];
  files: Files;
}

/** The folders of a home folder that hold a bit of everything. */
const WIDE = ['Downloads', 'Desktop', 'Documents'];
/** A `.git` file and a worktree's record hold one path each. */
const MOST_BYTES = 8192;

const found = <T>(look: () => T): T | undefined => {
  try {
    return look();
  } catch {
    return undefined;
  }
};

/** This computer's disk. */
export const FILES: Files = {
  real: (path) => found(() => realpathSync.native(path)),
  id: (path) =>
    found(() => {
      const { dev, ino } = statSync(path, { bigint: true });
      return { disk: String(dev), id: `${dev}:${ino}` };
    }),
  kind: (path) =>
    found(() => {
      const at = lstatSync(path);
      return at.isDirectory() ? 'folder' : at.isFile() ? 'file' : 'other';
    }),
  read: (path) =>
    found(() => {
      // Windows has neither flag; there a link is told by its kind, just before
      const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants as Partial<typeof constants>;
      const file = openSync(path, (O_RDONLY ?? 0) | O_NOFOLLOW | O_NONBLOCK);
      try {
        if (!fstatSync(file).isFile()) return undefined;
        const bytes = Buffer.alloc(MOST_BYTES + 1);
        const size = readSync(file, bytes);
        return size > MOST_BYTES ? undefined : bytes.toString('utf8', 0, size);
      } finally {
        closeSync(file);
      }
    }),
};

/** This command's place. */
export function here(): Place | undefined {
  const system = systemOf();
  const cwd = found(() => process.cwd());
  if (cwd === undefined) return undefined;
  return {
    system,
    cwd,
    // HOME may name another folder in this shell: the account's own counts too
    homes: [found(homedir), found(() => userInfo().homedir)].filter((home) => home !== undefined),
    // TMPDIR may too: where macOS and Linux keep temporary files counts whatever it says
    temps: [
      ...[found(tmpdir)].filter((temp) => temp !== undefined),
      ...(system === 'win32' ? [] : ['/tmp', '/private/tmp', '/var/tmp', '/var/folders']),
    ],
    files: FILES,
  };
}

/** The tool whose shell this is: none without a variable of the table, and none with two, as when one tool started the
 * other. */
function toolOf(env: Env): Tool | undefined {
  const [row, other] = TABLE.filter(({ variable }) => (env[variable] ?? '') !== '');
  return other === undefined ? row?.tool : undefined;
}

/** The tool and folder this command works for, or undefined: the person is then asked by the agent's name. */
export function askerOf(env: Env, place: Place | undefined): Asker | undefined {
  const tool = toolOf(env);
  const folder = tool === undefined || place === undefined ? undefined : folderOf(place);
  return folder === undefined ? undefined : askerIn({ tool, folder });
}

/** An environment as an MCP server gives it to the command: what it inherited of the table's variables says who started
 * the server, not who asks, so only the name its client gave counts, when the table has it. */
export function clientEnvironment(env: NodeJS.ProcessEnv, client: string | undefined): NodeJS.ProcessEnv {
  const row = TABLE.find((each) => each.client === client);
  return {
    // Windows' variables are one in every letter case
    ...Object.fromEntries(
      Object.entries(env).filter(([name]) => !TABLE.some(({ variable }) => variable === name.toUpperCase())),
    ),
    ...(row === undefined ? {} : { [row.variable]: '1' }),
  };
}

function folderOf(place: Place): string | undefined {
  const { system, files } = place;
  const paths = system === 'win32' ? win32 : posix;
  const cwd = files.real(place.cwd);
  if (cwd === undefined) return undefined;

  /** A folder and every one above it, from it up. */
  const upFrom = (folder: string): string[] => {
    const above = paths.dirname(folder);
    return above === folder ? [folder] : [folder, ...upFrom(above)];
  };
  const idsOf = (folders: readonly string[]): string[] => folders.flatMap((folder) => files.id(folder)?.id ?? []);
  const reals = (folders: readonly string[]): string[] => folders.flatMap((folder) => files.real(folder) ?? []);

  const homes = reals(place.homes);
  if (homes.length === 0) return undefined; // what is as wide as the home folder cannot be told
  const wide = new Set(
    idsOf(reals(homes.flatMap((home) => [home, ...WIDE.map((name) => paths.join(home, name))])).flatMap(upFrom)),
  );
  const temps = new Set(idsOf(reals(place.temps)));

  /** Windows may move the Desktop and the Documents into a OneDrive folder of the home folder, under names of the
   * person's language: a OneDrive folder and each one just in it are as wide. */
  const inOneDrive = (folder: string): boolean =>
    system === 'win32' &&
    [folder, paths.dirname(folder)].some(
      (each) => /^onedrive/i.test(paths.basename(each)) && homes.includes(paths.dirname(each)),
    );

  /** Whether a folder may be an asker's: not as wide as the home folder, no disk's top, and nothing temporary. */
  const mayBe = (folder: string): boolean => {
    const [own, above] = [files.id(folder), files.id(paths.dirname(folder))];
    if (own === undefined || above === undefined || wide.has(own.id) || inOneDrive(folder)) return false;
    if (paths.dirname(folder) === folder || own.disk !== above.disk) return false;
    // a disk's top by another path, which holds the home folder at its usual place (macOS' /System/Volumes/Data)
    if (homes.some((home) => files.id(paths.join(folder, home))?.id === files.id(home)?.id)) return false;
    return !idsOf(upFrom(folder)).some((id) => temps.has(id));
  };

  /** The main repository of a worktree, when its `.git` is a plain file that names `<main>/.git/worktrees/<name>` and
   * that folder names this `.git` back by its real path. */
  const mainOf = (worktree: string): string | undefined => {
    const own = paths.join(worktree, '.git');
    const named = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(files.read(own) ?? '')?.[1];
    if (named === undefined) return undefined;
    const at = paths.resolve(worktree, named);
    // never another computer's folder: on Windows, looking at one signs in to it
    const { root } = paths.parse(at);
    if (root.startsWith('\\\\') && root !== paths.parse(worktree).root) return undefined;
    const record = files.real(at);
    if (record === undefined) return undefined;
    const git = paths.dirname(paths.dirname(record));
    if (paths.basename(paths.dirname(record)) !== 'worktrees' || paths.basename(git) !== '.git') return undefined;
    const kept = paths.join(record, 'gitdir');
    const back = files.kind(kept) === 'file' ? /^([^\r\n]+)\r?\n?$/.exec(files.read(kept) ?? '')?.[1] : undefined;
    if (back === undefined) return undefined;
    const backAt = paths.resolve(record, back);
    // git writes the real path; its letter case may be the one that was typed, on a disk that ignores it
    const same = backAt === own || (backAt.toLowerCase() === own.toLowerCase() && files.real(backAt) === own);
    return same ? paths.dirname(git) : undefined;
  };

  if (!mayBe(cwd)) return undefined;
  for (const folder of upFrom(cwd)) {
    if (!mayBe(folder)) break; // the home folder may be kept in git: it never becomes one folder
    const git = files.kind(paths.join(folder, '.git'));
    if (git === undefined) continue;
    const main = git === 'file' ? mainOf(folder) : undefined;
    // a link, or anything else that is no worktree's file, is followed nowhere: this folder is its own
    return main !== undefined && mayBe(main) ? main : folder;
  }
  return cwd;
}
