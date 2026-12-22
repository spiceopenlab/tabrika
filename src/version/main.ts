// Tabrika's versions, from the command line:
//   check [--base <ref>]          package.json, the manifest, CHANGELOG.md and the pin of each install line agree; with
//                                 a base, a change that ships code has a new version (CI runs it on each pull request)
//   bump <major|minor|patch>      the next version in package.json and the manifest, the pin of each install line in
//                                 the READMEs, the install pages and the skill, and its CHANGELOG.md section from
//                                 the feat, fix and perf commits since the last tag
//   release                       on main, after a merge: signs the tag v<version> with the release key (the
//                                 RELEASE_SIGNING_KEY secret of the main-only `release` environment), checks it
//                                 against release-signers.txt, pushes it and makes its GitHub release, once
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTag, copyRelease, signTag } from '../update/release.ts';
import { SIGNERS } from '../update/update.ts';
import { NPM_MIN, onNpm, PACKAGE, publishable, publishInstaller } from './npm.ts';
import { type Gh, releasePages } from './pages.ts';
import {
  compare,
  declared,
  next,
  type Part,
  problems,
  section,
  withPins,
  withSection,
  withVersion,
} from './version.ts';

const root = new URL('../../', import.meta.url);
const FILES = {
  packageJson: 'package.json',
  manifest: 'extension/manifest.json',
  installer: 'installer/package.json',
  changelog: 'CHANGELOG.md',
} as const;
/** The files whose `npx --yes tabrika@<version>` lines pin the version they install. */
const PINNED = [
  'README.md',
  'installer/README.md',
  'docs/install-macos.md',
  'docs/install-windows.md',
  'skills/tabrika/SKILL.md',
] as const;

const read = (file: string): string => readFileSync(new URL(file, root), 'utf8');
const write = (file: string, text: string): void => writeFileSync(new URL(file, root), text);

/** Runs a command in the repo: its output, or a thrown error with its message. */
function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

function tree() {
  return {
    packageJson: read(FILES.packageJson),
    manifest: read(FILES.manifest),
    installer: read(FILES.installer),
    changelog: read(FILES.changelog),
    pins: Object.fromEntries(PINNED.map((file) => [file, read(file)])),
  };
}

function check(base: string | undefined): number {
  const changed = base === undefined ? undefined : run('git', ['diff', '--name-only', `${base}...HEAD`]).split('\n');
  const found = problems({
    ...tree(),
    ...(base === undefined || changed === undefined
      ? {}
      : { base: { packageJson: run('git', ['show', `${base}:${FILES.packageJson}`]), changed } }),
  });
  for (const line of found) console.error(`version: ${line}`);
  if (found.length === 0) console.log(`version ${declared(read(FILES.packageJson))}: ok`);
  return found.length === 0 ? 0 : 1;
}

function bump(part: Part): number {
  const { packageJson, manifest, installer, changelog, pins } = tree();
  const version = next(declared(packageJson), part);
  const last = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], { cwd: root, encoding: 'utf8' });
  const range = last.status === 0 ? [`${last.stdout.trim()}..HEAD`] : [];
  const subjects = run('git', ['log', '--format=%s', '--no-merges', ...range])
    .split('\n')
    .reverse();
  const date = new Date().toISOString().slice(0, 10);
  write(FILES.packageJson, withVersion(packageJson, version));
  write(FILES.manifest, withVersion(manifest, version));
  write(FILES.installer, withVersion(installer, version));
  write(FILES.changelog, withSection(changelog, version, date, subjects));
  for (const file of PINNED) write(file, withPins(pins[file] ?? '', version));
  console.log(
    `version ${version}: package.json, the manifest, the installer, the install lines of ${PINNED.join(', ')}, and CHANGELOG.md. Read the new section, then commit.`,
  );
  return 0;
}

const PUBLIC_REPOSITORY = 'https://github.com/spiceopenlab/tabrika.git';

/** A release page in the public repository for each of its release tags that has none, with that version's notes. */
function publicPages(remote: string, token: string, changelog: string): number {
  const slug = /github\.com\/([^/]+\/[^/.]+)/.exec(remote)?.[1];
  if (slug === undefined) return 0;
  const gh: Gh = (args) => {
    const result = spawnSync('gh', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GH_TOKEN: token } });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  const { made, problem } = releasePages(slug, changelog, gh);
  for (const tag of made) console.log(`${slug}: release page for ${tag}`);
  if (problem === undefined) return 0;
  console.error(`${slug}: ${problem}`);
  return 1;
}

/** The `npm` job: publishes the installer for main's version with trusted publishing, once the package is on npm
 * (its first version is published by hand: `pnpm run publish-installer`). It runs apart from the release job, with no
 * secret, after that job made and checked the tag. */
