// What setup, uninstall and the CLI ask Windows to do, as the program and the argument list to run it with: the
// registry values the browsers and the sign-in read, the person's PATH, the clipboard and a notification. Nothing runs
// here; each builder is checked by the tests on any system, and the caller spawns it with `spawnOptions`.
//
// reg.exe and PowerShell are named by their full path in System32, never found on PATH or in the current folder.
// PowerShell's scripts are fixed text: every value they use comes from an environment variable, so a path or a message
// with a quote, a `$` or a `;` in it is never read as code.
import { win32 } from 'node:path';
import { HOST_NAME } from '../setup/files.ts';
import { type Env, envValue, isDrivePath, system32, systemRoot } from './system.ts';

/** A program to spawn with these arguments and this environment. */
export interface Run {
  file: string;
  args: string[];
  env: Record<string, string | undefined>;
}

export const regExe = (env: Env): string => system32(env, 'reg.exe');

/** Windows PowerShell 5.1, in every Windows 10 and 11. */
export const powershellExe = (env: Env): string =>
  win32.join(systemRoot(env), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** The registry folders under HKCU\Software whose NativeMessagingHosts each browser reads: Chrome its own, Edge its
 * own then Chrome's, Brave and Chromium theirs. */
export const NATIVE_HOST_BROWSERS = [
  'Google\\Chrome',
  'Microsoft\\Edge',
  'BraveSoftware\\Brave-Browser',
  'Chromium',
] as const;

export type NativeHostBrowser = (typeof NATIVE_HOST_BROWSERS)[number];

export function nativeHostKey(browser: NativeHostBrowser): string {
  return `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`;
}

/** reg's arguments that point `browser` at the host's manifest: the key's default value, a plain string. */
export function regAddHostArgs(browser: NativeHostBrowser, manifest: string): string[] {
  return ['add', nativeHostKey(browser), '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'];
}

export function regDeleteHostArgs(browser: NativeHostBrowser): string[] {
  return ['delete', nativeHostKey(browser), '/f'];
}

/** Where Windows reads what to start at the person's sign-in. */
export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE = 'TabrikaRelay';
/** Windows skips a Run value of this many characters or more. */
export const RUN_VALUE_LIMIT = 260;

/** A path as the Run value holds it: one under `%LOCALAPPDATA%` or `%USERPROFILE%` is written from that variable (the
 * value is REG_EXPAND_SZ, expanded at sign-in), which also keeps a user folder with a `%` in it out of the value. */
function expandable(path: string, env: Env): { variable: string; rest: string } {
  const normal = win32.normalize(path);
  for (const name of ['LOCALAPPDATA', 'USERPROFILE']) {
    const folder = envValue(env, name);
    if (folder === undefined || !isDrivePath(folder)) continue;
    const base = win32.normalize(folder).replace(/\\+$/, '');
    if (normal.toLowerCase().startsWith(`${base.toLowerCase()}\\`)) {
      return { variable: `%${name}%`, rest: normal.slice(base.length) };
    }
  }
  return { variable: '', rest: normal };
}

/** The Run value that starts the relay at sign-in: Node on the starter, both quoted. Refused when either is not a
 * drive path, when a `%` would be left for Windows to read as a variable, or at 260 characters or more. */
export function runValue(node: string, starter: string, env: Env): { value: string } | { problem: string } {
  const parts: string[] = [];
  for (const path of [node, starter]) {
    if (!isDrivePath(path)) return { problem: `tabrika: ${path} is not a full path, which the sign-in start needs` };
    const { variable, rest } = expandable(path, env);
    if (rest.includes('%')) {
      return { problem: `tabrika: ${path} has a % in it, which Windows would read as a variable at sign-in` };
    }
    parts.push(`"${variable}${rest}"`);
  }
  const value = parts.join(' ');
  if (value.length >= RUN_VALUE_LIMIT) {
    return {
      problem: `tabrika: the command that starts the relay at sign-in is ${value.length} characters, and Windows skips one of ${RUN_VALUE_LIMIT} or more: move Node or Tabrika to a shorter folder`,
    };
  }
  return { value };
}

/** reg's arguments that write the Run value, a string Windows expands at sign-in. */
export function regAddRunArgs(value: string): string[] {
  return ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_EXPAND_SZ', '/d', value, '/f'];
}

export function regDeleteRunArgs(): string[] {
  return ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'];
}

/** PowerShell's arguments for a fixed script: no profile of the person's, no prompt. */
function powershellArgs(script: readonly string[]): string[] {
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script.join('; ')];
}

