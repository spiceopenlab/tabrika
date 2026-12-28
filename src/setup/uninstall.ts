// `tabrika uninstall`: takes away what setup put on this Mac or PC, found by looking, and only what is Tabrika's own:
// the files it names in its state folder (never the folder's other contents), the links that point into this code
// folder, the host entries it wrote; on Windows also the registry values, the relay's start at sign-in and the
// command's folder on the PATH. It says what only the person can take away: the extension in each browser (a browser
// lets no program remove an extension) and the code folder.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { npmLine, powershellQuoted } from '../../installer/src/checks.ts';
import { RELAY_STARTING, toolCommand } from '../cli/windows.ts';
import { argsOf, type Command, spawnOptions, TOOLS_FILE } from '../platform/command.ts';
import type { Env, WindowsFolders } from '../platform/system.ts';
import {
  NATIVE_HOST_BROWSERS,
  nativeHostKey,
  pathRemoveRun,
  RUN_KEY,
  RUN_VALUE,
  regDeleteHostArgs,
  regDeleteRunArgs,
  regExe,
  type Run as WindowsRun,
} from '../platform/windows.ts';
import { LOCK, leftoverLocks, TAKING } from '../update/lock.ts';
import { copiesIn } from '../update/pnpm.ts';
import { UNFINISHED } from '../update/unfinished.ts';
import { OPT_OUT, SIGNERS } from '../update/update.ts';
import { BROWSER_FOLDERS, HOST_NAME, RELAY_LABEL, SKILL_FOLDERS } from './files.ts';

/** The files Tabrika writes in its state folder (src/relay/config.ts, src/relay/memory.ts, src/setup/main.ts,
 * src/relay/pairing.ts, src/relay/hubs.ts, src/relay/devices.ts, src/relay/files.ts, src/cli/main.ts, src/cli/drivers.ts,
 * src/update), and nothing else of it but the copies of pnpm an update that did not finish keeps and what an update that
 * died left of its lock, whose names change (src/update).
 * `agents` holds each agent's files: `<agent>.connected`, `<agent>.closed`, and its own driver's `<agent>.driver.json`
 * and `<agent>.driver-tabs.json` (src/driver/info.ts); `driver` picks the own driver. Removing pairings.json with the relay
 * ends every pairing. */
export const STATE_FILES: readonly string[] = [
  'token',
  'port',
  'host',
  SIGNERS,
  'relay.sock',
  'memory.json',
  'memory.json.new',
  'pairings.json',
  'hubs.json',
  'devices.json',
  'uploads',
  'agents',
  'driver',
  LOCK,
  TAKING,
  UNFINISHED,
  'update-checked',
  OPT_OUT,
];

/** The files and folders Tabrika writes in its folder on Windows besides those: the host and its manifest, the tools
 * found, the extension link's port, git's empty hooks folder, the logs and when a relay was last started. */
export const WINDOWS_STATE_FILES: readonly string[] = [
  'host.bat',
  `${HOST_NAME}.json`,
  TOOLS_FILE,
  'link-port',
  'no-hooks',
  'logs',
  RELAY_STARTING,
];

/** The files above that hold what a person added or an agent sent (0.29.0): what each is, and what to do before it goes,
 * where something of it is worth keeping. */
const OF_THE_PERSON: Readonly<Record<string, Omit<Part, 'path'>>> = {
  'hubs.json': {
    what: 'your list of hubs',
    first:
      'Note their addresses first (`tabrika meeting-point` shows them) if you want them back: each is added by hand.',
  },
  'devices.json': {
    what: 'the phones and other browsers you added',
    first:
      "Remove each on Tabrika's page first, and its hub deletes what it keeps for them at once, not up to 90 days later.",
  },
  uploads: { what: 'copies of the files paired agents sent to upload' },
};

export interface Where {
  /** The person's home folder. */
  user: string;
  /** Tabrika's own folder (~/.tabrika, or TABRIKA_HOME). */
  state: string;
  /** The code folder this command runs from: never removed (the person deletes it, as the list says). */
  root: string;
}

export interface Part {
  path: string;
  what: string;
  /** What the person may want to do before it is removed. */
  first?: string;
}

/** The parts as `tabrika uninstall` lists them, before anything is removed. `said`: a line with its commands as this
 * computer's terminal takes them. */
export const listing = (parts: readonly Part[], said: (line: string) => string = (line) => line): string[] =>
  parts.flatMap(({ what, path, first }) => [
    `  ${what}: ${path}`,
    ...(first === undefined ? [] : [`    ${said(first)}`]),
  ]);

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Whether `inner` is `outer` or inside it. On Windows a path on another drive is relative to none, and stays absolute. */
const within = (inner: string, outer: string): boolean => {
  const path = relative(outer, inner);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep) && !isAbsolute(path));
};

