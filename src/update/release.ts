// Signed release tags, with git alone: the release job signs a version's tag with an SSH key, and an update trusts a
// tag only when it is that version's own signed tag object, signed with a key of the signers file this copy already
// holds, naming a commit on main that declares that version.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Git } from '../../installer/src/release.ts';
import { gitEnv, hooksFolder, makeHooksFolder, type ToolRun, windowsGit } from '../../installer/src/windows.ts';
import { cachedCommand, pathOf, readTools, type Tools } from '../platform/command.ts';
import { homeFor, systemOf } from '../platform/system.ts';
import { declared } from '../version/version.ts';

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

/** git on macOS, and on Linux where the release job runs: by its name, with the system's own ssh-keygen and `false`. */
const POSIX_GIT: Git = { file: 'git', always: [], signing: SSH_ONLY, clone: [], scrub: false };

export interface WindowsLookup {
  /** PATH, `;` between folders. */
  path: string;
  /** The Node that runs a script a `.cmd` names: process.execPath. */
  node: string;
  /** The tools setup saved (tools.json): git's path there is used while it is still a file. */
  saved?: Tools;
  /** The empty hooks folder, made already. */
  hooks: string;
  env: NodeJS.ProcessEnv;
  isFile?: (path: string) => boolean;
  read?: (path: string) => string;
  run?: ToolRun;
}

/** git on Windows: its saved path, else found on PATH's absolute folders, then set up as the installer sets it up
 * (Windows' own ssh-keygen by its full path, else Git for Windows', whose `false.exe` refuses other signatures; line
 * ends kept, no file monitor, the empty hooks folder, a cleaned environment); or why it cannot check a release. */
export function windowsGitSetup({
  path,
  node,
  saved = {},
  hooks,
  env,
  isFile,
  read,
  run,
}: WindowsLookup): Git | string {
  const { command } = cachedCommand('git', saved, {
    system: 'win32',
    path,
    node,
    ...(isFile && { isFile }),
    ...(read && { read }),
  });
  if (typeof command === 'string') return command.replace(/^tabrika: /, '');
  if (command.prefix.length > 0) return `git on PATH is a script (${command.prefix[0]}), not Git for Windows`;
  return windowsGit({ git: command.file, hooks, env }, run, isFile);
}

/** git as an update runs it on `platform`: today's on macOS (and Linux); on Windows, what `windows` finds. */
export function gitFor(platform: NodeJS.Platform, windows: () => Git | string): Git | string {
  return systemOf(platform) === 'win32' ? windows() : POSIX_GIT;
}

let found: Git | string | undefined;

/** git as this computer runs it, found once; on Windows from Tabrika's folder: the saved path, the hooks folder. */
export function gitSetup(): Git | string {
  found ??= gitFor(process.platform, () => {
    const home = homeFor('win32', process.env);
    const hooks = hooksFolder(home);
    const notEmpty = makeHooksFolder(hooks);
    if (notEmpty !== undefined) return notEmpty;
    const path = pathOf(process.env);
    return windowsGitSetup({ path, node: process.execPath, saved: readTools(home), hooks, env: process.env });
  });
  return found;
}

/** How long one local git command may take. */
const GIT_MS = 5 * 60_000;
/** Runs git in a folder: whether it worked, and its output (stderr when it failed). */
export function git(dir: string, ...args: string[]): { ok: boolean; out: string } {
  const tools = gitSetup();
  if (typeof tools === 'string') return { ok: false, out: tools };
  const result = spawnSync(tools.file, [...tools.always, ...args], {
    cwd: dir,
    encoding: 'utf8',
    // a git a scan or a prompt holds for long is a git that failed: an update never hangs on one
    timeout: GIT_MS,
    env: tools.scrub ? gitEnv(process.env) : undefined,
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    out: (result.status === 0 ? result.stdout : result.stderr || result.stdout).trim(),
  };
}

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
  const tools = gitSetup();
  if (typeof tools === 'string') return { problem: tools };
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
  const verified = git(dir, ...tools.signing, '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', object);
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
  const tools = gitSetup();
  if (typeof tools === 'string') return { ok: false, out: tools };
  return git(
    dir,
    ...tools.signing,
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

/**
 * Puts a tree left half moved back on its own commit, once that commit passes again as its version's signed release
 * on `main`: on Windows an antivirus can hold a file while git moves the tree, which leaves some files moved and others
 * not, and the next check moves it again. The files the move added go too; ignored ones (node_modules, the built
 * extension) stay.
 */
export function backToRelease(
  dir: string,
  signers: string,
  { main = 'origin/main' }: { main?: string } = {},
): { tag?: string; problem?: string } {
  const head = git(dir, 'rev-parse', 'HEAD').out;
  const packageJson = git(dir, 'show', 'HEAD:package.json');
  let version = '';
  try {
    version = packageJson.ok ? declared(packageJson.out) : '';
  } catch {
    // an unreadable package.json declares nothing
  }
  const tag = `v${version}`;
  const checked = checkTag(dir, tag, signers, { main });
  if (checked.problem !== undefined)
    return { problem: `its own commit is not a signed release (${tag}: ${checked.problem})` };
  if (checked.commit !== head) return { problem: `its own commit is not the one ${tag} names` };
  const reset = git(dir, 'reset', '--quiet', '--hard', head);
  if (!reset.ok) return { problem: `git could not put it back on ${tag}: ${reset.out}` };
  const cleaned = git(dir, 'clean', '--quiet', '--force', '-d');
  if (!cleaned.ok) return { problem: `git could not remove what the move added: ${cleaned.out}` };
  return { tag };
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
