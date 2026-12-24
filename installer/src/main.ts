#!/usr/bin/env node
// `npx tabrika install [chrome|brave|edge] [--profile <folder>]`: uses the Tabrika already on the computer, or puts one
// in ~/.tabrika/app (on Windows %LOCALAPPDATA%\Tabrika\app) from its public
// repository, checks that it is a release signed by a key this package carries before running any of its code, then
// runs its own install. `npx tabrika guide`, and `npx tabrika` with no command on a computer without Tabrika, print
// the install steps for an AI agent (guide.ts). `--help` after `install` or `guide` says what it takes, and does nothing
// else (usage.ts). Any other command goes to an installed Tabrika's `tabrika` command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir, release } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserProblem, installArgs, installUsage, lookFor } from './browsers.ts';
import {
  elevationProblem,
  npxLine,
  portProblem,
  portTaken,
  privateApp,
  privateAppText,
  RELAY_PORT,
  stopText,
} from './checks.ts';
import { installGuide } from './guide.ts';
import {
  asideOf,
  fetchFailure,
  fetchRelease,
  type Git,
  installedAt,
  MAC_GIT,
  ownPnpmEnv,
  packagesWhole,
  pnpmBeside,
  REPOSITORY,
  type Run,
  systemProblem,
  unfinishedCopy,
} from './release.ts';
import {
  type Checked,
  nodeProblem,
  ownPnpmLine,
  type Ran,
  type Start,
  smartAppControlOn,
  startOf,
  toolsProblems,
} from './starts.ts';
import { isHelp, ownHelp } from './usage.ts';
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
const help = ownHelp(args, WINDOWS);
if (help !== undefined) {
  console.log(help);
  process.exit(0);
}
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
  if (args[0] === '--skill')
    fail(
      3,
      `the skill comes with an installed Tabrika, and there is none on this computer. How to install it:\n  ${npxLine(WINDOWS, OWN_VERSION, ['guide'])}`,
    );
  console.log(guide());
  process.exit(args.length === 0 || args[0] === 'help' || isHelp(args[0]) ? 0 : 2);
}

const unsupported = systemProblem(process.platform, release());
if (unsupported !== undefined) fail(3, unsupported);
const wanted = installArgs(args.slice(1));
const usage = installUsage(wanted);
if (usage !== undefined) fail(2, usage);
/** The line that runs this install again, in any terminal. */
const AGAIN = npxLine(WINDOWS, OWN_VERSION, args);

// Everything this computer must have is asked before the first change, and said at once. A program Windows keeps apart
// is said alone, and first: the tools it sees may be its own private ones.
const keptApart = WINDOWS ? privateApp(process.env, homedir()) : undefined;
if (keptApart !== undefined) fail(3, privateAppText(keptApart, 'Tabrika cannot be installed', AGAIN));
const problems: string[] = [];

/** A tool of this computer as this installer runs it, and how it answers: by its name on a Mac; on Windows by the
 * absolute path it was found at. One Tabrika does not run is among the problems, with why. */
function look(name: string, env?: NodeJS.ProcessEnv): Checked | undefined {
  const found = WINDOWS
    ? findTool(name, { path: process.env.PATH ?? '', node: process.execPath })
    : { file: name, prefix: [] };
  if (typeof found !== 'string') return { name, tool: found, start: started(found, env) };
  problems.push(`${found}: install ${name} again.`);
  return undefined;
}

const oldNode = nodeProblem(process.versions.node);
if (oldNode !== undefined) problems.push(oldNode);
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
const pnpm = ownStart?.is === 'running' ? { name: 'pnpm', tool: own, start: ownStart } : look('pnpm', pnpmEnv);
const git = look('git', WINDOWS ? gitEnv(process.env) : undefined);
const tools = [git, pnpm, look('agent-browser')].filter((tool) => tool !== undefined);
problems.push(...toolsProblems(WINDOWS, tools, OWN_PACKAGES.pnpm));

