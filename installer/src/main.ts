#!/usr/bin/env node
// `npx tabrika install [chrome|brave|edge] [--profile <folder>]`: uses the Tabrika already on the Mac, or puts one in
// ~/.tabrika/app from its public
// repository, checks that it is a release signed by a key this package carries before running any of its code, then
// runs its own install. Any other command goes to an installed Tabrika's `tabrika` command.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchRelease, installedAt, missingTools, REPOSITORY, type Run } from './release.ts';

const APP = process.env.TABRIKA_APP || installedAt(homedir()) || join(homedir(), '.tabrika/app');
const PACKAGE = new URL('../', import.meta.url);
const SIGNERS = fileURLToPath(new URL('release-signers.txt', PACKAGE));
const OWN_VERSION = (JSON.parse(readFileSync(new URL('package.json', PACKAGE), 'utf8')) as { version: string }).version;
const CLI = join(APP, 'src/cli/main.ts');

function fail(code: number, message: string): never {
  console.error(`tabrika: ${message}`);
  process.exit(code);
}

/** What a tool prints for --version, run from the home folder (npx puts this folder's own tools first on PATH). */
const printed = (command: string): string | undefined => {
  const result = spawnSync(command, ['--version'], { cwd: homedir(), encoding: 'utf8' });
  return result.error || result.status !== 0 ? undefined : result.stdout;
};

const run: Run = (command, args, cwd) => spawnSync(command, args, { cwd, stdio: 'inherit' }).status === 0;

const args = process.argv.slice(2);
if (args[0] !== 'install') {
  if (existsSync(CLI)) process.exit(spawnSync(process.execPath, [CLI, ...args], { stdio: 'inherit' }).status ?? 1);
  console.log('Install Tabrika on this Mac: npx tabrika install chrome   (or brave, edge)');
  process.exit(args.length === 0 || args[0] === 'help' || args[0] === '--help' ? 0 : 2);
}

if (process.platform !== 'darwin') fail(3, 'Tabrika runs on macOS only.');
if (Number(process.versions.node.split('.')[0]) < 24)
  fail(3, `Tabrika needs Node 24 or later; this is ${process.version}.`);
const missing = missingTools({ git: printed('git'), pnpm: printed('pnpm'), agentBrowser: printed('agent-browser') });
if (missing.length > 0) fail(3, `install these first, then run this again:\n  brew install ${missing.join(' ')}`);

if (existsSync(APP)) {
  // a copy this installer checked before it moved it here, or one installed with git: it updates itself
  if (!existsSync(CLI)) fail(3, `${APP} is there and is not Tabrika: move it, or set TABRIKA_APP to another folder.`);
  console.log(`Tabrika is in ${APP} already: it updates itself to each signed release.`);
} else {
  mkdirSync(dirname(APP), { recursive: true, mode: 0o700 });
  console.log(`Getting Tabrika from ${REPOSITORY}...`);
  const { tag, problem } = fetchRelease({ app: APP, repository: REPOSITORY, signers: SIGNERS, min: OWN_VERSION }, run);
  if (problem !== undefined)
    fail(5, `the copy is not a signed release (${problem}): nothing of it ran, and it is removed.`);
  console.log(`✓ ${tag} is signed by a Tabrika release key, and is in ${APP}.`);
}
if (!existsSync(join(APP, 'node_modules')) && !run('pnpm', ['install', '--frozen-lockfile'], APP)) {
  fail(5, `pnpm install failed in ${APP}; its output is above. Run this again once it is fixed.`);
}
process.exit(spawnSync(process.execPath, [CLI, ...args], { cwd: APP, stdio: 'inherit' }).status ?? 1);
