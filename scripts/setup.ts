// Sets Tabrika up from the code folder this script is in (the one above `scripts`): builds the extension, then installs
// the relay, the native messaging host, the `tabrika` command and the agents' skill (src/setup/main.ts, which takes this
// script's arguments). Each step runs with the Node that runs this one, and no pnpm: a pnpm of the computer's own PATH
// may fetch another version of itself to run instead, a program Windows' Smart App Control may not start. TypeScript 7's
// compiler is a program of its own (Microsoft signs it), taken only from this folder's packages.
//   node scripts/setup.ts [--port 9340] [--keep-relay]
// `tabrika install` and an update run it so; `pnpm run setup` runs it too.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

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

/** Whether TypeScript's own compiler for this computer is in `root`'s packages, as its launcher finds it (the package
 * `@typescript/typescript-<platform>-<arch>`, looked up from TypeScript's folder): Node's lookup goes on to every folder
 * above `root`, up to `C:\\node_modules`, which any account of a PC may write. */
export function compilerInside(
  root: string,
  platform: string = process.platform,
  arch: string = process.arch,
): boolean {
  try {
    const typescript = realpathSync(join(root, 'node_modules', 'typescript', 'package.json'));
    const found = createRequire(typescript).resolve(`@typescript/typescript-${platform}-${arch}/package.json`);
    return within(realpathSync(found), realpathSync(root));
  } catch {
    return false;
  }
}

/** Runs setup's steps in the code folder `root`, one after the other, and stops at the first that fails: its exit
 * status (1 when it has none), else 0. A stop signal (an update that lost its lock sends SIGTERM) goes on to the step at
 * work, and no step starts after it: setup ends with that step's status, or 1. `inside`: whether TypeScript's compiler
 * is in the folder's own packages. */
export async function setup(
  root: string,
  args: readonly string[],
  run: StepRun = runStep,
  inside: (root: string) => boolean = compilerInside,
): Promise<number> {
  if (!inside(root)) {
    console.error(
      `setup: TypeScript's compiler for this computer is not inside ${root}: install Tabrika again from its own installer.`,
    );
    return 1;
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
