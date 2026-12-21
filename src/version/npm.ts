// The npm installer (`installer/`): built into a package folder (its TypeScript stripped by Node itself, the release
// keys and the licence copied in) and published once per version, only from a clean tree whose HEAD is that version's signed tag.
// The `npm` job publishes with npm's trusted publishing, apart from the release job and its secrets; the first version
// comes from a person's `npm login`, as npm links a package to a workflow only once it exists.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTag, git } from '../update/release.ts';
import { SIGNERS } from '../update/update.ts';
import { declared, pnpmVersion } from './version.ts';

export const PACKAGE = 'tabrika';
/** What would make npm run code at publish, or run or fetch other code at `npx`: the installer has none. */
const RUNS_CODE = ['scripts', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'gypfile'];
/** The oldest npm with trusted publishing. */
export const NPM_MIN = '11.5.1';

/** Runs a command: `shown`, its output and prompts go to the person (npm's two-factor prompt), else they are kept. */
export type Runner = (command: string, args: string[], cwd: string, shown?: boolean) => { status: number; out: string };

export const runner: Runner = (command, args, cwd, shown = false) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: shown ? 'inherit' : 'pipe' });
  return { status: result.status ?? 1, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
};

/** Whether this tree may be published as `version`: clean, and its HEAD the commit of the signed tag v<version>. */
export function publishable(root: string, version: string): string | undefined {
  if (git(root, 'status', '--porcelain').out !== '') return 'the tree has changes: publish from a clean checkout';
  const tag = `v${version}`;
  const { commit, problem } = checkTag(root, tag, join(root, SIGNERS), { main: 'HEAD' });
  if (problem !== undefined) return `${tag}: ${problem}`;
  if (commit !== git(root, 'rev-parse', 'HEAD').out) return `HEAD is not ${tag}: check out ${tag} first`;
  return undefined;
}

/** The installer's JavaScript: its TypeScript with the types stripped by Node itself (no compiler package runs where
 * the installer is published) and its relative imports pointed at the `.js` files. */
export function compiled(source: string): string {
  const js = stripTypeScriptTypes(source, { mode: 'strip' }).replace(/(['"])(\.\/[\w-]+)\.ts\1/g, '$1$2.js$1');
  if (/(['"])\.{1,2}\/[^'"]*\.ts\1/.test(js))
    throw new Error('an import the installer build cannot point at a .js file');
  return js;
}

/** The installer's package folder for `version`: in `into`, else in a new temporary folder the caller removes. */
export function buildInstaller(root: string, version: string, into?: string): { dir?: string; problem?: string } {
  const manifest = readFileSync(join(root, 'installer/package.json'), 'utf8');
  const own = declared(manifest);
  if (own !== version)
    return { problem: `installer/package.json declares ${own}, not ${version}: run \`pnpm run bump\`` };
  const runs = RUNS_CODE.filter((key) => key in (JSON.parse(manifest) as Record<string, unknown>));
  if (runs.length > 0)
    return { problem: `installer/package.json has ${runs.join(', ')}: the installer runs no package code` };
  // its one dependency: the pnpm it installs Tabrika's packages with, a script with no dependency and no install script
  const wanted = JSON.stringify({ pnpm: pnpmVersion(readFileSync(join(root, 'package.json'), 'utf8')) });
  const { dependencies } = JSON.parse(manifest) as { dependencies?: unknown };
  if (JSON.stringify(dependencies) !== wanted)
    return {
      problem: `installer/package.json must depend on ${wanted} alone: it depends on ${JSON.stringify(dependencies)}`,
    };
  const dir = into ?? mkdtempSync(join(tmpdir(), 'tabrika-installer-'));
  mkdirSync(join(dir, 'dist'), { recursive: true });
  const sources = join(root, 'installer/src');
  try {
    for (const name of readdirSync(sources).filter((file) => file.endsWith('.ts'))) {
      writeFileSync(
        join(dir, 'dist', name.replace(/\.ts$/, '.js')),
        compiled(readFileSync(join(sources, name), 'utf8')),
      );
    }
  } catch (error) {
    if (into === undefined) rmSync(dir, { recursive: true, force: true });
    return { problem: `the installer does not build: ${(error as Error).message}` };
  }
  for (const [from, to] of [
    ['installer/package.json', 'package.json'],
    ['installer/README.md', 'README.md'],
    ['LICENSE.md', 'LICENSE.md'],
    [SIGNERS, SIGNERS],
  ] as const) {
    copyFileSync(join(root, from), join(dir, to));
  }
  return { dir };
}

/** Whether npm has the package (`there` with this version, `absent` when npm says it has no such package). */
export function onNpm(root: string, version: string, run: Runner = runner): 'there' | 'older' | 'absent' | 'unknown' {
  const view = run('npm', ['view', PACKAGE, 'versions', '--json'], root);
  if (view.status !== 0) return /\bE404\b/.test(view.out) ? 'absent' : 'unknown';
  try {
    const versions = JSON.parse(view.out) as string | string[];
    return (Array.isArray(versions) ? versions : [versions]).includes(version) ? 'there' : 'older';
  } catch {
    return 'unknown';
  }
}

/** Publishes a package folder built for `version`: refused when its version or its release keys are not this tree's. */
export function publishFolder(
  root: string,
  dir: string,
  version: string,
  run: Runner = runner,
  shown = false,
): { done?: string; problem?: string } {
  let own = '';
  let keys = '';
  try {
    own = declared(readFileSync(join(dir, 'package.json'), 'utf8'));
    keys = readFileSync(join(dir, SIGNERS), 'utf8');
  } catch {
    return { problem: `${dir} is not a package folder of the installer` };
  }
  if (own !== version) return { problem: `the package folder is ${own}, not ${version}` };
  if (keys !== readFileSync(join(root, SIGNERS), 'utf8')) {
    return { problem: `the package folder's ${SIGNERS} is not this tree's` };
  }
  const published = run('npm', ['publish', dir, '--access', 'public', '--ignore-scripts'], root, shown);
  return published.status === 0
    ? { done: `${PACKAGE}@${version} published` }
    : { problem: `npm publish failed${shown ? ' (its output is above)' : `: ${published.out}`}` };
}

/** Builds and publishes the installer for `version`, then removes the package folder. */
export function publishInstaller(
  root: string,
  version: string,
  run: Runner = runner,
  shown = false,
): { done?: string; problem?: string } {
  const { dir, problem } = buildInstaller(root, version);
  if (dir === undefined) return { problem: problem ?? 'no package folder' };
  try {
    return publishFolder(root, dir, version, run, shown);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
