// What is checked before an install changes anything, and how a stop is said: every problem at once, each with what to
// do, then the line that runs the install again. The installer and `tabrika install` ask the same questions here, and
// setup and an update ask the first one, since each can be the program an app starts.
import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { connect } from 'node:net';
import { win32 } from 'node:path';
import { isElevated, runTool, system32, type ToolRun, windowsHome } from './windows.ts';

// The lines a person pastes. On Windows PowerShell takes npm's own script first (npx.ps1, npm.ps1, agent-browser.ps1),
// which its default policy does not run. The `.cmd` beside each runs in PowerShell, in cmd and in Git Bash alike.

export const npmLine = (windows: boolean, args: string): string => `${windows ? 'npm.cmd' : 'npm'} ${args}`;

/** An argument as every terminal takes it: one that starts with `@`, such as a ref, is a variable's name to PowerShell
 * unless it is in quotes. */
const quoted = (arg: string): string =>
  /^[\w%+=:,./<>-][\w@%+=:,./<>-]*$/.test(arg) ? arg : `"${arg.replaceAll('"', '')}"`;

/** The line that runs a command through npx, at one version: it works in any terminal, whatever its PATH. */
export const npxLine = (windows: boolean, version: string, args: readonly string[]): string =>
  [windows ? 'npx.cmd' : 'npx', '--yes', `tabrika@${version}`, ...args.map(quoted)].join(' ');

/** The line that runs Tabrika's own command, for a terminal whose PATH has it. */
export const commandLine = (windows: boolean, args: readonly string[] = []): string =>
  [windows ? 'tabrika.cmd' : 'tabrika', ...args.map(quoted)].join(' ');

/** A line that names a command in backquotes, as this computer's terminal takes it. */
export const forTerminal = (windows: boolean, text: string): string =>
  windows ? text.replace(/`(tabrika|npx|npm|agent-browser) (?=\S)/g, '`$1.cmd ') : text;

/** A path as PowerShell reads it inside single quotes, where nothing is expanded, a `$` neither. To PowerShell the curly
 * quotes U+2018 to U+201B, which a folder's name may hold, end such a string as well as `'` does: each is doubled. */
export const powershellQuoted = (path: string): string => `'${path.replace(/['\u2018-\u201B]/g, '$&$&')}'`;

/** The same for zsh, bash and Git Bash. */
export const shellQuoted = (path: string): string => `'${path.replaceAll("'", `'\\''`)}'`;

/** Text under a heading or a number, each of its lines `spaces` in. */
export const indented = (text: string, spaces: number): string => text.replace(/^(?=.)/gm, ' '.repeat(spaces));

/** What stops an install before it changed anything: each problem with what to do, then the line to run again. */
export function stopText(problems: readonly string[], again: string): string {
  const heading = problems.length === 1 ? 'one thing to do first' : `${problems.length} things to do first`;
  const list = problems.map((problem, index) => `  ${index + 1}. ${indented(problem, 5).trimStart()}`);
  return `${heading}. Nothing was changed.\n${list.join('\n')}\nThen run this again:\n  ${again}`;
}

// An app Windows keeps apart. Windows gives an app from an MSIX package (the Claude desktop app, say) a private copy of
// AppData: a folder that the app, or any program it starts, makes under %LOCALAPPDATA% or %APPDATA% goes to
// %LOCALAPPDATA%\Packages\<package>\LocalCache, which the browser and the rest of Windows never see. A Tabrika installed
// there works for nobody.

/** The file calls of the check; a test gives its own. */
export interface PlaceFiles {
  make: (folder: string) => void;
  /** Where the folder really is, as Windows says it (`realpathSync.native`): Node's own reading may miss the move. */
  real: (folder: string) => string;
  remove: (folder: string) => void;
}

/** The real ones. */
export const placeFiles: PlaceFiles = {
  make: (folder) => {
    mkdirSync(folder);
  },
  real: (folder) => realpathSync.native(folder),
  remove: (folder) => rmdirSync(folder),
};

/** A package's private copy of AppData, and the package's name. */
const PRIVATE = /\\Packages\\([^\\]+)\\LocalCache(?:\\|$)/i;

/** The package whose private copy of AppData this program writes to; undefined when it writes to the person's own. It
 * makes a new folder in %LOCALAPPDATA%, asks Windows where that one really is, and takes it away: a folder that was there
 * before, Tabrika's own included, may still be the real one. A profile that was moved, or a junction, leads to any other
 * place and is no such copy; and a folder that cannot be made says nothing here, as what comes next says why. */
export function privateApp(env: NodeJS.ProcessEnv, home: string, files: PlaceFiles = placeFiles): string | undefined {
  const local = win32.dirname(windowsHome(env, home));
  const probe = win32.join(local, `tabrika-check-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    files.make(probe);
  } catch {
    return undefined;
  }
  try {
    return PRIVATE.exec(files.real(probe))?.[1];
  } catch {
    return undefined;
  } finally {
    try {
      files.remove(probe);
    } catch {
      // an antivirus that holds an empty folder for a moment leaves it there, and it changes nothing
    }
  }
}

