// How Tabrika finds a program it runs (git, pnpm, agent-browser, claude, codex), and how it runs one: without a shell.
//
// On Windows a program found by its bare name is dangerous twice over: Windows looks in the current folder before PATH
// (so an `agent-browser.exe` inside a cloned repo would run with the relay token in its environment), and npm installs
// most tools as `.cmd` scripts, which Node runs only through `cmd.exe` (CVE-2024-27980), where `&`, `|` and `%` in an
// argument run commands. So on Windows a program is resolved once to an absolute path, from absolute PATH folders
// only: an `.exe` runs as it is, a `.cmd` runs the `.exe` or the Node script it names from its own folder, and
// anything else is refused. On macOS the bare name is kept: the system never searches the current folder there, and
// nothing is run through a shell.
import type { SpawnOptions, SpawnSyncOptions } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { type Env, envValue, isDrivePath, type System } from './system.ts';

/** A program to run as `spawn(file, [...prefix, ...args], spawnOptions(…))`. */
export interface Command {
  file: string;
  prefix: string[];
}

export interface Lookup {
  system: System;
  /** The PATH to search (`pathOf(env)`). */
  path: string;
  /** The Node that runs a script a `.cmd` names: by default the one running Tabrika, `process.execPath`. */
  node?: string;
  isFile?: (path: string) => boolean;
  read?: (path: string) => string;
}

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** The PATH of an environment: on Windows the variable is `Path`, and a copy of `process.env` keeps that case. */
export function pathOf(env: Env): string {
  return envValue(env, 'PATH') ?? '';
}

/** The folders of a Windows PATH that are searched: drive-absolute ones only, never a project's `node_modules\.bin`. An
 * empty entry, `.` or `bin` is the current folder again, a root-relative `\x` lands on the current folder's drive, and
 * a `\\server` entry would send the person's sign-in to that server; pnpm, npm and npx put the project's
 * `node_modules\.bin` first, where a cloned repo's own `git` or `agent-browser` would run with the relay token. */
export function searchedFolders(path: string): string[] {
  return path
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(isDrivePath)
    .map((folder) => win32.normalize(folder))
    .filter((folder) => !/(?:^|\\)node_modules\\\.bin\\?$/i.test(folder));
}

/** What a `.cmd` from a tool's install runs, named from its own folder and followed by the arguments (`%*`):
 * agent-browser's postinstall `"%~dp0\…\agent-browser.exe" %*`, npm's `"%dp0%\…\x.js" %*`, pnpm's and Corepack's
 * `"%~dp0\…\x.cjs" %*`. A path with a drive, a variable or a character no file name holds is never one. */
const SHIM_TARGET = /"%(?:~dp0|dp0%)\\?([^"%:*?<>|\r\n]+?\.(?:exe|js|cjs|mjs))"[ \t]+%\*/gi;

/** The one path, relative to the `.cmd`'s folder, a `.cmd`'s text runs with its arguments; undefined when it names
 * none, or more than one. */
export function shimTarget(text: string): string | undefined {
  const named = [...text.matchAll(SHIM_TARGET)].map((match) => match[1] ?? '');
  // pnpm's names its script twice, once for a node.exe beside it and once for Node on PATH: the same script.
  if (new Set(named.map((target) => target.toLowerCase())).size !== 1) return undefined;
  return named[0];
}

/** The command that runs `target`, an `.exe` or a Node script. */
function commandFor(target: string, node: string): Command {
  return /\.exe$/i.test(target) ? { file: target, prefix: [] } : { file: node, prefix: [target] };
}