/** Why the state folder cannot be Tabrika's own, or undefined when it can: a folder that holds the home folder, the
 * home folder itself, or the code folder. */
export function stateProblem({ user, state, root }: Where): string | undefined {
  const [home, folder, code] = [real(user), real(state), real(root)];
  if (within(home, folder)) return `${state} is, or holds, the home folder`;
  if (folder === code) return `${state} is the code folder`;
  return undefined;
}

/** A link that points at `target`, this code folder's own. */
const linkTo = (path: string, target: string): boolean => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isSymbolicLink() === true && real(resolve(dirname(path), readlinkSync(path))) === real(target);
};

const ours = (manifest: string): boolean => {
  try {
    return (JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }).name === HOST_NAME;
  } catch {
    return false;
  }
};

/** What Tabrika put on this Mac. The state folder's files are left out when the folder cannot be its own. */
export function installedParts(where: Where): Part[] {
  const { user, state, root } = where;
  const library = join(user, 'Library');
  const parts: Part[] = [];
  const job = join(library, 'LaunchAgents', `${RELAY_LABEL}.plist`);
  if (existsSync(job)) parts.push({ path: job, what: 'the relay job (stopped first)' });
  for (const [browser, folder] of Object.entries(BROWSER_FOLDERS)) {
    const manifest = join(library, 'Application Support', folder, 'NativeMessagingHosts', `${HOST_NAME}.json`);
    if (ours(manifest)) parts.push({ path: manifest, what: `the native host's entry in ${browser}` });
  }
  const command = join(user, '.local/bin/tabrika');
  if (linkTo(command, join(root, 'src/cli/main.ts'))) parts.push({ path: command, what: 'the tabrika command' });
  for (const folder of SKILL_FOLDERS) {
    const link = join(user, folder, 'tabrika');
    if (linkTo(link, join(root, 'skills/tabrika'))) parts.push({ path: link, what: "the agents' skill" });
  }
  if (stateProblem(where) === undefined) {
    const code = real(root);
    for (const name of [...STATE_FILES, ...copiesIn(state), ...leftoverLocks(state)]) {
      const path = join(state, name);
      // a name of the list that is the code folder, or holds it, stays
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && !within(code, real(path))) {
        parts.push({ path, ...(OF_THE_PERSON[name] ?? { what: "Tabrika's state (token, memory, settings)" }) });
      }
    }
  }
  for (const log of ['tabrika-relay.log', 'tabrika-update.log']) {
    const path = join(library, 'Logs', log);
    if (existsSync(path)) parts.push({ path, what: 'a log' });
  }
  return parts;
}

/** Runs a command: whether it worked, and what it printed. A test gives its own. */
export type Run = (command: string, args: string[]) => { ok: boolean; out: string };

