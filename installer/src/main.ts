#!/usr/bin/env node
// `npx tabrika install [chrome|brave|edge] [--profile <folder>]`: uses the Tabrika already on the computer, or puts one
// in ~/.tabrika/app (on Windows %LOCALAPPDATA%\Tabrika\app) from its public
// repository, checks that it is a release signed by a key this package carries before running any of its code, then
// runs its own install. `npx tabrika guide`, and `npx tabrika` with no command on a computer without Tabrika, print
// the install steps for an AI agent (guide.ts). Any other command goes to an installed Tabrika's `tabrika` command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGuide } from './guide.ts';
import {
  fetchRelease,
  type Git,
  installedAt,
  MAC_GIT,
  ownPnpmEnv,
  pnpmBeside,
  REPOSITORY,
  type Run,
  systemProblem,
} from './release.ts';
import { type Start, smartAppControlOn, startOf, toolsProblem } from './starts.ts';
import {
  findTool,
  gitEnv,
  hooksFolder,
  makeHooksFolder,
  markInstall,
  moveHeld,
  type Tool,
  windowsGit,
  windowsHome,
} from './windows.ts';

const WINDOWS = process.platform === 'win32';
/** Tabrika's own folder on Windows; a Mac keeps ~/.tabrika. */
const HOME = WINDOWS ? windowsHome(process.env, homedir()) : undefined;
const APP =
  process.env.TABRIKA_APP ||
  (HOME === undefined
    ? installedAt(homedir()) || join(homedir(), '.tabrika/app')
    : installedAt(homedir(), HOME) || join(HOME, 'app'));
const PACKAGE = new URL('../', import.meta.url);
const SIGNERS = fileURLToPath(new URL('release-signers.txt', PACKAGE));
const { version: OWN_VERSION, dependencies: OWN_PACKAGES } = JSON.parse(
  readFileSync(new URL('package.json', PACKAGE), 'utf8'),
) as { version: string; dependencies: { pnpm: string } };
const CLI = join(APP, 'src/cli/main.ts');

function fail(code: number, message: string): never {
  console.error(`tabrika: ${message}`);
  process.exit(code);
}

/** A tool as this installer runs it: by its name on a Mac; on Windows by the absolute path it was found at, undefined
 * when PATH has none. */
function tool(name: string): Tool | undefined {
  if (!WINDOWS) return { file: name, prefix: [] };
  const found = findTool(name, { path: process.env.PATH ?? '', node: process.execPath });
  if (typeof found === 'string') fail(3, found);
  return found;
}

/** How a tool answers --version, run from the home folder (npx puts this folder's own tools first on PATH). */
const started = (found: Tool | undefined, env?: NodeJS.ProcessEnv): Start =>
  found === undefined
    ? { is: 'absent' }
    : startOf(
        spawnSync(found.file, [...found.prefix, '--version'], {
          cwd: homedir(),
          encoding: 'utf8',
          env,
          windowsHide: true,
        }),
        () => WINDOWS && smartAppControlOn(process.env),
      );

const run: Run = (command, args, cwd, env) =>
  spawnSync(command, args, { cwd, stdio: 'inherit', env, windowsHide: true }).status === 0;

const args = process.argv.slice(2);
/** The install steps, with this computer's own folders. */
const guide = (): string =>
  installGuide({
    windows: WINDOWS,
    extension: WINDOWS ? win32.join(APP, 'extension') : join(APP, 'extension'),
    command: HOME === undefined ? join(homedir(), '.local/bin/tabrika') : win32.join(HOME, 'bin', 'tabrika.cmd'),
    ...(existsSync(CLI) ? { installed: APP } : {}),
  });
if (args[0] === 'guide') {
  console.log(guide());
  process.exit(0);
}
if (args[0] !== 'install') {
  if (existsSync(CLI))
    process.exit(spawnSync(process.execPath, [CLI, ...args], { stdio: 'inherit', windowsHide: true }).status ?? 1);
  console.log(guide());
  process.exit(args.length === 0 || args[0] === 'help' || args[0] === '--help' ? 0 : 2);
}

