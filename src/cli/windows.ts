// The CLI's Windows parts: the tools it runs, found by their full paths; Tabrika's folders, given to the person alone
// before the token exists; the browsers `tabrika install` opens; and the files that hold a pairing's secret.
//
// A browser is opened through PowerShell's Start-Process rather than spawned: every spawn of Tabrika's hides its
// window, and a program started hidden may show its first window hidden too. The browser's path and arguments reach
// PowerShell through the environment, never inside its script.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import {
  type AclPlace,
  aclCheck,
  currentSid,
  elevationRefusal,
  type IcaclsRunner,
  icaclsRunner,
  readAcl,
  savedGrants,
  setAcl,
} from '../platform/acl.ts';
import {
  type Command,
  cachedCommand,
  type Lookup,
  pathOf,
  readTools,
  resolveCommand,
  searchedFolders,
  spawnOptions,
  writeTools,
} from '../platform/command.ts';
import { type Env, envValue, homeFor, isDrivePath, type System, systemOf, windowsFolders } from '../platform/system.ts';
import { clipboardRun, powershellExe, type Run, regExe } from '../platform/windows.ts';
import { outside } from '../setup/windows.ts';

/** The PATH a tool is looked for in: its full-path folders, without a project's `node_modules\.bin`, which pnpm and npx
 * put first and where a cloned repo's own `git` or `agent-browser` would sit. */
export function toolPath(env: Env): string {
  return searchedFolders(pathOf(env))
    .filter((folder) => !/(?:^|\\)node_modules\\\.bin\\?$/i.test(win32.normalize(folder)))
    .join(';');
}

export interface ToolOptions {
  system: System;
  env: Env;
  /** Tabrika's folder, whose `tools.json` keeps what was found; none for a paired agent, which finds it each time. */
  home?: string;
  /** For the tests: how a file is found and read. */
  isFile?: (path: string) => boolean;
  read?: (path: string) => string;
}

/** The program `name` as Tabrika runs it: on macOS its bare name; on Windows its full path, from `tools.json` while
 * that file is there, else found on PATH and saved. A line that says what is wrong when it cannot be run. */
export function toolCommand(name: string, { system, env, home, isFile, read }: ToolOptions): Command | string {
  if (system !== 'win32') return { file: name, prefix: [] };
  const lookup: Lookup = {
    system,
    path: toolPath(env),
    ...(isFile === undefined ? {} : { isFile }),
    ...(read === undefined ? {} : { read }),
  };
  if (home === undefined) return resolveCommand(name, lookup);
  const { command, tools, changed } = cachedCommand(name, readTools(home), lookup);
  if (changed) {
    try {
      writeTools(home, tools);
    } catch {
      // a tools.json that cannot be written is found again next time
    }
  }
  return command;
}

// Tabrika's folders on Windows.

export const NO_SID = 'tabrika: could not tell which account runs this (whoami gave no SID)';

/** A path with its links and junctions followed as far as it exists: the folders that are there are read as they
 * really are, and the rest, not made yet, is added to them. */
function realOf(path: string): string {
  const rest: string[] = [];
  for (let at = resolve(path); ; ) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) return resolve(path);
      rest.unshift(basename(at));
      at = up;
    }
  }
}

/** Whether `path` is `folder` or inside it, links followed. On Windows only drive paths count, and they are compared
 * before any is read: a `\\server` path would send the person's sign-in to that server. */
export function isWithin(path: string, folder: string): boolean {
  if (sep === '\\' && !(isDrivePath(resolve(path)) && isDrivePath(resolve(folder)))) return false;
  const inner = relative(realOf(folder), realOf(path));
  return inner === '' || (inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner));
}

/** Makes each folder the person's alone, all it holds inheriting that: each must sit in the person's profile, where no
 * other standard account can own it. A new folder, or one whose list lets anyone else in, is given the person and
 * SYSTEM alone; one whose list is already so keeps it, since setting it again rewrites every entry its tree (the code,
 * its node_modules and .git) inherits. Done before the token is made in it, so the token is never readable by anyone
 * else. The one line that stops, or undefined. */
