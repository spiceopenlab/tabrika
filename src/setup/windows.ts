// Setup on Windows, as values: the files that put Tabrika on a PC (the host the browsers start, its manifest, the
// `tabrika` command for PowerShell, cmd and Git Bash) and the runs that register them (the four browsers' host values,
// the relay's start at sign-in, the command's folder on the person's PATH). Setup (src/setup/main.ts) writes the files
// and spawns the runs; the tests check them on any system.
//
// cmd.exe reads a batch file in the console's code page and expands `%` before it reads quotes, and `!` too where a
// registry setting turns delayed expansion on. So each batch file here is plain ASCII with CRLF line ends and no byte
// order mark, turns delayed expansion off, quotes every path and doubles every `%` in it, and writes a path whose name
// is not ASCII from %LOCALAPPDATA%, which Windows expands with the path's own letters.
import { win32 } from 'node:path';
import { isInside } from '../platform/acl.ts';
import { type Env, envValue, isDrivePath, type WindowsFolders } from '../platform/system.ts';
import {
  NATIVE_HOST_BROWSERS,
  pathAddRun,
  type Run,
  regAddHostArgs,
  regAddRunArgs,
  regExe,
  runValue,
} from '../platform/windows.ts';
import { HOST_NAME, hostManifest, SKILL_FOLDERS } from './files.ts';

/** Printable ASCII: what a batch file holds whatever the console's code page. */
const ASCII = /^[\x20-\x7e]*$/;