/** How git checks the release: on Windows by its absolute path, with a signed ssh-keygen and an empty hooks
 * folder of Tabrika's own (windows.ts); undefined when it cannot, with why among the problems. */
function gitHere(): Git | undefined {
  if (!WINDOWS || HOME === undefined) return MAC_GIT;
  if (git?.tool === undefined || git.start.is !== 'running') return undefined; // said already
  const setup =
    git.tool.prefix.length > 0
      ? `git on PATH is a script (${git.tool.prefix[0]}), not Git for Windows: install that, from https://git-scm.com/download/win`
      : windowsGit({ git: git.tool.file, hooks: hooksFolder(HOME), env: process.env });
  if (typeof setup !== 'string') return setup;
  problems.push(setup);
  return undefined;
}
const GIT = gitHere();
const noBrowser = browserProblem(wanted.key, {
  windows: WINDOWS,
  look: lookFor(WINDOWS, process.env, homedir()),
  line: (key) => npxLine(WINDOWS, OWN_VERSION, ['install', key]),
});
if (noBrowser !== undefined) problems.push(noBrowser);
const administrator = WINDOWS ? elevationProblem(process.env) : undefined;
if (administrator !== undefined) problems.push(administrator);
// A Tabrika set up here has a token, and its own install tells its relay from another program on the port. With no
// token no relay of this person's runs, so whatever is there is another's.
const port = Number(process.env.TABRIKA_PORT) || RELAY_PORT;
const state = process.env.TABRIKA_HOME || HOME || join(homedir(), '.tabrika');
if (!existsSync(join(state, 'token')) && (await portTaken(port))) problems.push(portProblem(port, WINDOWS));
if (problems.length > 0 || GIT === undefined) fail(3, stopText(problems, AGAIN));

/** Puts the newest signed release in APP, checked before any of its code runs. */
function fetchSigned(tools: Git): void {
  mkdirSync(dirname(APP), { recursive: true, mode: 0o700 });
  // git runs what is in this folder, so one with something in it stops the install
  const notEmpty = HOME === undefined ? undefined : makeHooksFolder(hooksFolder(HOME));
  if (notEmpty !== undefined) fail(3, `${notEmpty}, then run this again:\n  ${AGAIN}`);
  console.log(`Getting Tabrika from ${REPOSITORY}...`);
  const fetched = fetchRelease(
    {
      app: APP,
      repository: REPOSITORY,
      signers: SIGNERS,
      min: OWN_VERSION,
      git: tools,
      ...(WINDOWS ? { move: moveHeld } : {}),
    },
    run,
  );
  if (fetched.problem !== undefined)
    fail(5, fetchFailure({ failed: fetched.failed, problem: fetched.problem }, APP, AGAIN));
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
  if (!existsSync(CLI))
    fail(3, `${APP} is there and is not Tabrika. Move or rename that folder, then run this again:\n  ${AGAIN}`);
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
        `Tabrika ${left} in ${APP} has no \`tabrika\` command, and it could not be moved aside (${moved}). Move or rename that folder yourself, then run this again:\n  ${AGAIN}`,
      );
    console.log(
      `Tabrika ${left} in ${APP} has no \`tabrika\` command (an install that stopped early, or one removed): it is moved to ${aside}, and this installer fetches Tabrika ${OWN_VERSION} or later.`,
    );
    fetchSigned(GIT);
  }
} else fetchSigned(GIT);
const install = pnpm?.tool ?? { file: 'pnpm', prefix: [] };
// an install of its packages that was stopped halfway is done again
if (!packagesWhole(APP) && !run(install.file, [...install.prefix, 'install', '--frozen-lockfile'], APP, pnpmEnv)) {
  fail(
    5,
    `could not install Tabrika's packages in ${APP}: the lines above say why (often the connection). Run this again, and it goes on from here:\n  ${AGAIN}`,
  );
}
process.exit(
  spawnSync(process.execPath, [CLI, ...args], { cwd: APP, stdio: 'inherit', windowsHide: true }).status ?? 1,
);