const unsupported = systemProblem(process.platform, release());
if (unsupported !== undefined) fail(3, unsupported);
if (Number(process.versions.node.split('.')[0]) < 24)
  fail(3, `Tabrika needs Node 24 or later; this is ${process.version}.`);
// This package's own pnpm, run by this Node: the person installs none, and Windows has no program of it to block. One
// that npm left out or half put there gives way to the person's.
const ownPnpm = pnpmBeside(fileURLToPath(PACKAGE), OWN_PACKAGES.pnpm);
const own: Tool | undefined = ownPnpm === undefined ? undefined : { file: process.execPath, prefix: [ownPnpm] };
const ownRuns = own !== undefined && started(own, ownPnpmEnv(process.env)).is === 'running';
const pnpm = ownRuns ? own : tool('pnpm');
const pnpmEnv = ownRuns ? ownPnpmEnv(process.env) : undefined;
const [git, agentBrowser] = [tool('git'), tool('agent-browser')];
const problem = toolsProblem(
  WINDOWS,
  [
    { name: 'git', tool: git, start: started(git, WINDOWS ? gitEnv(process.env) : undefined) },
    { name: 'pnpm', tool: pnpm, start: started(pnpm, pnpmEnv) },
    { name: 'agent-browser', tool: agentBrowser, start: started(agentBrowser) },
  ],
  OWN_PACKAGES.pnpm,
);
if (problem !== undefined) fail(3, problem);

/** How git checks the release: on Windows by its absolute path, with a signed ssh-keygen and an empty hooks
 * folder of Tabrika's own (windows.ts). */
function gitHere(found: Tool | undefined): Git {
  if (!WINDOWS || HOME === undefined || found === undefined) return MAC_GIT;
  if (found.prefix.length > 0) fail(3, `git on PATH is a script (${found.prefix[0]}), not Git for Windows`);
  const hooks = hooksFolder(HOME);
  const notEmpty = makeHooksFolder(hooks);
  if (notEmpty !== undefined) fail(3, notEmpty);
  const setup = windowsGit({ git: found.file, hooks, env: process.env });
  if (typeof setup === 'string') fail(3, setup);
  return setup;
}
const GIT = gitHere(git);

if (existsSync(APP)) {
  // a copy this installer checked before it moved it here, or one installed with git: it updates itself
  if (!existsSync(CLI)) fail(3, `${APP} is there and is not Tabrika: move it, or set TABRIKA_APP to another folder.`);
  console.log(`Tabrika is in ${APP} already: it updates itself to each signed release.`);
} else {
  mkdirSync(dirname(APP), { recursive: true, mode: 0o700 });
  console.log(`Getting Tabrika from ${REPOSITORY}...`);
  const fetched = fetchRelease(
    {
      app: APP,
      repository: REPOSITORY,
      signers: SIGNERS,
      min: OWN_VERSION,
      git: GIT,
      ...(WINDOWS ? { move: moveHeld } : {}),
    },
    run,
  );
  if (fetched.problem !== undefined)
    fail(5, `the copy is not a signed release (${fetched.problem}): nothing of it ran, and it is removed.`);
  if (WINDOWS) markInstall(APP);
  console.log(`✓ ${fetched.tag} is signed by a Tabrika release key, and is in ${APP}.`);
}
const install = pnpm ?? { file: 'pnpm', prefix: [] };
if (
  !existsSync(join(APP, 'node_modules')) &&
  !run(install.file, [...install.prefix, 'install', '--frozen-lockfile'], APP, pnpmEnv)
) {
  fail(5, `pnpm install failed in ${APP}; its output is above. Run this again once it is fixed.`);
}
process.exit(
  spawnSync(process.execPath, [CLI, ...args], { cwd: APP, stdio: 'inherit', windowsHide: true }).status ?? 1,
);
