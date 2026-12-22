// Sets Tabrika up from the code folder this script is in (the one above `scripts`): builds the extension, then installs
// the relay, the native messaging host, the `tabrika` command and the agents' skill (src/setup/main.ts, which takes this
// script's arguments). Each step runs with the Node that runs this one, and no pnpm: a pnpm of the computer's own PATH
// may fetch another version of itself to run instead, a program Windows' Smart App Control may not start. TypeScript 7's
// compiler is a program of its own (Microsoft signs it), taken only from this folder's packages.
//   node scripts/setup.ts [--port 9340] [--keep-relay] [--installing]
// `tabrika install` and an update run it so; `pnpm run setup` runs it too.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { npxLine, powershellQuoted, privateApp, privateAppText } from '../installer/src/checks.ts';

/** A step of setup: the script this Node runs, and its arguments. */
export interface Step {
  script: string;
  args: string[];
}

/** A step at work: how it ends (its exit status, null when it has none: it did not start, or was killed), and how a
 * signal this program gets reaches it. */
export interface Running {
  done: Promise<number | null>;
  signal: (signal: NodeJS.Signals) => void;
}

/** Starts a step in the code folder `root`. */
export type StepRun = (step: Step, root: string) => Running;

/** Setup's steps in the code folder `root`, in order: the extension's fingerprint, its two compiles by TypeScript's own
 * launcher, the fingerprint of what they made, then the install, with `args`. */
export function setupSteps(root: string, args: readonly string[]): Step[] {
  const buildId = join(root, 'scripts', 'build-id.ts');
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  return [
    { script: buildId, args: [] },
    { script: tsc, args: ['-p', 'extension'] },
    { script: tsc, args: ['-p', 'extension/page'] },
    { script: buildId, args: ['--built'] },
    { script: join(root, 'src', 'setup', 'main.ts'), args: [...args] },
  ];
}

/** The signals that stop setup: one that comes while a step runs goes on to it, and none starts after it. */
const STOPS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

/** A step run by this Node, its output the terminal's, never through a shell. Windows has no such signals: a program
 * killed there (TerminateProcess) is ended at once and tells its step nothing, as pnpm did before. */
const runStep: StepRun = ({ script, args }, root) => {
  const child = spawn(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit', windowsHide: true });
  const done = new Promise<number | null>((resolve) => {
    let ended = false;
    const end = (status: number | null): void => {
      if (ended) return;
      ended = true;
      resolve(status);
    };
    child.on('error', (error) => {
      console.error(`setup: could not run ${script}: ${error.message}`);
      end(null);
    });
    child.on('close', (status) => end(status));
  });
  return {
    done,
    signal: (signal) => {
      child.kill(signal);
    },
  };
};

/** Whether `inner` is inside `outer`, as `relative` tells it: neither above it nor on another drive, whatever the case
 * of a drive letter on Windows. */
const within = (inner: string, outer: string): boolean => {
  const path = relative(outer, inner);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !path.startsWith(sep) && !isAbsolute(path);
};

/** The line that installs Tabrika again, at the version `root` holds; the newest when its package.json cannot be read. */
function installLine(root: string): string {
  let version = 'latest';
  try {
    version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? version;
  } catch {
    // half an install has no package.json to read
  }
  return npxLine(process.platform === 'win32', version, ['install', 'chrome']);
}

/** Why TypeScript's own compiler for this computer cannot be run, or undefined when it is in `root`'s packages, as its
 * launcher finds it (the package `@typescript/typescript-<platform>-<arch>`, looked up from TypeScript's folder). It is
 * not there when the packages were installed halfway, or an antivirus took it. It is refused anywhere else: Node's
 * lookup goes on to every folder above `root`, up to `C:\\node_modules`, which any account of a PC may write. */
export function compilerProblem(
  root: string,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  let found: string;
  try {
    const typescript = realpathSync(join(root, 'node_modules', 'typescript', 'package.json'));
    found = realpathSync(createRequire(typescript).resolve(`@typescript/typescript-${platform}-${arch}/package.json`));
  } catch {
    const packages = join(root, 'node_modules');
    const remove =
      platform === 'win32'
        ? `Remove-Item -Recurse -Force -LiteralPath ${powershellQuoted(packages)}`
        : `rm -rf "${packages}"`;
    return `TypeScript's compiler for this computer (${platform}-${arch}) was not found in ${root}: its packages were not installed whole. Run these two lines:\n  ${remove}\n  ${installLine(root)}`;
  }
  if (within(found, realpathSync(root))) return undefined;
  return `TypeScript's compiler for this computer is outside ${root}, in ${dirname(found)}, so it is not run: another account could have put it there. Remove that folder, then install Tabrika again:\n  ${installLine(root)}`;
}

/** Why setup stops before its first step, and with what exit status; undefined when it goes on. On Windows an app that
 * keeps its files apart comes first: what it sees of the packages is not the truth, and what setup made there the
 * browser would never see. */
export function refusal(
  root: string,
  app: string | undefined = process.platform === 'win32' ? privateApp(process.env, homedir()) : undefined,
): { status: number; line: string } | undefined {
  if (app !== undefined) return { status: 3, line: privateAppText(app, 'Tabrika cannot be set up', installLine(root)) };
  const line = compilerProblem(root);
  return line === undefined ? undefined : { status: 1, line };
}

/** Runs setup's steps in the code folder `root`, one after the other, and stops at the first that fails: its exit
 * status (1 when it has none), else 0. A stop signal (an update that lost its lock sends SIGTERM) goes on to the step at
 * work, and no step starts after it: setup ends with that step's status, or 1. `refused`: why none may start. */
export async function setup(
  root: string,
  args: readonly string[],
  run: StepRun = runStep,
  refused: (root: string) => { status: number; line: string } | undefined = refusal,
): Promise<number> {
  const no = refused(root);
  if (no !== undefined) {
    console.error(`setup: ${no.line}`);
    return no.status;
  }
  let stopped = false;
  let working: Running | undefined;
  const stop = (signal: NodeJS.Signals): void => {
    stopped = true;
    working?.signal(signal);
  };
  for (const signal of STOPS) process.on(signal, stop);
  try {
    for (const step of setupSteps(root, args)) {
      if (stopped) return 1;
      working = run(step, root);
      const status = await working.done;
      working = undefined;
      if (status !== 0 || stopped) return status || 1;
    }
    return 0;
  } finally {
    for (const signal of STOPS) process.off(signal, stop);
  }
}

// started as the program, by its real path or by a link to it, whatever Node's options say of links
const main = (): boolean => {
  try {
    return (
      process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
};
if (main()) {
  process.exitCode = await setup(join(dirname(fileURLToPath(import.meta.url)), '..'), process.argv.slice(2));
}