const run: Run = (command, args) => {
  const result = spawnSync(command, args, spawnOptions({ encoding: 'utf8', timeout: 20_000 }));
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

/** Takes the parts away, the relay stopped first, and this folder's MCP server out of Claude Code and Codex (only the
 * one `tabrika mcp add` made: a server of another name or command stays). The relay job stays when it cannot be
 * stopped. Returns what it did and what it could not do. */
export function removeParts(
  parts: Part[],
  { uid, state, root }: { uid: number; state: string; root: string },
  runner: Run = run,
): { done: string[]; failed: string[] } {
  const done: string[] = [];
  const failed: string[] = [];
  let keep: string | undefined;
  const job = parts.find(({ path }) => path.endsWith(`${RELAY_LABEL}.plist`));
  if (job !== undefined) {
    const target = `gui/${uid}/${RELAY_LABEL}`;
    const stopped = runner('launchctl', ['bootout', target]).ok || !runner('launchctl', ['print', target]).ok;
    if (!stopped) {
      keep = job.path;
      failed.push(`could not stop the relay: run  launchctl bootout ${target}  then  tabrika uninstall --yes  again`);
    }
  }
  for (const { path, what } of parts) {
    if (path === keep) continue;
    rmSync(path, { recursive: true, force: true });
    done.push(`removed ${what}: ${path}`);
  }
  try {
    rmdirSync(state); // only when nothing else is left in it
    done.push(`removed the empty folder ${state}`);
  } catch {}
  removeMcpServers(root, runner, done, failed);
  return { done, failed };
}

/** Takes this folder's MCP server out of Claude Code and Codex: only the one `tabrika mcp add` made. */
function removeMcpServers(root: string, runner: Run, done: string[], failed: string[]): void {
  const server = join(root, 'src/mcp/main.ts');
  const clients: [string, string, string[]][] = [
    ['claude', 'Claude Code', ['--scope', 'user']],
    ['codex', 'Codex', []],
  ];
  for (const [client, name, scope] of clients) {
    if (!runner(client, ['mcp', 'get', 'tabrika']).out.includes(server)) continue;
    if (runner(client, ['mcp', 'remove', ...scope, 'tabrika']).ok)
      done.push(`removed the tabrika MCP server from ${name}`);
    else failed.push(`could not remove the tabrika MCP server from ${name}: run  ${client} mcp remove tabrika`);
  }
}

const REMOVE_EXTENSION =
  "In each browser with Tabrika, open its extensions page (chrome://extensions, brave://extensions, edge://extensions) and click Remove on Tabrika's card: a browser lets only you remove an extension.";

/** The code folders this command leaves: the one it runs from, and each older copy the installer set aside beside it
 * (installer/src/release.ts, `asideOf`). */
export function codeFolders(
  root: string,
  names: (folder: string) => string[] = (folder) => readdirSync(folder),
): string[] {
  const aside = `${basename(root)}.old-`;
  let beside: string[] = [];
  try {
    beside = names(dirname(root)).filter(
      (name) => name.startsWith(aside) && /^\d+\.\d+\.\d+/.test(name.slice(aside.length)),
    );
  } catch {
    // a folder that cannot be listed names none
  }
  return [root, ...beside.sort().map((name) => join(dirname(root), name))];
}

/** The npm packages an install may have added, which npm alone takes away. */
const packagesStay = (windows: boolean): string =>
  `The npm packages stay, if you installed them. Tabrika's own installer: ${npmLine(windows, 'uninstall --global tabrika')}\nagent-browser, unless you use it elsewhere: ${npmLine(windows, 'uninstall --global agent-browser')}${windows ? '' : ' (or: brew uninstall agent-browser)'}`;

/** What only the person can do, after. */
export function leftToPerson(root: string): string[] {
  return [
    REMOVE_EXTENSION,
    `Tabrika's code stays, as this command runs from it. Delete it with\n  rm -rf ${codeFolders(root)
      .map((folder) => `"${folder}"`)
      .join(' ')}`,
    packagesStay(false),
    'If you added ~/.local/bin to your PATH for Tabrika alone, take that line out of ~/.zprofile.',
  ];
}

// On Windows.

/** What a part on Windows is, which says how it is taken away. */
export type WindowsPartKind = 'host' | 'run' | 'path' | 'link' | 'file';

export interface WindowsPart extends Part {
  kind: WindowsPartKind;
}

export interface WindowsWhere extends Where {
  folders: WindowsFolders;
  env: Env;
}

/** Runs reg or PowerShell: whether it worked, and what it printed. A test gives its own. */
export type WindowsRunner = (run: WindowsRun) => { ok: boolean; out: string };

const windowsRun: WindowsRunner = ({ file, args, env }) => {
  const result = spawnSync(file, args, spawnOptions({ env, encoding: 'utf8', timeout: 30_000 }));
  return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
};

/** What Tabrika put on this PC: the registry values reg finds, the command and its folder on the PATH, the junctions
 * that link this folder's skill, and the state folder's files, left out when the folder cannot be its own. */
export function windowsParts(where: WindowsWhere, runner: WindowsRunner = windowsRun): WindowsPart[] {
  const { user, state, root, folders, env } = where;
  const reg = regExe(env);
  const parts: WindowsPart[] = [];
  for (const browser of NATIVE_HOST_BROWSERS) {
    const key = nativeHostKey(browser);
    if (runner({ file: reg, args: ['query', key, '/ve'], env: { ...env } }).ok)
      parts.push({ path: key, what: `the native host's value for ${browser}`, kind: 'host' });
  }
  if (runner({ file: reg, args: ['query', RUN_KEY, '/v', RUN_VALUE], env: { ...env } }).ok) {
    parts.push({
      path: `${RUN_KEY}\\${RUN_VALUE}`,
      what: "the relay's start at sign-in (the relay stopped first)",
      kind: 'run',
    });
  }
  for (const name of ['tabrika.cmd', 'tabrika']) {
    const path = join(folders.bin, name);
    if (existsSync(path)) parts.push({ path, what: 'the tabrika command', kind: 'file' });
  }
  if (existsSync(folders.bin))
    parts.push({ path: folders.bin, what: "the command's folder on your PATH", kind: 'path' });
  for (const folder of SKILL_FOLDERS) {
    const link = join(user, folder, 'tabrika');
    if (linkTo(link, join(root, 'skills/tabrika'))) parts.push({ path: link, what: "the agents' skill", kind: 'link' });
  }
  if (stateProblem(where) === undefined) {
    const code = real(root);
    for (const name of [...STATE_FILES, ...copiesIn(state), ...leftoverLocks(state), ...WINDOWS_STATE_FILES]) {
      const path = join(state, name);
      if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && !within(code, real(path))) {
        const what = OF_THE_PERSON[name] ?? { what: "Tabrika's state (token, memory, settings, logs)" };
        parts.push({ path, ...what, kind: 'file' });
      }
    }
  }
  return parts;
}

