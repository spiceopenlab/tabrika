// The installer on Windows: its own finder for git and agent-browser (it can import nothing outside this folder),
// Tabrika's folder under %LOCALAPPDATA%, and how git checks a signed release there. Updates use the same git setup.
//
// Windows meets two dangers a Mac does not. It runs a program found by its bare name from the current folder before
// PATH, and npm installs tools as `.cmd` scripts that Node runs only through cmd.exe, where `&`, `|` and `%` in an
// argument run commands: so each tool is found once, by an absolute path, and nothing runs through a shell. And git
// reads a POSIX path in its config (`/usr/bin/ssh-keygen`, `/dev/null`) on the current drive, as `C:\usr\bin\...`, a
// folder any user may create: so the signature check names Windows' own ssh-keygen (else Git for Windows') and Git for
// Windows' `false.exe` by their full paths, and an empty hooks folder inside Tabrika's own.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import type { Git } from './release.ts';

/** A program as spawn runs it: `file`, with `prefix` before its own arguments (Node, then the script a `.cmd` names). */
export interface Tool {
  file: string;
  prefix: string[];
}

export interface ToolLookup {
  /** PATH as Windows has it, `;` between folders. */
  path: string;
  /** The Node that runs a script a `.cmd` names: this one, process.execPath. */
  node: string;
  isFile?: (path: string) => boolean;
  read?: (path: string) => string;
}

/** A program's answer, as `run` gives it. */
export type ToolRun = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => { status: number | null; stdout: string; stderr: string };

const DRIVE = /^[A-Za-z]:[\\/]/;
const SCRIPT = /\.(?:js|cjs|mjs)$/i;

const fileThere = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const readText = (path: string): string => readFileSync(path, 'utf8');

/** Runs a program with no shell and no window, from its own folder, so nothing of the current folder is read. */
export const runTool: ToolRun = (file, args, env) => {
  const result = spawnSync(file, args, { cwd: win32.dirname(file), encoding: 'utf8', env, windowsHide: true });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/** What `%SystemRoot%` may be: a drive's own `Windows` folder, in any case. */
const WINDOWS_FOLDER = /^[A-Za-z]:\\Windows$/i;

/** The full path of a program (or a folder) of Windows' own System32. `%SystemRoot%` counts only when it is the
 * `\Windows` folder of a drive, any drive, as Windows may be on another than C:; else it is `C:\Windows`. So a relative
 * path, a share or a folder of any other name is never taken for the system's. A `\Windows` folder that someone made on
 * another drive would be: that takes a program that already sets this one's environment, and so runs as this user.
 * src/platform/system.ts does the same for the rest of Tabrika, and a test holds the two together. */
export function system32(env: Readonly<Record<string, string | undefined>>, program: string): string {
  const root = env.SystemRoot ?? Object.entries(env).find(([name]) => name.toUpperCase() === 'SYSTEMROOT')?.[1];
  return win32.join(root !== undefined && WINDOWS_FOLDER.test(root) ? root : 'C:\\Windows', 'System32', program);
}

/** Tabrika's own folder on Windows: %LOCALAPPDATA%\Tabrika, in the person's profile and out of its roaming part. */
export function windowsHome(env: NodeJS.ProcessEnv, home: string): string {
  const local = env.LOCALAPPDATA;
  return win32.join(local !== undefined && DRIVE.test(local) ? local : win32.join(home, 'AppData', 'Local'), 'Tabrika');
}

/** The PATH folders searched: absolute ones only (an empty or relative entry is the current folder again), and never a
 * project's `node_modules\.bin`, which npx puts first: a cloned repo's own `git.cmd` would run there. */
export function pathFolders(path: string): string[] {
  return path
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => DRIVE.test(entry))
    .map((entry) => win32.normalize(entry))
    .filter((folder) => !/(?:^|\\)node_modules\\\.bin\\?$/i.test(folder));
}

/**
 * What a `.cmd` a tool's install left runs, from the paths it names in its own folder (`%~dp0`, or npm's `%dp0%`): the
 * one Node script, run by `node`, else the one program. npm's `"%dp0%\node.exe"` is the Node it would pick, never the
 * tool. Undefined when it names neither, or more than one.
 */
