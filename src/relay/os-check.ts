// The optional check at Allow (0.13.1): before the relay records an Allow, it asks the computer itself whether someone at
// it confirms: on macOS LocalAuthentication's owner check (Touch ID, or the login password), on Windows Windows Hello
// (UserConsentVerifier). Off by default; the person turns it on in the Tabrika icon's menu, and turning it off asks the
// computer first while it can ask (src/relay/allow-check.ts).
//
// Each helper is the system's own program, named by its absolute path (`/usr/bin/osascript`, the system PowerShell in
// System32) and run with its arguments as an array, never through a shell. Its script is fixed text, and the words the
// prompt shows reach it as data, never as code: on macOS as an argument of the script (`run(argv)`, after `--`, so a
// word that starts with `-` is no option), on Windows in an environment variable of PowerShell's, since `-Command` joins
// every argument after it into the script's text. A helper that fails, does not answer in 60 seconds, or answers
// anything but yes is a check that failed; Linux has none.
import { execFile } from 'node:child_process';
import type { Env } from '../platform/system.ts';
import { powershellExe } from '../platform/windows.ts';

/** How long a helper may take, the person's own prompt included: past it the check failed. */
export const OS_CHECK_MS = 60_000;

/** macOS's own AppleScript and JavaScript for Automation runner. */
export const OSASCRIPT = '/usr/bin/osascript';

/** The environment variable that carries the prompt's words to the Windows helper. */
export const TEXT_VARIABLE = 'TABRIKA_OS_CHECK_TEXT';

/** How a helper ended: its exit code (null when it could not start, was killed or timed out) and what it printed. */
export interface Ran {
  code: number | null;
  stdout: string;
}

export interface RunOptions {
  env: Env;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Runs a program with its arguments, never through a shell (tests pass a fake that records each call). */
export type OsRun = (file: string, args: readonly string[], options: RunOptions) => Promise<Ran>;

/** The program a check runs: its absolute path, its arguments, and its environment. */
export interface Helper {
  file: string;
  args: string[];
  env: Env;
}

/** Where the relay runs, how it runs a helper, and what cuts a helper short when the relay closes. */
export interface OsCheckOptions {
  env?: Env;
  signal?: AbortSignal;
}

/** The computer's helper failed: it could not start, timed out, or answered nothing this file knows. */
export class OsCheckFailed extends Error {}

/** LocalAuthentication's policy of the device owner: Touch ID, a paired watch, or the login password
 * (`LAPolicyDeviceOwnerAuthentication`, 2). */
const OWNER_POLICY = 2;

/** Whether the owner check can be asked now (`canEvaluatePolicy:error:`), with no prompt. */
const AVAILABLE_JXA = `function run() {
  ObjC.import('LocalAuthentication');
  return $.LAContext.alloc.init.canEvaluatePolicyError(${OWNER_POLICY}, Ref()) ? 'available' : 'unavailable';
}`;

/** Asks the owner check with the words of `argv[0]` (`evaluatePolicy:localizedReason:reply:`): yes only when the reply
 * says it passed; with no reply in 55 seconds the prompt is taken away and the answer is no. */
const ASK_JXA = `function run(argv) {
  ObjC.import('LocalAuthentication');
  var reason = argv[0];
  if (typeof reason !== 'string' || reason === '') return 'error';
  var context = $.LAContext.alloc.init;
  var state = { answer: '' };
  context.evaluatePolicyLocalizedReasonReply(${OWNER_POLICY}, reason, function (passed) {
    state.answer = passed === true ? 'yes' : 'no';
  });
  var limit = $.NSDate.dateWithTimeIntervalSinceNow(55);
  while (state.answer === '' && $.NSDate.date.compare(limit) < 0) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1));
  }
  if (state.answer === '') context.invalidate;
  return state.answer === 'yes' ? 'yes' : 'no';
}`;

/** The start of each Windows helper: WinRT's async answer waited on through .NET's `AsTask`, in Windows PowerShell 5.1. */
const WINRT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType = WindowsRuntime]',
  "$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1",
];

/** Whether Windows Hello can be asked now (`UserConsentVerifier.CheckAvailabilityAsync`), with no prompt. */
const AVAILABLE_PS = [
  ...WINRT,
  '$task = $asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @([Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()))',
  "if (-not $task.Wait(55000)) { throw 'no answer' }",
  '[Console]::Out.Write([string]$task.Result)',
];