/** What is said there: what happened, and the same command in a place that works. `what` could not be done. */
export function privateAppText(app: string, what: string, again: string): string {
  return `${what} from inside this app (${app}). Windows keeps the files this app makes in a private copy, which your browser cannot see. Nothing was changed.
Open Windows PowerShell from the Start menu and run this there:
  ${again}
In the Claude desktop app, its own Terminal panel works too. An AI agent cannot do this from here: it asks the person to.`;
}

/** The private copy of AppData a file is in, by where it really is: its package's name, and the file's folder.
 * Undefined for a file in the person's own AppData, or one that is not there. */
export function privateCopyOf(
  file: string,
  real: (path: string) => string = (path) => realpathSync.native(path),
): { app: string; folder: string } | undefined {
  try {
    const path = real(file);
    const app = PRIVATE.exec(path)?.[1];
    return app === undefined ? undefined : { app, folder: win32.dirname(path) };
  } catch {
    return undefined;
  }
}

/** How a window that runs as administrator, or that cannot tell, is said; undefined for a normal one. What Tabrika made
 * there would belong to Administrators rather than to the person. */
export function elevationProblem(env: NodeJS.ProcessEnv, run: ToolRun = runTool): string | undefined {
  const elevated = isElevated((args) => {
    const { status, stdout } = run(system32(env, 'whoami.exe'), [...args], env);
    return status === 0 ? stdout : undefined;
  });
  if (elevated === false) return undefined;
  const normal = 'Open Windows PowerShell from the Start menu with a plain click, never "Run as administrator".';
  return elevated
    ? `This window runs as administrator, and Tabrika runs in a normal window, not as administrator. ${normal}`
    : `Windows did not say whether this window runs as administrator (whoami gave no level). ${normal}`;
}

/** The port agents reach the relay on, unless the person chose another. */
export const RELAY_PORT = 9339;

/** Whether a program listens on 127.0.0.1:`port`. */
export function portTaken(port: number, waitMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const end = (taken: boolean): void => {
      socket.destroy();
      resolve(taken);
    };
    socket.setTimeout(waitMs, () => end(false));
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/** What is said of a port that another program has, with the line that names that program. */
export function portProblem(port: number, windows: boolean): string {
  return `Another program uses port ${port}, which Tabrika needs. ${whoHasPort(port, windows)}\nClose that program. If it is node, it may be a second copy of Tabrika${windows ? ', which an app such as the Claude desktop app started for itself: close that app' : ''}, then restart this ${windows ? 'PC' : 'Mac'}.`;
}

/** The line that names the program on a port, in the system's own terminal. */
export const whoHasPort = (port: number, windows: boolean): string =>
  windows
    ? `In PowerShell, this line names it:\n  Get-Process -Id (Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess`
    : `This line names it:\n  lsof -nP -iTCP:${port} -sTCP:LISTEN`;