export function cmdRuns(text: string, folder: string, node: string): Tool | undefined {
  const named = new Set<string>();
  for (const [, rest] of text.matchAll(/"%(?:~dp0|dp0%)\\?([^"%:]+)"/gi)) named.add(win32.resolve(folder, rest ?? ''));
  const scripts = [...named].filter((path) => SCRIPT.test(path));
  const programs = [...named].filter(
    (path) => /\.exe$/i.test(path) && win32.basename(path).toLowerCase() !== 'node.exe',
  );
  if (scripts.length === 1) return { file: node, prefix: [scripts[0] ?? ''] };
  if (scripts.length === 0 && programs.length === 1) return { file: programs[0] ?? '', prefix: [] };
  return undefined;
}

/**
 * The program `name` is on this PC, from PATH's absolute folders in order: an `.exe` runs as it is; a `.cmd` runs the
 * program or the Node script it names; a `.bat` is refused. Undefined when no folder has it; a line (for `tabrika: `)
 * when it is there in a form Tabrika does not run.
 */
export function findTool(
  name: string,
  { path, node, isFile = fileThere, read = readText }: ToolLookup,
): Tool | string | undefined {
  for (const folder of pathFolders(path)) {
    const exe = win32.join(folder, `${name}.exe`);
    if (isFile(exe)) return { file: exe, prefix: [] };
    const cmd = win32.join(folder, `${name}.cmd`);
    if (isFile(cmd)) {
      let runs: Tool | undefined;
      try {
        runs = cmdRuns(read(cmd), folder, node);
      } catch {
        runs = undefined; // an unreadable script runs nothing Tabrika can check
      }
      return runs !== undefined && isFile(runs.prefix[0] ?? runs.file)
        ? runs
        : `${cmd} runs no program Tabrika can find`;
    }
    if (isFile(win32.join(folder, `${name}.bat`))) return `${name} is a batch file, which Tabrika does not run`;
  }
  return undefined;
}

// Who runs this: whether the window is an administrator's, as whoami says it. src/platform/acl.ts asks the same.

/** Runs whoami with these arguments: what it printed, or undefined when it failed. */
export type WhoamiReader = (args: readonly string[]) => string | undefined;

export const WHOAMI_GROUPS: readonly string[] = ['/groups', '/fo', 'csv', '/nh'];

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

/** The mandatory label's level in what `whoami /groups /fo csv /nh` printed (its SID column holds `S-1-16-<level>`):
 * 8192 for a normal window, 12288 for one run as administrator, 16384 for SYSTEM. The highest when several appear. */
export function parseIntegrity(output: string): number | undefined {
  let level: number | undefined;
  for (const line of output.split(/\r?\n/).filter((text) => text.trim() !== '')) {
    const label = /^S-1-16-(\d+)$/i.exec(csvFields(line)[2]?.trim() ?? '');
    if (label?.[1] !== undefined) level = Math.max(level ?? 0, Number(label[1]));
  }
  return level;
}

/** The level from which a process runs as administrator: High, `S-1-16-12288`. */
export const HIGH_INTEGRITY = 12_288;

/** Whether this process runs as administrator; undefined when whoami gives no level. */
export function isElevated(read: WhoamiReader): boolean | undefined {
  const output = read(WHOAMI_GROUPS);
  const level = output === undefined ? undefined : parseIntegrity(output);
  return level === undefined ? undefined : level >= HIGH_INTEGRITY;
}

/** The `GIT_*` variables git keeps: who makes a commit or a tag. Any other could point git at another config, object
 * store, work tree, program folder or ssh. */
const GIT_KEPT = new Set([
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
]);

/** The environment git runs with on Windows: `env` without the `GIT_*` variables that redirect it (Windows names are
 * not case-sensitive), and with replace refs turned off, so no local ref can stand in for a release's objects. */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^GIT_/i.test(key) || GIT_KEPT.has(key.toUpperCase())) kept[key] = value;
  }
  kept.GIT_NO_REPLACE_OBJECTS = '1';
  return kept;
}

/**
 * Git for Windows' own POSIX tools folder, from where `git --exec-path` says its programs are (it may print `/`):
 * `<Git>\mingw64\libexec\git-core` (`ucrt64` in newer releases, `clangarm64` on ARM) gives `<Git>\usr\bin`. Never git.exe's own folder, nor PATH. Undefined for any other
 * layout, and for a Git at a drive's root, whose `usr\bin` would be the very folder any user may create.
 */
