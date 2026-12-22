#!/usr/bin/env node
// `npx tabrika install [chrome|brave|edge] [--profile <folder>]`: uses the Tabrika already on the computer, or puts one
// in ~/.tabrika/app (on Windows %LOCALAPPDATA%\Tabrika\app) from its public
// repository, checks that it is a release signed by a key this package carries before running any of its code, then
// runs its own install. `npx tabrika guide`, and `npx tabrika` with no command on a computer without Tabrika, print
// the install steps for an AI agent (guide.ts). Any other command goes to an installed Tabrika's `tabrika` command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installGuide } from './guide.ts';
import {
  asideOf,
  fetchRelease,
  type Git,
  installedAt,
  MAC_GIT,
  ownPnpmEnv,
  pnpmBeside,
  REPOSITORY,
  type Run,
  systemProblem,
  unfinishedCopy,
} from './release.ts';
import { ownPnpmLine, type Ran, type Start, smartAppControlOn, startOf, toolsProblem } from './starts.ts';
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
/** The `tabrika` command setup installs, at its end: ~/.local/bin/tabrika on a Mac, bin\tabrika.cmd in Tabrika's own
 * folder on Windows. */
const COMMAND = HOME === undefined ? join(homedir(), '.local/bin/tabrika') : win32.join(HOME, 'bin', 'tabrika.cmd');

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

/** What a tool printed for --version, run from the home folder (npx puts this folder's own tools first on PATH). */
const versionOf = (found: Tool, env?: NodeJS.ProcessEnv): Ran =>
  spawnSync(found.file, [...found.prefix, '--version'], { cwd: homedir(), encoding: 'utf8', env, windowsHide: true });
const answerOf = (ran: Ran): Start => startOf(ran, () => WINDOWS && smartAppControlOn(process.env));
/** How a tool answers --version. */
const started = (found: Tool | undefined, env?: NodeJS.ProcessEnv): Start =>
  found === undefined ? { is: 'absent' } : answerOf(versionOf(found, env));

const run: Run = (command, args, cwd, env) =>
  spawnSync(command, args, { cwd, stdio: 'inherit', env, windowsHide: true }).status === 0;

const args = process.argv.slice(2);
/** The install steps, with this computer's own folders. */
const guide = (): string =>
  installGuide({
    windows: WINDOWS,
    extension: WINDOWS ? win32.join(APP, 'extension') : join(APP, 'extension'),
    command: COMMAND,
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
// that npm left out or half put there gives way to the person's, which runs with the same settings: no pnpm fetches
// another version of itself, whichever runs.
const pnpmEnv = ownPnpmEnv(process.env);
const ownPnpm = pnpmBeside(fileURLToPath(PACKAGE), OWN_PACKAGES.pnpm);
const own: Tool | undefined = ownPnpm === undefined ? undefined : { file: process.execPath, prefix: [ownPnpm] };
const ownRan = own === undefined ? undefined : versionOf(own, pnpmEnv);
const ownStart = ownRan === undefined ? undefined : answerOf(ownRan);
// one that is there and does not run is said, with why, before the person's is looked for
if (own !== undefined && ownRan !== undefined && ownStart?.is !== 'running')
  console.error(`tabrika: ${ownPnpmLine(own, ownRan)}`);
const pnpm = ownStart?.is === 'running' ? own : tool('pnpm');
const [git, agentBrowser] = [tool('git'), tool('agent-browser')];
const problem = toolsProblem(
  WINDOWS,
  [
    { name: 'git', tool: git, start: started(git, WINDOWS ? gitEnv(process.env) : undefined) },
    { name: 'pnpm', tool: pnpm, start: ownStart?.is === 'running' ? ownStart : started(pnpm, pnpmEnv) },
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

/** Puts the newest signed release in APP, checked before any of its code runs. */
function fetchSigned(): void {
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

/** Moves a folder, on Windows trying again while another program holds a file in it: a line when it cannot. */
function moveFolder(from: string, to: string): string | undefined {
  try {
    if (WINDOWS) return moveHeld(from, to);
    renameSync(from, to);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

if (existsSync(APP)) {
  // a copy this installer checked before it moved it here, or one installed with git: it updates itself
  if (!existsSync(CLI)) fail(3, `${APP} is there and is not Tabrika: move it, or set TABRIKA_APP to another folder.`);
  // An older copy with no `tabrika` command (an install that stopped early, or one `tabrika uninstall` removed, which
  // keeps the code) is set aside, never removed, and the signed release is fetched in its place: its own older install
  // may be the one that stopped. A folder TABRIKA_APP names is the person's choice, and stays where it is.
  const left = process.env.TABRIKA_APP ? undefined : unfinishedCopy({ app: APP, command: COMMAND, own: OWN_VERSION });
  if (left === undefined) console.log(`Tabrika is in ${APP} already: it updates itself to each signed release.`);
  else {
    const aside = asideOf(APP, left);
    const moved = moveFolder(APP, aside);
    if (moved !== undefined)
      fail(
        5,
        `Tabrika ${left} in ${APP} has no \`tabrika\` command, and it could not be moved aside (${moved}): move that folder away, then run this again.`,
      );
    console.log(
      `Tabrika ${left} in ${APP} has no \`tabrika\` command (an install that stopped early, or one removed): it is moved to ${aside}, and this installer fetches Tabrika ${OWN_VERSION} or later.`,
    );
    fetchSigned();
  }
} else fetchSigned();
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
