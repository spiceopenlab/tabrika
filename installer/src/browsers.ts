// The browsers Tabrika installs in: which one is on this computer, whether it is new enough, and the clicks only its
// person can make. The installer asks before it downloads anything, and `tabrika install` (src/cli) asks the same again.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { system32 } from './windows.ts';

/** An environment, as `process.env` or a copy of it. */
type Env = Readonly<Record<string, string | undefined>>;

export interface Browser {
  /** Its name as its maker writes it, which is its app's name on a Mac. */
  app: string;
  /** Its extensions page, which a person types in the address bar. */
  page: string;
  /** Its page that updates it. */
  update: string;
  /** Where its maker gives it. */
  download: string;
}

/** The browsers `tabrika install` knows, by the name agents give `TABRIKA_BROWSER`. */
export const INSTALLABLE: Readonly<Record<string, Browser>> = {
  chrome: {
    app: 'Google Chrome',
    page: 'chrome://extensions',
    update: 'chrome://settings/help',
    download: 'https://www.google.com/chrome/',
  },
  brave: {
    app: 'Brave Browser',
    page: 'brave://extensions',
    update: 'brave://settings/help',
    download: 'https://brave.com/download/',
  },
  edge: {
    app: 'Microsoft Edge',
    page: 'edge://extensions',
    update: 'edge://settings/help',
    download: 'https://www.microsoft.com/edge/download',
  },
};

/** The browser and the profile `install`'s arguments name: Chrome when they name none. */
export function installArgs(args: readonly string[]): { key: string; profile?: string } {
  const at = args.indexOf('--profile');
  const profile = at === -1 ? undefined : (args[at + 1] ?? '');
  const key = args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '--profile') ?? 'chrome';
  return { key: key.toLowerCase(), ...(profile === undefined ? {} : { profile }) };
}

/** The line for an install of a browser it does not know, or of a profile with no name; undefined when both are right. */
export const installUsage = ({ key, profile }: { key: string; profile?: string }): string | undefined =>
  Object.hasOwn(INSTALLABLE, key) && profile?.trim() !== ''
    ? undefined
    : `usage: tabrika install [${Object.keys(INSTALLABLE).join('|')}] [--profile "Profile 1"]`;

/** The oldest version of any of them that takes the extension: its manifest's `minimum_chrome_version`. */
export const BROWSER_MIN = 128;

const envValue = (env: Env, name: string): string | undefined =>
  env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
const isDrivePath = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path);
const fileThere = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

// On a Mac.

/** The browser's app folder on a Mac, for everyone or for this person alone; undefined when it is in neither. */
export function macApp(app: string, home: string, exists: (path: string) => boolean = existsSync): string | undefined {
  return [`/Applications/${app}.app`, join(home, 'Applications', `${app}.app`)].find((path) => exists(path));
}

// On Windows.

/** Each browser's program, and the folder it installs in under %ProgramFiles%, %ProgramFiles(x86)% or, for one person
 * alone, %LOCALAPPDATA%. */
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
    const result = spawnSync(system32(env, 'reg.exe'), appPathArgs(hive, exe), {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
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

// Its version, read from what its own installer left beside it: no browser is started to ask.

export interface VersionFiles {
  read?: (path: string) => string;
  names?: (folder: string) => string[];
}

const major = (version: string | undefined): number | undefined => {
  const number = Number.parseInt(version ?? '', 10);
  return Number.isNaN(number) ? undefined : number;
};

/** The browser's major version: on a Mac from its app's Info.plist, on Windows from the folder named after its version
 * beside its program (the newest one, as an update leaves two for a while). Undefined when neither says. */
export function browserVersion(
  place: string,
  windows: boolean,
  { read = (path) => readFileSync(path, 'utf8'), names = (folder) => readdirSync(folder) }: VersionFiles = {},
): number | undefined {
  try {
    if (!windows) {
      const plist = read(join(place, 'Contents', 'Info.plist'));
      return major(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]);
    }
    const versions = names(win32.dirname(place)).filter((name) => /^\d+(?:\.\d+){3}$/.test(name));
    return versions.length === 0 ? undefined : Math.max(...versions.map((name) => major(name) ?? 0));
  } catch {
    return undefined;
  }
}

/** A browser as it is on this computer: its app folder (Mac) or its program (Windows), and its major version. */
export interface Found {
  place: string;
  version: number | undefined;
}

/** Looks for a browser on this computer; undefined when it is not there. */
export type BrowserLook = (key: string) => Found | undefined;

export function lookFor(windows: boolean, env: Env, home: string): BrowserLook {
  return (key) => {
    const app = Object.hasOwn(INSTALLABLE, key) ? INSTALLABLE[key]?.app : undefined;
    if (app === undefined) return undefined;
    const place = windows ? findBrowser(key, env) : macApp(app, home);
    return place === undefined ? undefined : { place, version: browserVersion(place, windows) };
  };
}

/** Why the install cannot go on with this browser, and what to do; undefined when it can. `line` gives the command that
 * installs Tabrika in another one. */
export function browserProblem(
  key: string,
  { windows, look, line }: { windows: boolean; look: BrowserLook; line: (key: string) => string },
): string | undefined {
  const browser = Object.hasOwn(INSTALLABLE, key) ? INSTALLABLE[key] : undefined;
  if (browser === undefined) return undefined;
  const found = look(key);
  if (found === undefined) {
    const other = Object.keys(INSTALLABLE).find((name) => name !== key && look(name) !== undefined);
    const missing = `${browser.app} is not installed on this ${windows ? 'PC' : 'Mac'}.`;
    return other === undefined
      ? `${missing} Install it from ${browser.download}`
      : `${missing} ${INSTALLABLE[other]?.app} is: to use Tabrika there, run\n  ${line(other)}\nOr install ${browser.app} from ${browser.download}`;
  }
  if (found.version !== undefined && found.version < BROWSER_MIN)
    return `${browser.app} ${found.version} is too old: Tabrika needs ${BROWSER_MIN} or later. Open ${browser.update} in it, which updates it, then restart it.`;
  return undefined;
}

// The clicks.

/** What the person clicks in their browser, numbered, in the browser's own words: the only part of an install no
 * program can do. Windows lets none open the extensions page, so there the person types its address first. */
export function clicks({
  windows,
  app,
  page,
  folder,
}: {
  windows: boolean;
  app: string;
  page: string;
  /** The extension's folder, which the install puts on the clipboard. */
  folder: string;
}): string[] {
  const load = windows
    ? 'Click "Load unpacked". In the window that opens, click the address bar, press Ctrl+V, then Enter, then click "Select Folder".'
    : 'Click "Load unpacked". Press Cmd+Shift+G, then Cmd+V, then Enter, then click "Select".';
  const steps = [
    ...(windows ? [`In ${app}, click the address bar, type ${page} and press Enter.`] : []),
    `${windows ? 'Turn' : `On its extensions page (type ${page} if it did not open), turn`} on "Developer mode", top right, and leave it on: without it the browser turns Tabrika off.`,
    `${load} The folder is on your clipboard:\n${folder}`,
    FILE_ACCESS,
  ];
  return steps.map((step, index) => `${index + 1}. ${step.replaceAll('\n', '\n   ')}`);
}

/** The last click. The extension connects at "Load unpacked", and no program outside the browser sees this one made. */
export const FILE_ACCESS = 'On the Tabrika card, click "Details" and turn on "Allow access to file URLs".';