export function usrBinOf(execPath: string): string | undefined {
  const folder = win32.normalize(execPath.trim()).replace(/\\+$/, '');
  if (!DRIVE.test(folder)) return undefined;
  const parts = folder.split('\\');
  const [platform, libexec, core] = parts.slice(-3).map((part) => part.toLowerCase());
  if (parts.length < 5 || !['mingw64', 'ucrt64', 'clang64', 'mingw32', 'clangarm64'].includes(platform ?? ''))
    return undefined;
  if (libexec !== 'libexec' || core !== 'git-core') return undefined;
  return win32.join(parts.slice(0, -3).join('\\'), 'usr', 'bin');
}

/** Why the ssh-keygen whose OpenSSH printed `line` (`ssh -V` beside it) cannot check a signed release, or undefined
 * when it can: git checks SSH signatures with OpenSSH 8.2p1 or later. */
export function sshTooOld(line: string): string | undefined {
  const match = /OpenSSH_(?:for_Windows_)?(\d+)\.(\d+)/.exec(line);
  if (match === null) return `ssh-keygen did not say its version (${line.trim().split('\n')[0] || 'nothing'})`;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major > 8 || (major === 8 && minor >= 2)) return undefined;
  return `ssh-keygen ${major}.${minor} is too old to check a signed release (8.2 or later)`;
}

/** git's `-c` options on Windows, with Git for Windows' tools folder `usrBin`, the empty hooks folder `hooks`, and the
 * ssh-keygen that checks a signature: Git for Windows' own when none is given. */
export function windowsOptions(
  usrBin: string,
  hooks: string,
  sshKeygen: string = win32.join(usrBin, 'ssh-keygen.exe'),
): Pick<Git, 'always' | 'signing' | 'clone'> {
  // The program of every other kind of signature, which says no to all of them. git takes a signature only from a
  // program that ran and passed it, so one that is not there, or that Windows does not start, says no as well.
  const never = win32.join(usrBin, 'false.exe');
  // Line ends and the file monitor as the release has them (a rewritten byte changes the build's fingerprint, and a
  // file monitor is a program git would run), and hooks from a folder of Tabrika's own that holds none.
  const always = [
    '-c',
    'core.autocrlf=false',
    '-c',
    'core.eol=lf',
    '-c',
    'core.fsmonitor=false',
    '-c',
    `core.hooksPath=${hooks}`,
  ];
  return {
    always,
    signing: [
      '-c',
      `gpg.ssh.program=${sshKeygen}`,
      '-c',
      `gpg.program=${never}`,
      '-c',
      `gpg.openpgp.program=${never}`,
      '-c',
      `gpg.x509.program=${never}`,
    ],
    // a clone writes them into the copy's own config, so every later git there has them too
    clone: always,
  };
}

/** Windows' own ssh-keygen when it can check a signed release: it is there, and its OpenSSH (`ssh.exe -V` beside it) is
 * 8.2 or later. Microsoft signs it; nobody signs Git for Windows' own. Else why not, with what to do about it: an older
 * Windows has an older one, or none, as one whose OpenSSH was taken off. */
function ownSshKeygen(
  env: NodeJS.ProcessEnv,
  run: ToolRun,
  isFile: (path: string) => boolean,
): { keygen: string } | { why: string } {
  const folder = system32(env, 'OpenSSH');
  const [keygen, ssh] = [win32.join(folder, 'ssh-keygen.exe'), win32.join(folder, 'ssh.exe')];
  if (!isFile(keygen) || !isFile(ssh))
    return { why: 'Windows has none of its own: add "OpenSSH Client" in Windows\' Settings, Optional features' };
  const { stdout, stderr } = run(ssh, ['-V'], gitEnv(env));
  const old = sshTooOld(`${stderr}\n${stdout}`.trim());
  return old === undefined ? { keygen } : { why: `Windows' own ${old}: install Windows' updates, in Settings` };
}

/**
 * git as Tabrika runs it on Windows: `git` (an absolute path), its `-c` options, and a cleaned environment; or why it
 * cannot check a signed release. The ssh-keygen that checks one is Windows' own, else the one of Git for Windows' own
 * `usr\bin`, OpenSSH 8.2p1 or later; `false.exe` comes from that `usr\bin`.
 */
