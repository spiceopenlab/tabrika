// Tabrika's versions, from the command line:
//   check [--base <ref>]          package.json, the manifest and CHANGELOG.md agree; with a base, a change that ships
//                                 code has a new version (CI runs it on each pull request)
//   bump <major|minor|patch>      the next version in package.json and the manifest, and its CHANGELOG.md section
//                                 from the feat, fix and perf commits since the last tag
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
import { declared, next, type Part, problems, section, withoutPage, withSection, withVersion } from './version.ts';

const root = new URL('../../', import.meta.url);
const FILES = { packageJson: 'package.json', manifest: 'extension/manifest.json', changelog: 'CHANGELOG.md' } as const;

const read = (file: string): string => readFileSync(new URL(file, root), 'utf8');
const write = (file: string, text: string): void => writeFileSync(new URL(file, root), text);

/** Runs a command in the repo: its output, or a thrown error with its message. */
function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

function tree() {
  return { packageJson: read(FILES.packageJson), manifest: read(FILES.manifest), changelog: read(FILES.changelog) };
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
  const { packageJson, manifest, changelog } = tree();
  const version = next(declared(packageJson), part);
  const last = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], { cwd: root, encoding: 'utf8' });
  const range = last.status === 0 ? [`${last.stdout.trim()}..HEAD`] : [];
  const subjects = run('git', ['log', '--format=%s', '--no-merges', ...range])
    .split('\n')
    .reverse();
  const date = new Date().toISOString().slice(0, 10);
  write(FILES.packageJson, withVersion(packageJson, version));
  write(FILES.manifest, withVersion(manifest, version));
  write(FILES.changelog, withSection(changelog, version, date, subjects));
  console.log(`version ${version}: package.json, the manifest and CHANGELOG.md. Read the new section, then commit.`);
  return 0;
}

const PUBLIC_REPOSITORY = 'https://github.com/spiceopenlab/tabrika.git';

/** A release page in the public repository for each of its release tags that has none, with that version's notes. */
function publicPages(remote: string, token: string, changelog: string): number {
  const slug = /github\.com\/([^/]+\/[^/.]+)/.exec(remote)?.[1];
  if (slug === undefined) return 0;
  const gh = (args: string[]) =>
    spawnSync('gh', [...args, '--repo', slug], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GH_TOKEN: token },
    });
  const listed = gh(['release', 'list', '--json', 'tagName', '--jq', '.[].tagName', '--limit', '1000']);
  if (listed.status !== 0) {
    console.error(`${slug}: cannot list its releases: ${listed.stderr.trim()}`);
    return 1;
  }
  // the tags through the API, as the pages: git in this checkout already sends the job's own token for github.com
  const tags = gh(['api', `repos/${slug}/git/matching-refs/tags/v`, '--paginate', '--jq', '.[].ref']);
  if (tags.status !== 0) {
    console.error(`${slug}: cannot list its tags: ${tags.stderr.trim()}`);
    return 1;
  }
  for (const tag of withoutPage(tags.stdout, listed.stdout.split('\n'))) {
    const version = tag.slice(1);
    const made = gh([
      'release',
      'create',
      tag,
      '--verify-tag',
      '--title',
      `Tabrika ${version}`,
      '--notes',
      section(changelog, version) ?? '',
    ]);
    if (made.status !== 0) {
      console.error(`${slug}: no release page for ${tag}: ${made.stderr.trim()}`);
      return 1;
    }
    console.log(`${slug}: release page for ${tag}`);
  }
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
const usage = 'usage: node src/version/main.ts check [--base <ref>] | bump <major|minor|patch> | release';
if (command === 'check') process.exitCode = check(args[0] === '--base' ? args[1] : undefined);
else if (command === 'bump' && (args[0] === 'major' || args[0] === 'minor' || args[0] === 'patch')) {
  process.exitCode = bump(args[0]);
} else if (command === 'release') process.exitCode = release();
else {
  console.error(usage);
  process.exitCode = 2;
}