/** Takes a junction or a link away, never what it points at. */
function removeLink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    rmdirSync(path); // a junction a system will not unlink: removing it as a folder leaves its target as it is
  }
}

/** Runs a tool by the full path it has on this PC, as `removeMcpServers` asks; a tool not found answers nothing. */
function byTool(runner: WindowsRunner, tool: (name: string) => Command | string, env: Env): Run {
  return (name, args) => {
    const command = tool(name);
    if (typeof command === 'string') return { ok: false, out: '' };
    return runner({ file: command.file, args: argsOf(command, args), env: { ...env } });
  };
}

/** Takes the parts away on Windows, and this folder's MCP server out of Claude Code and Codex. The caller stops the
 * relay first (`POST /stop`); when it could not, the relay's start at sign-in stays and the line says so. A file
 * another program still holds is said, and the rest goes on. */
export function removeWindowsParts(
  parts: WindowsPart[],
  { state, root, folders, env, relayStopped }: Omit<WindowsWhere, 'user'> & { relayStopped: boolean },
  runner: WindowsRunner = windowsRun,
  tool: (name: string) => Command | string = (name) => toolCommand(name, { system: 'win32', env }),
): { done: string[]; failed: string[] } {
  const done: string[] = [];
  const failed: string[] = [];
  const reg = regExe(env);
  const kept = (what: string, why: string): void => void failed.push(`could not remove ${what}: ${why}`);
  for (const { path, what, kind } of parts) {
    if (kind === 'run') {
      if (!relayStopped) {
        failed.push(
          'could not stop the relay, so its start at sign-in stays: sign out and in, then run  tabrika.cmd uninstall --yes  again',
        );
        continue;
      }
      if (runner({ file: reg, args: regDeleteRunArgs(), env: { ...env } }).ok) done.push(`removed ${what}: ${path}`);
      else kept(what, 'reg could not delete it');
    } else if (kind === 'host') {
      const browser = NATIVE_HOST_BROWSERS.find((name) => nativeHostKey(name) === path);
      if (browser !== undefined && runner({ file: reg, args: regDeleteHostArgs(browser), env: { ...env } }).ok)
        done.push(`removed ${what}: ${path}`);
      else kept(what, 'reg could not delete it');
    } else if (kind === 'path') {
      const change = pathRemoveRun(path, env);
      if (typeof change === 'string') kept(what, change);
      else if (runner(change).ok) done.push(`removed ${what}: ${path}`);
      else kept(what, 'PowerShell could not change your PATH');
    } else {
      try {
        if (kind === 'link') removeLink(path);
        else rmSync(path, { recursive: true, force: true, maxRetries: 5 });
        done.push(`removed ${what}: ${path}`);
      } catch (error) {
        kept(what, `${(error as Error).message}`);
      }
    }
  }
  // each folder Tabrika made, once nothing else is left in it
  for (const folder of new Set([folders.bin, state, folders.root])) {
    if (!existsSync(folder)) continue;
    try {
      rmdirSync(folder);
      done.push(`removed the empty folder ${folder}`);
    } catch {}
  }
  removeMcpServers(root, byTool(runner, tool, env), done, failed);
  return { done, failed };
}

/** What only the person can do, after, on Windows. */
export function leftToPersonOnWindows(root: string, state: string): string[] {
  const after =
    within(root, state) && real(root) !== real(state) ? `\n  Remove-Item -LiteralPath ${powershellQuoted(state)}` : '';
  const folders = codeFolders(root).map(powershellQuoted).join(', ');
  return [
    REMOVE_EXTENSION,
    `Tabrika's code stays, as this command runs from it. Delete it in PowerShell with\n  Remove-Item -Recurse -Force -LiteralPath ${folders}${after}`,
    packagesStay(true),
    'Open a new terminal: one open now keeps the PATH it started with.',
  ];
}