export function windowsGit(
  { git, hooks, env }: { git: string; hooks: string; env: NodeJS.ProcessEnv },
  run: ToolRun = runTool,
  isFile: (path: string) => boolean = fileThere,
): Git | string {
  const clean = gitEnv(env);
  const where = run(git, ['--exec-path'], clean);
  if (where.status !== 0)
    return `git at ${git} did not say where its programs are: install Git for Windows again, from https://git-scm.com/download/win`;
  const usrBin = usrBinOf(where.stdout);
  if (usrBin === undefined)
    return `git at ${git} is not Git for Windows (its programs are in ${where.stdout.trim()}): install Git for Windows, from https://git-scm.com/download/win`;
  const own = ownSshKeygen(env, run, isFile);
  if ('keygen' in own) return { file: git, ...windowsOptions(usrBin, hooks, own.keygen), scrub: true };
  for (const tool of ['ssh-keygen.exe', 'false.exe', 'ssh.exe']) {
    if (!isFile(win32.join(usrBin, tool)))
      return `Git for Windows has no ${tool} in ${usrBin} to check a signed release: install Git for Windows again, with its own OpenSSH, from https://git-scm.com/download/win`;
  }
  const version = run(win32.join(usrBin, 'ssh.exe'), ['-V'], clean);
  if (version.status === null)
    return `Git for Windows' own ssh-keygen, which would check a signed release, does not start on this PC. ${own.why}`;
  const old = sshTooOld(`${version.stderr}\n${version.stdout}`.trim());
  if (old !== undefined) return `${old}: update Git for Windows from https://git-scm.com/download/win`;
  return { file: git, ...windowsOptions(usrBin, hooks), scrub: true };
}

/** The empty hooks folder git is pointed at on Windows, inside Tabrika's folder `home`. */
export function hooksFolder(home: string): string {
  return win32.join(home, 'no-hooks');
}

/** Makes the hooks folder, and says what is wrong when something is in it: git would run it. */
export function makeHooksFolder(folder: string): string | undefined {
  mkdirSync(folder, { recursive: true });
  const inside = readdirSync(folder);
  return inside.length === 0 ? undefined : `${folder} must be empty, and holds ${inside[0]}: remove what is in it`;
}

/** The file the installer leaves in its own copy's `.git` folder: nothing in that copy is a person's own work, so an
 * update may put a tree left half moved back on its own release (src/update/main.ts). */
export const INSTALLED_BY = 'tabrika-installer';

export function markInstall(app: string): void {
  writeFileSync(
    join(app, '.git', INSTALLED_BY),
    'The npm installer made this copy: an update may put it back on its own signed release.\n',
  );
}

/** Errors of a file another program holds open for a moment, an antivirus reading what git wrote. */
const HELD = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** Moves `from` to `to`, trying again for about 10 seconds while another program holds a file in it; a line when it
 * stays held. Any other error is thrown. */
export function moveHeld(
  from: string,
  to: string,
  {
    rename = renameSync,
    sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    tries = 40,
  }: { rename?: (from: string, to: string) => void; sleep?: (ms: number) => unknown; tries?: number } = {},
): string | undefined {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(from, to);
      return undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!HELD.has(code)) throw error;
      if (attempt >= tries) return `another program held one of its files while it was moved into place (${code})`;
      sleep(250);
    }
  }
}

/**
 * The Tabrika an earlier Windows install runs: the folder whose `src\cli\main.ts` its `tabrika.cmd` (in `home`\bin)
 * names, read as cmd.exe reads it (`%~dp0`, `%LOCALAPPDATA%`, a doubled `%`). The path is found by its quotes, so the
 * node line setup writes now (`"<node>" "<cli>" %* & exit /b`) and the one it wrote before (no `& exit /b`) both name
 * it. Undefined with no such command, or one that runs something else.
 */
export function installedOnWindows(
  home: string,
  env: NodeJS.ProcessEnv,
  { read = readText, isFile = fileThere }: { read?: (path: string) => string; isFile?: (path: string) => boolean } = {},
): string | undefined {
  const command = win32.join(home, 'bin', 'tabrika.cmd');
  let text: string;
  try {
    text = read(command);
  } catch {
    return undefined; // no command
  }
  const own = `${win32.dirname(command)}\\`;
  for (const [, quoted] of text.matchAll(/"([^"\r\n]+)"/g)) {
    const expanded = (quoted ?? '').replace(/%~dp0|%LOCALAPPDATA%|%%/gi, (word) =>
      word === '%%' ? '%' : word.toLowerCase() === '%~dp0' ? own : (env.LOCALAPPDATA ?? word),
    );
    const path = win32.normalize(expanded);
    const cli = /\\src\\cli\\main\.ts$/i.exec(path);
    if (cli !== null && DRIVE.test(path) && isFile(path)) return path.slice(0, cli.index);
  }
  return undefined;
}