/** A path as a batch file holds it inside quotes, or the one line that says why it cannot hold it. */
export function batchPath(path: string, env: Env): { text: string } | { problem: string } {
  if (!isDrivePath(path) || /["\r\n\0]/.test(path)) return { problem: `tabrika: ${path} is not a full path` };
  const normal = win32.normalize(path);
  const doubled = (text: string): string => text.replaceAll('%', '%%');
  if (ASCII.test(normal)) return { text: doubled(normal) };
  const local = envValue(env, 'LOCALAPPDATA');
  if (local !== undefined && isDrivePath(local) && isInside(normal, local)) {
    const rest = normal.slice(win32.normalize(local).replace(/\\+$/, '').length);
    if (ASCII.test(rest)) return { text: `%LOCALAPPDATA%${doubled(rest)}` };
  }
  return {
    problem: `tabrika: ${path} has letters a batch file cannot hold and is not in %LOCALAPPDATA%: move it to a folder whose name has only A to Z, digits and punctuation`,
  };
}

/** A batch file of these lines: CRLF after each. Every line must already be ASCII. */
export function batchFile(lines: readonly string[]): string {
  for (const line of lines) if (!ASCII.test(line)) throw new Error(`not ASCII: ${line}`);
  return lines.map((line) => `${line}\r\n`).join('');
}

/** The line of a batch file that runs Node on a script, both quoted. cmd.exe reads a batch file again after each
 * command, from where it stopped: one that uninstall removed or setup rewrote meanwhile would say "The batch file cannot
 * be found." or run half a line. It parses a whole line before it runs it, so each batch here ends on this line, in its
 * own way, without reading the file again. */
function nodeLine(node: string, script: string, env: Env): { text: string } | { problem: string } {
  const parts: string[] = [];
  for (const path of [node, script]) {
    const held = batchPath(path, env);
    if ('problem' in held) return held;
    parts.push(`"${held.text}"`);
  }
  return { text: parts.join(' ') };
}

/** The native messaging host the browsers start: Node on the host's code, by full paths, since a browser starts it
 * without the person's PATH, and reads no exit code of it. */
export function hostBat(node: string, entry: string, env: Env): { text: string } | { problem: string } {
  const line = nodeLine(node, entry, env);
  if ('problem' in line) return line;
  return {
    text: batchFile([
      '@echo off',
      "rem The Tabrika native messaging host, written by Tabrika's setup.",
      'setlocal DisableDelayedExpansion',
      `${line.text} & exit /b`,
    ]),
  };
}

/** The `tabrika` command PowerShell and cmd run: Node on the CLI, with the arguments as they were typed. Its exit code
 * is Node's for whoever started it. `exit /b` with no number is not enough for that: a program that starts the batch
 * itself, as PowerShell does, then gets 0 from cmd.exe whatever Node ended with. So the line ends the batch first, by
 * going to a label that is not there, and Node runs as cmd.exe's own last command, whose code cmd.exe ends with: the
 * line npm's own launchers have (npm.cmd, npx.cmd). It has their one fault too: where the caller turned cmd.exe's delayed
 * expansion on, a `!` in an argument is lost, as ending the batch also ends any `setlocal` in it.
 * test/windows/command-cmd.test.ts runs it. */
export function commandCmd(node: string, cli: string, env: Env): { text: string } | { problem: string } {
  const line = nodeLine(node, cli, env);
  if ('problem' in line) return line;
  return {
    text: batchFile([
      '@echo off',
      "rem The tabrika command, written by Tabrika's setup.",
      `goto #_undefined_# 2>nul || title %COMSPEC% & ${line.text} %*`,
    ]),
  };
}

/** The `tabrika` command Git Bash runs, which runs no `.cmd` by its bare name: Node on the CLI, each path quoted with
 * forward slashes (which Git Bash and Node both take), LF line ends, the arguments passed as they are. */
export function commandSh(node: string, cli: string): string {
  const quoted = (path: string): string => `'${path.replaceAll('\\', '/').replaceAll("'", `'\\''`)}'`;
  return `#!/bin/sh\n# The tabrika command for Git Bash, written by Tabrika's setup.\nexec ${quoted(node)} ${quoted(cli)} "$@"\n`;
}

/** What setup on Windows starts from. */
export interface WindowsSetupInput {
  /** This code folder. */
  root: string;
  /** The Node that runs setup, which the host, the command and the sign-in start run too. */
  node: string;
  env: Env;
  /** The person's profile folder, `os.homedir()`. */
  profile: string;
  folders: WindowsFolders;
  /** Tabrika's folder for the token and its state (`homeOf`): the root, or TABRIKA_HOME. */
  home: string;
  /** The ids of the extensions the host lets in (files.ts, `trustedExtensions`). */
  extensions: readonly string[];
}

/** A file setup writes, and a run it spawns with what it does. */
export interface SetupFile {
  path: string;
  text: string;
}

export interface SetupRun {
  what: string;
  run: Run;
}

/** What setup on Windows makes. */
export interface WindowsSetup {
  /** The folders made and given the person's access list before the token exists, which all else inherits. */
  folders: string[];
  host: string;
  manifest: string;
  /** `tabrika.cmd`, and the folder it is in, which goes on the person's PATH. */
  command: string;
  bin: string;
  files: SetupFile[];
  /** The host's value for each browser, then the relay's start at sign-in, then the PATH entry. */
  runs: SetupRun[];
  /** The skill, and the junctions that link it into each coding agent's skills folder that exists. */
  skill: string;
  skillLinks: string[];
}

/** Why Tabrika's folder cannot be outside the person's profile, where another account could own it. */
export const outside = (folder: string, profile: string): string =>
  `tabrika: ${folder} is outside your profile folder (${profile}), where another account could own it: keep Tabrika's folder in your profile (leave TABRIKA_HOME unset)`;

/** Everything setup makes on Windows, or the one line that stops it before it changes anything. */
export function windowsSetup(input: WindowsSetupInput): WindowsSetup | string {
  const { root, node, env, profile, folders, home, extensions } = input;
  for (const folder of [folders.root, home]) if (!isInside(folder, profile)) return outside(folder, profile);
  if (!isInside(root, profile)) {
    return `tabrika: the code folder ${root} is outside your profile folder (${profile}), where another account could change it: install Tabrika with npx tabrika install, or keep its folder in your profile`;
  }
  const host = win32.join(home, 'host.bat');
  const hostText = hostBat(node, win32.join(root, 'src', 'host', 'main.ts'), env);
  if ('problem' in hostText) return hostText.problem;
  const cli = win32.join(root, 'src', 'cli', 'main.ts');
  const cmd = commandCmd(node, cli, env);
  if ('problem' in cmd) return cmd.problem;
  const start = runValue(node, win32.join(root, 'src', 'relay', 'start.ts'), env);
  if ('problem' in start) return start.problem;
  const path = pathAddRun(folders.bin, env);
  if (typeof path === 'string') return path;
  const manifest = win32.join(home, `${HOST_NAME}.json`);
  const command = win32.join(folders.bin, 'tabrika.cmd');
  const reg = regExe(env);
  const skill = win32.join(root, 'skills', 'tabrika');
  return {
    folders: home.toLowerCase() === folders.root.toLowerCase() ? [folders.root] : [folders.root, home],
    host,
    manifest,
    command,
    bin: folders.bin,
    files: [
      { path: host, text: hostText.text },
      { path: manifest, text: hostManifest(host, extensions) },
      { path: command, text: cmd.text },
      { path: win32.join(folders.bin, 'tabrika'), text: commandSh(node, cli) },
    ],
    runs: [
      ...NATIVE_HOST_BROWSERS.map((browser) => ({
        what: `the native host's value for ${browser}`,
        run: { file: reg, args: regAddHostArgs(browser, manifest), env: { ...env } },
      })),
      { what: "the relay's start at sign-in", run: { file: reg, args: regAddRunArgs(start.value), env: { ...env } } },
      { what: "the command's folder on your PATH", run: path },
    ],
    skill,
    skillLinks: SKILL_FOLDERS.map((folder) => win32.join(profile, ...folder.split('/'), 'tabrika')),
  };
}

/** A path as Windows compares it: no case, no `\` at its end, and without the `\\?\` a junction's target may carry. */
const comparable = (path: string): string =>
  win32
    .normalize(path.replace(/^\\\\\?\\/, ''))
    .replace(/\\+$/, '')
    .toLowerCase();

/** Whether a link's target is this skill folder. */
export function linksTo(target: string, skill: string): boolean {
  return comparable(target) === comparable(skill);
}

/** Whether a link's target is a tabrika skill folder of any code folder: Tabrika's own, from a folder since moved. */
export function isTabrikaSkill(target: string): boolean {
  return /[\\/]skills[\\/]tabrika[\\/]?$/i.test(target);
}

/** The folders of a Windows PATH, as a person reads them: without quotes, case or a `\` at the end. */
export function onPath(path: string, folder: string): boolean {
  return path
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .some((entry) => entry !== '' && comparable(entry) === comparable(folder));
}
