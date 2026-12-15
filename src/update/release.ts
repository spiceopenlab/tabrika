// Signed release tags, with git alone: the release job signs a version's tag with an SSH key, and an update trusts a
// tag only when it is that version's own signed tag object, signed with a key of the signers file this copy already
// holds, naming a commit on main that declares that version.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declared } from '../version/version.ts';

/** Runs git in a folder: whether it worked, and its output (stderr when it failed). */
export function git(dir: string, ...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  return {
    ok: result.status === 0,
    out: (result.status === 0 ? result.stdout : result.stderr || result.stdout).trim(),
  };
}

/** SSH signatures only, done and checked by ssh-keygen: whatever program the person's own git config names (a
 * password manager's signer, which cannot check), and never their gpg or X.509 keys, which a tag could otherwise carry
 * to be checked against instead of the release keys. */
const SSH_ONLY = [
  '-c',
  'gpg.ssh.program=/usr/bin/ssh-keygen',
  '-c',
  'gpg.program=/usr/bin/false',
  '-c',
  'gpg.openpgp.program=/usr/bin/false',
  '-c',
  'gpg.x509.program=/usr/bin/false',
];

export interface TagCheck {
  /** The commit the tag names, when it can be trusted. */
  commit?: string;
  /** Why it cannot be trusted. */
  problem?: string;
}

/**
 * Checks a release tag `v<version>`: it must be a tag object made under that very name (so a signed tag copied under a
 * higher name is refused), carry an SSH signature that `git verify-tag` finds made by a key of `signers`, and name a
 * commit on `main` whose package.json declares that version. With `above`, the commit must also come strictly after
 * that one (the folder's own), so an old release under any name can never hold an install in place.
 */
export function checkTag(
  dir: string,
  tag: string,
  signers: string,
  { main = 'origin/main', above }: { main?: string; above?: string } = {},
): TagCheck {
  if (!existsSync(signers))
    return { problem: `there is no ${signers} to check it against: run \`tabrika install\` again` };
  const ref = git(dir, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`);
  if (!ref.ok) return { problem: 'there is no such tag' };
  const object = ref.out;
  if (git(dir, 'cat-file', '-t', object).out !== 'tag') return { problem: 'it is not a signed tag' };
  const body = git(dir, 'cat-file', 'tag', object).out;
  const header = new Map(
    body
      .slice(0, body.indexOf('\n\n') === -1 ? undefined : body.indexOf('\n\n'))
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)] as const),
  );
  if (header.get('tag') !== tag) return { problem: `it is the tag ${header.get('tag')} under another name` };
  const commit = header.get('object') ?? '';
  if (header.get('type') !== 'commit' || !/^[0-9a-f]{40,64}$/.test(commit)) return { problem: 'it names no commit' };
  if (!body.includes('-----BEGIN SSH SIGNATURE-----') || /-----BEGIN (PGP|SIGNED MESSAGE)/.test(body))
    return { problem: 'it is not signed with an SSH key' };
  const verified = git(dir, ...SSH_ONLY, '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', object);
  if (!verified.ok) {
    // git's whole answer: for another key its first line still says "Good signature", and the next "No principal matched"
    const why =
      verified.out
        .split('\n')
        .filter((line) => line.trim() !== '')
        .join(' ') || 'no reason given';
    return { problem: `its signature is not one of the release keys (${why})` };
  }
  if (!git(dir, 'merge-base', '--is-ancestor', commit, main).ok) return { problem: `its commit is not on ${main}` };
  if (above !== undefined && (commit === above || !git(dir, 'merge-base', '--is-ancestor', above, commit).ok))
    return { problem: 'its commit does not come after the one this copy runs' };
  const packageJson = git(dir, 'show', `${commit}:package.json`);
  let version = '';
  try {
    version = packageJson.ok ? declared(packageJson.out) : '';
  } catch {
    // an unreadable package.json declares nothing
  }
  if (`v${version}` !== tag) return { problem: `its package.json declares ${version || 'no version'}` };
  return { commit };
}

/** Signs and makes a release tag on a commit (HEAD by default) with an SSH key (the release job). */
export function signTag(
  dir: string,
  tag: string,
  message: string,
  keyFile: string,
  target = 'HEAD',
): { ok: boolean; out: string } {
  return git(
    dir,
    ...SSH_ONLY,
    '-c',
    'gpg.format=ssh',
    '-c',
    `user.signingkey=${keyFile}`,
    'tag',
    '-s',
    '-m',
    message,
    tag,
    target,
  );
}

/** What copying a release to the public repository did. */
export type Copy = { ok: true; commit?: string; already?: true } | { ok: false; problem: string };

/**
 * Copies the release tagged `tag` in `source` to the public repository `remote` (the release job): one commit of the
 * release's tree on top of the public main (none the first time), so the public history holds releases only and nothing
 * of the private one; then that commit's own signed tag, checked as an install checks it, both pushed at once. A tag the
 * public repository holds already is left as it is.
 */
export function copyRelease(
  source: string,
  tag: string,
  { remote, keyFile, signers, message }: { remote: string; keyFile: string; signers: string; message: string },
): Copy {
  const work = mkdtempSync(join(tmpdir(), 'tabrika-copy-'));
  const at = (...args: string[]) => git(work, ...args);
  const fail = (step: string, out: string): Copy => ({ ok: false, problem: `${step}: ${out || 'no reason given'}` });
  try {
    if (!at('init', '--quiet', '--bare').ok) return fail('could not make a work repository', '');
    const listed = at('ls-remote', remote, 'refs/heads/main', `refs/tags/${tag}`);
    if (!listed.ok) return fail(`could not read ${remote}`, listed.out);
    const refs = new Map(
      listed.out
        .split('\n')
        .filter((line) => line.includes('\t'))
        .map((line) => [line.slice(line.indexOf('\t') + 1), line.slice(0, line.indexOf('\t'))] as const),
    );
    if (refs.has(`refs/tags/${tag}`)) return { ok: true, already: true };
    const main = refs.get('refs/heads/main');
    if (main !== undefined) {
      const fetched = at('fetch', '--quiet', '--no-tags', remote, '+refs/heads/main:refs/heads/main');
      if (!fetched.ok) return fail('could not fetch the public main', fetched.out);
    }
    const release = at('fetch', '--quiet', '--no-tags', source, `+refs/tags/${tag}:refs/release/${tag}`);
    if (!release.ok) return fail(`could not read ${tag} here`, release.out);
    const tree = at('rev-parse', '--verify', `refs/release/${tag}^{tree}`);
    if (!tree.ok) return fail(`${tag} names no tree`, tree.out);
    const commit = at('commit-tree', tree.out, ...(main === undefined ? [] : ['-p', main]), '-m', message);
    if (!commit.ok) return fail('could not make the public commit', commit.out);
    const moved = at('update-ref', 'refs/heads/main', commit.out);
    if (!moved.ok) return fail('could not move the public main', moved.out);
    const signed = signTag(work, tag, message.split('\n')[0] ?? tag, keyFile, commit.out);
    if (!signed.ok) return fail(`could not sign ${tag}`, signed.out);
    const { problem } = checkTag(work, tag, signers, { main: 'refs/heads/main' });
    if (problem !== undefined) return fail(`${tag} would not pass an install's check`, problem);
    const pushed = at(
      'push',
      '--quiet',
      '--atomic',
      remote,
      'refs/heads/main:refs/heads/main',
      `refs/tags/${tag}:refs/tags/${tag}`,
    );
    if (!pushed.ok) return fail(`could not push to ${remote}`, pushed.out);
    return { ok: true, commit: commit.out };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