/** A tool's name as Tabrika runs it: a bare name, never a path or a name with its extension. */
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The program `name` is on this computer, or the one line that says what is wrong. */
export function resolveCommand(name: string, lookup: Lookup): Command | string {
  if (lookup.system !== 'win32') return { file: name, prefix: [] };
  if (!TOOL_NAME.test(name)) return `tabrika: ${name} is not a program name Tabrika runs`;
  const exists = lookup.isFile ?? isFile;
  const read = lookup.read ?? ((path: string) => readFileSync(path, 'utf8'));
  const node = lookup.node ?? process.execPath;
  // The first folder with the program wins, as in the person's own shell: a batch file there is refused, never skipped
  // for another folder's program.
  for (const folder of searchedFolders(lookup.path)) {
    const exe = win32.join(folder, `${name}.exe`);
    if (exists(exe)) return { file: exe, prefix: [] };
    const cmd = win32.join(folder, `${name}.cmd`);
    if (exists(cmd)) {
      const target = shimTarget(read(cmd));
      if (target === undefined) return `tabrika: ${cmd} runs nothing Tabrika can run without a shell`;
      const path = win32.join(folder, target);
      if (!exists(path)) return `tabrika: ${cmd} runs ${path}, which is not there`;
      return commandFor(path, node);
    }
    if (exists(win32.join(folder, `${name}.bat`)))
      return `tabrika: ${name} is a batch file, which Tabrika does not run`;
  }
  return `tabrika: ${name} is not installed (not found on PATH)`;
}

/** The arguments to spawn `command` with. */
export function argsOf(command: Command, args: readonly string[]): string[] {
  return [...command.prefix, ...args];
}

type AnySpawnOptions = SpawnOptions | SpawnSyncOptions;

/** The options of every spawn Tabrika makes: no console window on Windows, and never a shell, whatever is passed. */
export function spawnOptions<T extends AnySpawnOptions = Record<never, never>>(
  options?: T & { shell?: never; windowsHide?: never },
): Omit<T, 'shell' | 'windowsHide'> & { windowsHide: true } {
  const { shell: _shell, windowsHide: _hide, ...rest } = (options ?? {}) as T;
  return { ...rest, windowsHide: true };
}

// The tools found, kept in `tools.json` in Tabrika's folder, so a tool is resolved once rather than at every command.
// The file is the person's alone, like the token beside it; a path in it is still used only while it is a file, and
// an entry that is not a drive path to an `.exe` or a Node script is dropped and resolved again.

export const TOOLS_FILE = 'tools.json';

/** Each tool's name, and the `.exe` or the Node script it runs. */
export type Tools = Record<string, string>;

export interface ToolsFiles {
  /** The file's text, or undefined when there is none or it cannot be read. */
  read: (path: string) => string | undefined;
  write: (path: string, text: string) => void;
}

const toolsFiles: ToolsFiles = {
  read: (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  // Written beside and moved into place, so a command reading it at the same time sees the old file or the new one.
  write: (path, text) => {
    mkdirSync(win32.dirname(path), { recursive: true });
    const next = `${path}.${process.pid}.next`;
    writeFileSync(next, text);
    renameSync(next, path);
  },
};

const TOOL_TARGET = /\.(?:exe|js|cjs|mjs)$/i;

/** The tools saved in `home`; none when the file is missing or not what Tabrika writes. */
export function readTools(home: string, files: ToolsFiles = toolsFiles): Tools {
  const text = files.read(win32.join(home, TOOLS_FILE));
  if (text === undefined) return {};
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return {};
  const tools: Tools = {};
  for (const [name, target] of Object.entries(saved)) {
    if (TOOL_NAME.test(name) && typeof target === 'string' && isDrivePath(target) && TOOL_TARGET.test(target))
      tools[name] = target;
  }
  return tools;
}

export function writeTools(home: string, tools: Tools, files: ToolsFiles = toolsFiles): void {
  files.write(win32.join(home, TOOLS_FILE), `${JSON.stringify(tools, null, 2)}\n`);
}

/** The program `name`, from the saved tools while its file is still there, else resolved again; `tools` is what to
 * save, `changed` whether it differs from what was passed. */
export function cachedCommand(
  name: string,
  saved: Tools,
  lookup: Lookup,
): { command: Command | string; tools: Tools; changed: boolean } {
  if (lookup.system !== 'win32') return { command: { file: name, prefix: [] }, tools: saved, changed: false };
  const exists = lookup.isFile ?? isFile;
  const node = lookup.node ?? process.execPath;
  const target = Object.hasOwn(saved, name) ? saved[name] : undefined;
  if (target !== undefined && exists(target))
    return { command: commandFor(target, node), tools: saved, changed: false };
  const command = resolveCommand(name, lookup);
  const tools = { ...saved };
  delete tools[name];
  if (typeof command !== 'string') tools[name] = command.prefix[0] ?? command.file;
  return { command, tools, changed: tools[name] !== target };
}
