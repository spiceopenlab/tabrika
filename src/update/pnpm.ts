// The pnpm an update runs: Tabrika's own, copied out of the code folder first. An update's install replaces the packages
// that folder holds, pnpm among them: a release that changes pnpm's version removes the old one (at once when it is a
// week since pnpm last cleaned its folder), and pnpm empties `node_modules` whole when it finds it made with other
// settings. pnpm reads its files as it needs them (its worker, the programs of a script), so the one that runs would
// lose them half way. The copy runs the update's install; the new code's setup runs with Node alone (run.ts). It is
// kept while the update is unfinished (unfinished.ts), and the one before it with it: an install that stopped half way
// may have left no other pnpm to finish it with. They go once an update finished (run.ts).
import { spawn, spawnSync } from 'node:child_process';
import {
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { ownPnpmEnv } from '../../installer/src/release.ts';
import { argsOf, type Command, cachedCommand, pathOf, readTools } from '../platform/command.ts';
import { type OwnPnpm, ownPnpm, pnpmAt, pnpmFolder } from '../platform/pnpm.ts';
import { type System, systemOf } from '../platform/system.ts';
import { pnpmVersion } from '../version/version.ts';
import type { Held } from './lock.ts';

/** Runs pnpm in the code folder with these arguments; whether it worked. */
export type Pnpm = (args: string[]) => Promise<boolean>;

export interface UpdatePnpm {
  run: Pnpm;
  /** The name of the copy that runs, in Tabrika's folder; none for the person's own pnpm. */
  copy?: string;
}

const PREFIX = 'update-pnpm-';
/** A copy's name: the prefix and what mkdtemp adds, new for each, so one that a program still holds is in no one's way. */
export const COPY = /^update-pnpm-[A-Za-z0-9]{6}$/;

/** The copies of pnpm in Tabrika's folder, by name. */
export function copiesIn(home: string): string[] {
  return existsSync(home) ? readdirSync(home).filter((name) => COPY.test(name)) : [];
}

/** Removes the copies but those `keep` names. One that another program holds (an antivirus) stays for the next sweep. */
export function sweepCopies(home: string, ...keep: (string | undefined)[]): void {
  for (const name of copiesIn(home)) {
    if (keep.includes(name)) continue;
    try {
      rmSync(join(home, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // held, or not ours to remove: nothing runs from it, and each update uses a folder of its own
    }
  }
}

/** A new copy of the pnpm package at `from`, its name. Its package.json comes last, so a copy that has one is whole. */
function copyOf(from: string, home: string): string {
  const folder = mkdtempSync(join(home, PREFIX));
  const last = join(from, 'package.json');
  // a disk that can clone files copies none of their bytes
  const mode = constants.COPYFILE_FICLONE;
  cpSync(from, folder, { recursive: true, mode, filter: (path) => path !== last });
  copyFileSync(last, join(folder, 'package.json'), mode);
  return basename(folder);
}

/** The person's own pnpm, for a folder without Tabrika's: by its name on macOS; on Windows by the path setup saved, or
 * else found on PATH; never through a shell. It runs with the settings of Tabrika's own, so that it never fetches
 * another version of itself to run instead (the one package.json names, a program Windows may not start). */
function personsPnpm(home: string, system: System): OwnPnpm | string {
  const saved = system === 'win32' ? readTools(home) : {};
  const found = cachedCommand('pnpm', saved, { system, path: pathOf(process.env), node: process.execPath }).command;
  return typeof found === 'string' ? found : { ...found, env: ownPnpmEnv(process.env) };
}

/** Runs `command` with `args` in the code folder `cwd`, its output the update's own: whether it ended with 0. `held`:
 * the lock, told of the program while it runs, whose loss kills it. `name` is what `say` names when it cannot start. */
export function runHeld(
  command: Command,
  args: string[],
  {
    cwd,
    env = process.env,
    held,
    say,
    name,
  }: { cwd: string; env?: NodeJS.ProcessEnv; held?: Held | undefined; say: (line: string) => void; name: string },
): Promise<boolean> {
  return new Promise((resolve) => {
    if (held?.signal.aborted) return resolve(false);
    const options = { cwd, stdio: 'inherit', windowsHide: true, env } as const;
    // killed when another update takes the lock over
    const child = spawn(command.file, argsOf(command, args), { ...options, signal: held?.signal });
    held?.child(child.pid);
    child.on('error', (error) => {
      if (!held?.signal.aborted) say(`could not run ${name}: ${error.message}`);
    });
    child.on('close', (status) => {
      held?.child(undefined);
      resolve(status === 0);
    });
  });
}

/** How long a pnpm may take to say its version. */
const ANSWER_MS = 60_000;
/** Whether a pnpm runs at all and says its version: on macOS the person's is only a name until it is asked, and a copy
 * is only files until it runs. */
const answers = ({ file, prefix }: Command, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean => {
  // a pnpm a scan holds for long is no answer: the update goes on, and never hangs on it
  const said = spawnSync(file, [...prefix, '--version'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: ANSWER_MS,
    windowsHide: true,
  });
  return said.status === 0 && /^\d+\.\d+\.\d+/.test(said.stdout.trim());
};

/** The copies an update may run, the one `keep` names first: the one that ran the update left unfinished. */
const keptFirst = (home: string, keep: string | undefined): string[] => {
  const copies = copiesIn(home);
  return keep !== undefined && copies.includes(keep) ? [keep, ...copies.filter((name) => name !== keep)] : copies;
};

/**
 * The pnpm that updates the code folder `root`, or a line when there is none: a new copy of Tabrika's own; else, when an
 * install that stopped half way took that one, a copy an update before kept, whatever its version; else the person's.
 * Each runs before it is taken. It is found before anything moves, so a folder that has none stays as it is. A new copy
 * that runs lets the older ones go, but for `keep`, the one that ran the update left unfinished: it goes once one
 * finished. `held`: the lock, told of each pnpm that runs, whose loss stops it.
 */
export function pnpmForUpdate(
  root: string,
  home: string,
  {
    say,
    system = systemOf(),
    keep,
    held,
  }: { say: (line: string) => void; system?: System; keep?: string | undefined; held?: Held | undefined },
): UpdatePnpm | string {
  const run = (command: Command, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> =>
    runHeld(command, args, { cwd: root, env, held, say, name: 'pnpm' });
  // nobody is there to answer when pnpm asks before it empties a `node_modules` made with other settings
  const runs =
    (pnpm: OwnPnpm): Pnpm =>
    (args) =>
      run(pnpm, ['--config.confirm-modules-purge=false', ...args], pnpm.env);

  if (ownPnpm(root) !== undefined) {
    try {
      // `node_modules` holds a link to the package's folder
      const copy = copyOf(realpathSync(pnpmFolder(root)), home);
      const pnpm = pnpmAt(join(home, copy));
      if (pnpm !== undefined && answers(pnpm, root, pnpm.env)) {
        sweepCopies(home, copy, keep);
        return { run: runs(pnpm), copy };
      }
      say(`its copy of pnpm in ${join(home, copy)} does not run`);
      sweepCopies(home, ...copiesIn(home).filter((name) => name !== copy));
    } catch (error) {
      say(`could not copy its pnpm to ${home}: ${(error as Error).message}`);
    }
  }
  for (const copy of keptFirst(home, keep)) {
    const pnpm = pnpmAt(join(home, copy));
    if (pnpm !== undefined && answers(pnpm, root, pnpm.env)) return { run: runs(pnpm), copy };
  }
  const persons = personsPnpm(home, system);
  if (typeof persons !== 'string' && answers(persons, root, persons.env)) {
    say(
      `Tabrika's own pnpm is not there or did not run: it runs this computer's, ${[persons.file, ...persons.prefix].join(' ')}`,
    );
    return { run: (args) => run(persons, args, persons.env) };
  }
  const wanted = pnpmVersion(readFileSync(join(root, 'package.json'), 'utf8'));
  return `there is no pnpm to update it with: run \`npm install --global pnpm${wanted === undefined ? '' : `@${wanted}`}\`, then \`tabrika update\``;
}