/** Asks Windows Hello with the words of `TABRIKA_OS_CHECK_TEXT` (`UserConsentVerifier.RequestVerificationAsync`). */
const ASK_PS = [
  ...WINRT,
  `$text = $env:${TEXT_VARIABLE}`,
  "if (-not $text) { throw 'no text' }",
  '$task = $asTask.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @([Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($text)))',
  "if (-not $task.Wait(55000)) { throw 'no answer' }",
  '[Console]::Out.Write([string]$task.Result)',
];

/** What Windows answers when it cannot ask now (`UserConsentVerifierAvailability`): no device, none set up for this
 * user, or a policy against it. A busy device (`DeviceBusy`) is none of these: a check that failed, so it never turns
 * the check off with no prompt. */
const WINDOWS_CANNOT = new Set(['DeviceNotPresent', 'NotConfiguredForUser', 'DisabledByPolicy']);

/** PowerShell's arguments for a fixed script: no profile of the person's, no prompt of its own. */
const powershellArgs = (script: readonly string[]): string[] => [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  script.join('; '),
];

/** The helper that says whether this computer can ask now, or undefined on a system with none (Linux). */
export function availableHelper(platform: NodeJS.Platform, env: Env = process.env): Helper | undefined {
  if (platform === 'darwin') return { file: OSASCRIPT, args: ['-l', 'JavaScript', '-e', AVAILABLE_JXA], env };
  if (platform === 'win32') return { file: powershellExe(env), args: powershellArgs(AVAILABLE_PS), env };
  return undefined;
}

/** The helper that asks the person, its prompt showing `text` as it is, or undefined on a system with none. */
export function askHelper(text: string, platform: NodeJS.Platform, env: Env = process.env): Helper | undefined {
  if (platform === 'darwin') return { file: OSASCRIPT, args: ['-l', 'JavaScript', '-e', ASK_JXA, '--', text], env };
  if (platform === 'win32')
    return { file: powershellExe(env), args: powershellArgs(ASK_PS), env: { ...env, [TEXT_VARIABLE]: text } };
  return undefined;
}

/** Runs a program with no shell, no window and a time limit: its exit code and what it printed. */
export const runHelper: OsRun = (file, args, { env, timeoutMs, signal }) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        env,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        windowsHide: true,
        shell: false,
        encoding: 'utf8',
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout) => {
        // a non-zero exit carries its code; a start that failed, a kill or the time limit carries none
        const code = error === null ? 0 : typeof error.code === 'number' && error.code !== 0 ? error.code : null;
        resolve({ code, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });

/** What a helper printed, when it ended well; undefined when it failed or timed out. */
async function answerOf(helper: Helper, run: OsRun, signal: AbortSignal | undefined): Promise<string | undefined> {
  try {
    const ran = await run(helper.file, helper.args, {
      env: helper.env,
      timeoutMs: OS_CHECK_MS,
      ...(signal === undefined ? {} : { signal }),
    });
    return ran.code === 0 ? ran.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether this computer can ask the person now: true on macOS when the owner check can be evaluated, on Windows when
 * Windows Hello says Available; false when the system says it cannot, and always on Linux, which asks nothing. A helper
 * that fails, or answers anything else, throws `OsCheckFailed`: only the system's own "cannot" is a no. */
export async function osCheckAvailable(
  platform: NodeJS.Platform,
  run: OsRun = runHelper,
  options: OsCheckOptions = {},
): Promise<boolean> {
  const helper = availableHelper(platform, options.env);
  if (helper === undefined) return false;
  const answer = await answerOf(helper, run, options.signal);
  if (platform === 'darwin') {
    if (answer === 'available') return true;
    if (answer === 'unavailable') return false;
  } else {
    if (answer === 'Available') return true;
    if (answer !== undefined && WINDOWS_CANNOT.has(answer)) return false;
  }
  throw new OsCheckFailed(`tabrika: the computer's check did not answer (${helper.file})`);
}

/** Asks the person to confirm with Touch ID, the login password or Windows Hello, the prompt showing `text` as it is:
 * true only when the computer says they did. A no, a cancel, 60 seconds with no answer, a helper that fails, or a system
 * with no helper is false. */
export async function askOs(
  text: string,
  run: OsRun = runHelper,
  options: OsCheckOptions & { platform?: NodeJS.Platform } = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (text === '') return false;
  const helper = askHelper(text, platform, options.env);
  if (helper === undefined) return false;
  const answer = await answerOf(helper, run, options.signal);
  return platform === 'darwin' ? answer === 'yes' : answer === 'Verified';
}