/** The person's own PATH is changed in the registry (HKCU\Environment), never with `setx`, which cuts it at 1024
 * characters: read without expanding its variables, written back with its own kind, then the change announced to
 * open programs. Clearing a variable through .NET sends that announcement (WM_SETTINGCHANGE) and needs no compiled
 * code. Entries are compared without case or a trailing `\`, and the others are kept as they are. */
const PATH_READ = [
  "$ErrorActionPreference = 'Stop'",
  '$folder = $env:TABRIKA_BIN',
  "if (-not $folder) { throw 'TABRIKA_BIN is empty' }",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "$old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
  '$kind = [Microsoft.Win32.RegistryValueKind]::ExpandString',
  "if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }",
  "$others = @($old.Split(';') | Where-Object { $_.TrimEnd('\\') -ne $folder.TrimEnd('\\') })",
];
const PATH_ANNOUNCE = "[Environment]::SetEnvironmentVariable('TABRIKA_PATH_CHANGED', [NullString]::Value, 'User')";

const PATH_ADD = [
  ...PATH_READ,
  "if ($others.Count -eq @($old.Split(';')).Count) { if ($old.TrimEnd(';') -eq '') { $new = $folder } else { $new = $old.TrimEnd(';') + ';' + $folder }; $key.SetValue('Path', $new, $kind); " +
    `${PATH_ANNOUNCE} }`,
];

const PATH_REMOVE = [
  ...PATH_READ,
  "if ($others.Count -ne @($old.Split(';')).Count) { $key.SetValue('Path', ($others -join ';'), $kind); " +
    `${PATH_ANNOUNCE} }`,
];

/** A folder PATH can hold: a drive path with no `;`, which would split it in two. */
function pathEntryProblem(folder: string): string | undefined {
  if (!isDrivePath(folder)) return `tabrika: ${folder} is not a full path`;
  if (folder.includes(';')) return `tabrika: ${folder} has a ; in it, which PATH cannot hold`;
  return undefined;
}

/** Adds `folder` (Tabrika's `bin`) to the end of the person's own PATH, once. */
export function pathAddRun(folder: string, env: Env): Run | string {
  const problem = pathEntryProblem(folder);
  if (problem !== undefined) return problem;
  return { file: powershellExe(env), args: powershellArgs(PATH_ADD), env: { ...env, TABRIKA_BIN: folder } };
}

/** Takes `folder` out of the person's own PATH, leaving every other entry as it was. */
export function pathRemoveRun(folder: string, env: Env): Run | string {
  const problem = pathEntryProblem(folder);
  if (problem !== undefined) return problem;
  return { file: powershellExe(env), args: powershellArgs(PATH_REMOVE), env: { ...env, TABRIKA_BIN: folder } };
}

/** Puts `text` on the clipboard (the extension's folder, for the browser's Load unpacked dialog). */
export function clipboardRun(text: string, env: Env): Run {
  return {
    file: powershellExe(env),
    args: powershellArgs(['Set-Clipboard -Value $env:TABRIKA_CLIP']),
    env: { ...env, TABRIKA_CLIP: text },
  };
}

/** Windows PowerShell's own app id, under which a script's notification shows without registering one of Tabrika's. */
const POWERSHELL_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';

const TOAST = [
  "$ErrorActionPreference = 'Stop'",
  '$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$lines = $xml.GetElementsByTagName('text')",
  '$null = $lines.Item(0).AppendChild($xml.CreateTextNode($env:TABRIKA_TOAST_TITLE))',
  '$null = $lines.Item(1).AppendChild($xml.CreateTextNode($env:TABRIKA_TOAST_TEXT))',
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${POWERSHELL_APP_ID}').Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
];

/** Shows a notification with a title and a line of text. */
export function toastRun(title: string, text: string, env: Env): Run {
  return {
    file: powershellExe(env),
    args: powershellArgs(TOAST),
    env: { ...env, TABRIKA_TOAST_TITLE: title, TABRIKA_TOAST_TEXT: text },
  };
}