function npmRelease(): number {
  const dir = fileURLToPath(root);
  const version = declared(read(FILES.packageJson));
  const npm = spawnSync('npm', ['--version'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (!/^\d+\.\d+\.\d+$/.test(npm) || compare(npm, NPM_MIN) < 0) {
    console.error(`npm ${npm || 'not found'}: trusted publishing needs ${NPM_MIN} or later`);
    return 1;
  }
  const where = onNpm(dir, version);
  if (where === 'there') return say(`${PACKAGE}@${version} is on npm already`);
  if (where === 'absent')
    return say(`${PACKAGE}: not on npm yet; its first version is published by hand (pnpm run publish-installer)`);
  if (where === 'unknown') {
    console.error(`${PACKAGE}: npm did not answer; this job can be run again`);
    return 1;
  }
  const refused = publishable(dir, version);
  if (refused !== undefined) {
    console.error(
      `${PACKAGE}@${version}: not published: ${refused}. Run again the jobs of the merge that made v${version}, or let the next release publish its own version.`,
    );
    return 1;
  }
  const { done, problem } = publishInstaller(dir, version);
  if (problem !== undefined) {
    console.error(`${PACKAGE}@${version}: ${problem}`);
    return 1;
  }
  return say(done ?? '');
}

function say(line: string): number {
  console.log(line);
  return 0;
}

/** The first publish of the installer, by a person signed in with `npm login`: from a clean checkout of the signed tag
 * of its version, npm's prompts (the two-factor code) shown. */
function publishByHand(): number {
  const dir = fileURLToPath(root);
  const who = spawnSync('npm', ['whoami'], { cwd: dir, encoding: 'utf8' });
  if (who.status !== 0) {
    console.error('npm: not signed in. Run `npm login` first, then this again.');
    return 1;
  }
  const version = declared(read(FILES.packageJson));
  const refused = publishable(dir, version);
  if (refused !== undefined) {
    console.error(`${PACKAGE}@${version}: not published: ${refused}`);
    return 1;
  }
  if (onNpm(dir, version) === 'there') return say(`${PACKAGE}@${version} is on npm already`);
  const { done, problem } = publishInstaller(dir, version, undefined, true);
  if (problem !== undefined) {
    console.error(`${PACKAGE}@${version}: ${problem}`);
    return 1;
  }
  console.log(`${done}, as ${who.stdout.trim()}.`);
  console.log(
    `Then link it to the npm job: npm trust github ${PACKAGE} --file ci.yml --repo Spice-Finance/tabrika --env release --allow-publish --yes`,
  );
  return 0;
}

/** Signs the version's tag, releases it here, then copies it to the public repository (each step skipped when done). */
function release(): number {
  const { packageJson, changelog } = tree();
  const version = declared(packageJson);
  const tag = `v${version}`;
  const key = process.env.RELEASE_SIGNING_KEY;
  if (!key) {
    console.error(`${tag}: RELEASE_SIGNING_KEY is not set, and a release tag is always signed`);
    return 1;
  }
  const dir = fileURLToPath(root);
  const signers = join(dir, SIGNERS);
  const keys = mkdtempSync(join(tmpdir(), 'tabrika-release-'));
  try {
    const keyFile = join(keys, 'key');
    writeFileSync(keyFile, key.endsWith('\n') ? key : `${key}\n`, { mode: 0o600 });
    process.env.GIT_COMMITTER_NAME ??= 'Tabrika release';
    process.env.GIT_COMMITTER_EMAIL ??= '41898282+github-actions[bot]@users.noreply.github.com';
    process.env.GIT_AUTHOR_NAME ??= process.env.GIT_COMMITTER_NAME;
    process.env.GIT_AUTHOR_EMAIL ??= process.env.GIT_COMMITTER_EMAIL;
    const notes = section(changelog, version) ?? '';
    if (run('git', ['tag', '--list', tag]) === tag) console.log(`${tag} is tagged already`);
    else {
      const signed = signTag(dir, tag, `Tabrika ${version}`, keyFile);
      if (!signed.ok) throw new Error(`could not sign ${tag}: ${signed.out}`);
      // the tag an install will check, checked the same way first: a key that is not in release-signers.txt stops here
      const { problem } = checkTag(dir, tag, signers, { main: 'HEAD' });
      if (problem !== undefined) {
        run('git', ['tag', '--delete', tag]);
        console.error(`${tag}: not released: ${problem}`);
        return 1;
      }
      run('git', ['push', 'origin', tag]);
      run('gh', ['release', 'create', tag, '--title', `Tabrika ${version}`, '--notes', notes]);
      console.log(`${tag}: tagged and released`);
    }
    // a token of the public repository's own App, minted by the job: git gets it as a header for that address alone
    const token = process.env.PUBLIC_TOKEN;
    if (!token) {
      console.log(`${tag}: no public copy (PUBLIC_TOKEN is not set)`);
      return 0;
    }
    const remote = process.env.PUBLIC_REPOSITORY || PUBLIC_REPOSITORY;
    const count = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    process.env[`GIT_CONFIG_KEY_${count}`] = `http.${remote}.extraheader`;
    process.env[`GIT_CONFIG_VALUE_${count}`] =
      `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
    process.env.GIT_CONFIG_COUNT = String(count + 1);
    const copied = copyRelease(dir, tag, {
      remote,
      keyFile,
      signers,
      message: `Tabrika ${version}\n\n${notes}`.trim(),
    });
    if (!copied.ok) {
      console.error(`${tag}: not copied to ${remote}: ${copied.problem}`);
      return 1;
    }
    console.log(copied.already ? `${tag} is in ${remote} already` : `${tag}: copied to ${remote} as ${copied.commit}`);
    return publicPages(remote, token, changelog);
  } finally {
    rmSync(keys, { recursive: true, force: true });
  }
}

const [command, ...args] = process.argv.slice(2);
const usage =
  'usage: node src/version/main.ts check [--base <ref>] | bump <major|minor|patch> | release | publish-installer | npm-release';
if (command === 'check') process.exitCode = check(args[0] === '--base' ? args[1] : undefined);
else if (command === 'bump' && (args[0] === 'major' || args[0] === 'minor' || args[0] === 'patch')) {
  process.exitCode = bump(args[0]);
} else if (command === 'release') process.exitCode = release();
else if (command === 'publish-installer') process.exitCode = publishByHand();
else if (command === 'npm-release') process.exitCode = npmRelease();
else {
  console.error(usage);
  process.exitCode = 2;
}