export function makePrivateFolders(
  folders: readonly string[],
  profile: string,
  sid: string,
  run: IcaclsRunner = icaclsRunner(),
  acl: AclPlace = {},
): string | undefined {
  for (const folder of folders) {
    if (!isWithin(folder, profile)) return outside(folder, profile);
    const existed = existsSync(folder);
    mkdirSync(folder, { recursive: true });
    if (existed && aclCheck(folder, sid, run, acl) === undefined) continue;
    const problem = setAcl(folder, sid, { run, place: acl });
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** How long a relay may take to answer once started on Windows: Node, whoami, icacls and an antivirus's first scan. */
export const RELAY_START_MS = 30_000;

/** The file in Tabrika's folder that says a relay was started, and when. */
export const RELAY_STARTING = 'relay-starting';

/** Whether this command may start the relay on Windows: no command started one in the last 30 seconds, which may still
 * be starting. The claim is a file made only if none is there, so of two commands at once one starts it. */
export function mayStartRelay(home: string, now: number = Date.now()): boolean {
  const marker = join(home, RELAY_STARTING);
  try {
    writeFileSync(marker, `${now}\n`, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return true; // a folder that takes no file stops no start
  }
  let since = Number.NaN;
  try {
    since = Number(readFileSync(marker, 'utf8'));
  } catch {
    // a file that cannot be read says nothing, and the relay is started
  }
  // a time to come is a clock set back, and says nothing either
  if (now - since >= 0 && now - since < RELAY_START_MS) return false;
  markRelayStarted(home, now);
  return true;
}

/** Says a relay was started now, as setup does after it stopped the old one: a command then waits for it. */
export function markRelayStarted(home: string, now: number = Date.now()): void {
  try {
    writeFileSync(join(home, RELAY_STARTING), `${now}\n`);
  } catch {
    // a command that finds no such file starts one more relay, which leaves once it cannot take the port
  }
}

/** What `tabrika install` does first on Windows, before its config makes the token: refuses a window run as
 * administrator, then makes Tabrika's folder (and TABRIKA_HOME's) the person's alone. */
export function prepareFolders(env: Env, profile: string = homedir()): string | undefined {
  const refusal = elevationRefusal('win32');
  if (refusal !== undefined) return refusal;
  const sid = currentSid();
  if (sid === undefined) return NO_SID;
  const { root } = windowsFolders(env, profile);
  const home = homeFor('win32', env, profile);
  return makePrivateFolders(root.toLowerCase() === home.toLowerCase() ? [root] : [root, home], profile, sid);
}

// The browsers on Windows.

/** Each browser `tabrika install` knows: its program, and the folder it installs in under %ProgramFiles%,
 * %ProgramFiles(x86)% or, for one person alone, %LOCALAPPDATA%. */
export const WINDOWS_BROWSERS: Readonly<Record<string, { exe: string; folder: string }>> = {
  chrome: { exe: 'chrome.exe', folder: 'Google\\Chrome\\Application' },
  brave: { exe: 'brave.exe', folder: 'BraveSoftware\\Brave-Browser\\Application' },
  edge: { exe: 'msedge.exe', folder: 'Microsoft\\Edge\\Application' },
};

/** Where Windows keeps the full path of each program installed: per person under HKCU, for everyone under HKLM. */
export const APP_PATHS = 'Software\\Microsoft\\Windows\\CurrentVersion\\App Paths';

export type Hive = 'HKCU' | 'HKLM';

/** reg's arguments that print a program's App Paths value. */
export function appPathArgs(hive: Hive, exe: string): string[] {
  return ['query', `${hive}\\${APP_PATHS}\\${exe}`, '/ve'];
}

/** The default value `reg query … /ve` printed, unquoted and with its variables expanded; undefined when it printed
 * none. The value's label is in the system's language, so the line is found by its type. */
export function regDefault(output: string, env: Env): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const value = /\sREG_(?:EXPAND_)?SZ\s+(.*\S)\s*$/.exec(line)?.[1];
    if (value === undefined) continue;
    return value.replace(/^"(.*)"$/, '$1').replace(/%([^%]+)%/g, (whole, name: string) => envValue(env, name) ?? whole);
  }
  return undefined;
}

/** Reads a program's App Paths value with reg.exe. */
export type AppPathReader = (hive: Hive, exe: string) => string | undefined;

export function appPathReader(env: Env): AppPathReader {
  return (hive, exe) => {
    const result = spawnSync(regExe(env), appPathArgs(hive, exe), spawnOptions({ encoding: 'utf8', timeout: 10_000 }));
    return result.status === 0 ? regDefault(result.stdout, env) : undefined;
  };
}

/** Where a browser may be, in the order tried: App Paths under HKCU, then HKLM, then its usual folders. */
export function browserCandidates(key: string, env: Env, readAppPath: AppPathReader): string[] {
  const browser = Object.hasOwn(WINDOWS_BROWSERS, key) ? WINDOWS_BROWSERS[key] : undefined;
  if (browser === undefined) return [];
  const found: string[] = [];
  for (const hive of ['HKCU', 'HKLM'] as const) {
    const path = readAppPath(hive, browser.exe);
    if (path !== undefined) found.push(path);
  }
  for (const variable of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
    const base = envValue(env, variable);
    if (base !== undefined && isDrivePath(base)) found.push(win32.join(base, browser.folder, browser.exe));
  }
  return found;
}

const fileThere = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** The browser's program on this PC: the first place tried that is a full path to its `.exe` and is a file. */
export function findBrowser(
  key: string,
  env: Env,
  {
    readAppPath = appPathReader(env),
    isFile = fileThere,
  }: { readAppPath?: AppPathReader; isFile?: (path: string) => boolean } = {},
): string | undefined {
  const exe = Object.hasOwn(WINDOWS_BROWSERS, key) ? WINDOWS_BROWSERS[key]?.exe : undefined;
  for (const candidate of browserCandidates(key, env, readAppPath)) {
    const path = win32.normalize(candidate);
    if (isDrivePath(path) && win32.basename(path).toLowerCase() === exe && isFile(path)) return path;
  }
  return undefined;
}

/** A profile's folder name, as chrome://version shows it ("Default", "Profile 1"): none holds a quote or a slash. */
const PROFILE = /^[^"\\/\r\n\0]+$/;

const START_BROWSER = [
  "$ErrorActionPreference = 'Stop'",
  'if ($env:TABRIKA_BROWSER_ARGS) { Start-Process -FilePath $env:TABRIKA_BROWSER_EXE -ArgumentList $env:TABRIKA_BROWSER_ARGS } else { Start-Process -FilePath $env:TABRIKA_BROWSER_EXE }',
];

/** Opens the browser on the profile, with no address: a browser takes only web and file addresses on its command
 * line, never its extensions page. A line when the profile's name cannot be one. */
export function openBrowserRun(exe: string, profile: string | undefined, env: Env): Run | string {
  if (profile !== undefined && !PROFILE.test(profile)) return `tabrika: ${profile} is not a profile's folder name`;
  return {
    file: powershellExe(env),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', START_BROWSER.join('; ')],
    env: {
      ...env,
      TABRIKA_BROWSER_EXE: exe,
      TABRIKA_BROWSER_ARGS: profile === undefined ? undefined : `--profile-directory="${profile}"`,
    },
  };
}

/** What the person does in the browser on Windows, where the page's address is typed. */
export function windowsSteps(app: string, page: string, folder: string): string {
  return `In ${app} (it opens on your profile; if it did not, open it), click the address bar, type ${page} and press Enter. Then:
  1. Turn on "Developer mode", top right.
  2. Click "Load unpacked", paste the folder in the dialog's address bar with Ctrl+V (it is on your clipboard:
     ${folder}), press Enter, then click "Select Folder".
  3. On the Tabrika card, click "Details" and turn on "Allow access to file URLs".
This is the only time: from now on Tabrika updates itself.`;
}

/** Puts the extension's folder on the clipboard, opens the browser on the profile, and says what to type and click. */
export function openExtensionsPageOnWindows(
  { app, page, exe }: { app: string; page: string; exe: string },
  folder: string,
  profile: string | undefined,
  env: Env = process.env,
): void {
  const runs = [clipboardRun(folder, env), openBrowserRun(exe, profile, env)];
  for (const run of runs) {
    if (typeof run === 'string') console.error(run);
    else spawnSync(run.file, run.args, spawnOptions({ env: run.env, stdio: 'ignore', timeout: 20_000 }));
  }
  console.log(windowsSteps(app, page, folder));
}

// Files that hold a secret: a pairing's token file and its tunnel's. A mode hides nothing on Windows, so such a file is
// drafted in Tabrika's own folder, given an access list of the person and SYSTEM alone, and only then moved to its
// place; it is read only while its list lets no one else in.

let sidOfThisProcess: string | undefined;

/** The person's SID, read once per process. */
const mySid = (): string | undefined => {
  sidOfThisProcess ??= currentSid();
  return sidOfThisProcess;
};

export interface SecretOptions {
  sid?: () => string | undefined;
  run?: IcaclsRunner;
  /** The person's profile folder, `os.homedir()` by default. */
  profile?: string;
  /** Where icacls's saved lists are read: the person's %LOCALAPPDATA% by default. */
  acl?: AclPlace;
}

/** Why a file holding a secret cannot be where it is on Windows: outside the person's profile another account may
 * make the file, stay its owner, and change it after its list was read; `icacls /save` does not say who owns it. */
export const outsideProfile = (path: string, profile: string): string =>
  `tabrika: ${path} is outside your profile folder (${profile}), where another account could make or change it: keep the token file in your profile folder`;

/** The one line that refuses a file holding a secret where another account could make or change it, or undefined: on
 * Windows it must be inside the person's profile, where no other standard account can make files. */
export function secretPlaceProblem(path: string, profile: string = homedir()): string | undefined {
  return isWithin(path, profile) ? undefined : outsideProfile(path, profile);
}

/** The lists read, by file and its change time: a change of the list, or of the file, moves that time. */
const checked = new Map<string, string | undefined>();

/** Who besides the person, SYSTEM and Administrators may read a file on Windows, said for a person; undefined when no
 * one may. A file whose list or account cannot be read counts as readable. A file outside the person's profile is not
 * read at all: this throws the line that says so. */
export function othersWhoCanRead(
  path: string,
  { sid = mySid, run, profile = homedir(), acl = {} }: SecretOptions = {},
): string | undefined {
  const misplaced = secretPlaceProblem(path, profile);
  if (misplaced !== undefined) throw new Error(misplaced);
  const stat = statSync(path, { throwIfNoEntry: false });
  const key = stat === undefined ? undefined : `${path}\0${stat.ino}\0${stat.ctimeMs}\0${stat.size}`;
  if (key !== undefined && checked.has(key)) return checked.get(key);
  const me = sid();
  if (me === undefined) return 'any account: whoami did not say which is yours';
  const saved = readAcl(path, run ?? icaclsRunner(), acl);
  if (saved === undefined) return 'accounts Tabrika cannot tell: icacls could not read its list';
  const grants = savedGrants(saved, me);
  const who = 'unreadable' in grants ? `an entry Tabrika cannot read, ${grants.unreadable}` : grants.others[0];
  // only a list that was read is kept: a failed read is tried again next time
  if (key !== undefined) checked.set(key, who);
  return who;
}

/** The files a secret's draft passes through: Node's, or the tests' stand-ins. */
export interface SecretFiles {
  /** Makes a new file holding the text, failing with EEXIST when one is there. */
  write: (path: string, text: string) => void;
  /** Gives the file a second name, failing with EEXIST when that name is taken, and EXDEV on another drive. */
  link: (from: string, to: string) => void;
  /** Moves the file to a name, over any file there; EXDEV on another drive. */
  rename: (from: string, to: string) => void;
  remove: (path: string) => void;
}

const secretFiles: SecretFiles = {
  write: (path, text) => writeFileSync(path, text, { mode: 0o600, flag: 'wx' }),
  link: linkSync,
  rename: renameSync,
  remove: (path) => rmSync(path, { force: true }),
};

export interface SecretFileOptions extends SecretOptions {
  system?: System;
  /** Replaces a file already at the path, as a remote token file's update does under its lock; otherwise the write
   * fails with EEXIST when anything is there. */
  replace?: boolean;
  /** Tabrika's own folder, where the draft is made: by default %LOCALAPPDATA%\Tabrika (or TABRIKA_HOME), made the
   * person's alone first when it is not there yet. */
  folder?: string;
  /** Gives the draft its own list, the person and SYSTEM alone with nothing inherited: `setAcl` by default. */
  setList?: (path: string, sid: string) => string | undefined;
  files?: SecretFiles;
}

/** Why a token file cannot be placed from Tabrika's folder: a file keeps its list only when it moves on one drive. */
export const sameDrive = (path: string, folder: string): string =>
  `tabrika: ${path} is on another drive than Tabrika's folder (${folder}): put the token file on the same drive as %LOCALAPPDATA%`;

/** Tabrika's folder as the place of a draft: one inside the person's profile, made theirs alone when it is new. */
function draftFolder(sid: string, run: IcaclsRunner | undefined, profile: string, acl: AclPlace): string {
  const folder = homeFor('win32', process.env);
  const problem = existsSync(folder)
    ? isWithin(folder, profile)
      ? undefined
      : outside(folder, profile)
    : makePrivateFolders([folder], profile, sid, run, acl);
  if (problem !== undefined) throw new Error(problem);
  return folder;
}

/** Writes a file that holds a secret. On macOS as `writeFileSync` with mode 600 and flag `wx` does. On Windows, where
 * a mode hides nothing, the file must be in the person's profile (`secretPlaceProblem`); the text is written whole into
 * a draft in Tabrika's own folder, which no other account can open; the draft is given its own list (the person and SYSTEM, nothing inherited), and only then takes the file's
 * name, by a link (never over a file) or, with `replace`, a rename. Both keep the file and its list, and work on one
 * drive only: on another, the draft is removed and this throws the line that says so. The draft never stays. */
export function writeSecretFile(path: string, text: string, options: SecretFileOptions = {}): void {
  const {
    system = systemOf(),
    replace = false,
    sid = mySid,
    run,
    files = secretFiles,
    profile = homedir(),
    acl = {},
  } = options;
  if (system !== 'win32') {
    writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
    return;
  }
  const misplaced = secretPlaceProblem(path, profile);
  if (misplaced !== undefined) throw new Error(misplaced);
  const me = sid();
  if (me === undefined)
    throw new Error(`tabrika: could not give ${path} to you alone: whoami did not say which account is yours`);
  const folder = options.folder ?? draftFolder(me, run, profile, acl);
  const setList =
    options.setList ??
    ((file: string, owner: string) => setAcl(file, owner, { kind: 'file', run: run ?? icaclsRunner(), place: acl }));
  const draft = join(folder, `${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.draft`);
  files.write(draft, text);
  try {
    const problem = setList(draft, me);
    if (problem !== undefined) throw new Error(problem);
    try {
      if (replace) files.rename(draft, path);
      else files.link(draft, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') throw new Error(sameDrive(path, folder));
      throw error;
    }
  } finally {
    // after a rename there is nothing left to remove; after a link, the draft's own name
    files.remove(draft);
  }
}
