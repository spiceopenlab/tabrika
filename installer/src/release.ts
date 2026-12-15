// What the npm installer checks before it runs any code of the copy it cloned: the Mac's tools, and that the copy's
// newest commit is a release signed by a key the package carries. No dependency: only Node and git.
import { spawnSync } from 'node:child_process';
import { realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const REPOSITORY = 'https://github.com/spiceopenlab/tabrika.git';
/** The oldest agent-browser whose commands the relay's allow list was built from. */
export const AGENT_BROWSER_MIN = '0.45.0';
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Only SSH signatures, checked by the system's ssh-keygen: never gpg or X.509, which a tag could otherwise carry. */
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

/** git's answer: its output alone (a warning on stderr never mixes into a hash or a file). */
function git(dir: string, ...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

const parts = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

/** Whether `version` is at least `min`, both `major.minor.patch`. */
export function atLeast(version: string, min: string): boolean {
  const [a, b] = [parts(version), parts(min)];
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return true;
}

/** The Homebrew packages to install first, from what each tool printed for `--version` (undefined: it did not run). */
export function missingTools(printed: {
  git?: string | undefined;
  pnpm?: string | undefined;
  agentBrowser?: string | undefined;
}): string[] {
  const missing: string[] = [];
  if (printed.git === undefined) missing.push('git');
  if (printed.pnpm === undefined) missing.push('pnpm');
  const version = /(\d+\.\d+\.\d+)/.exec(printed.agentBrowser ?? '')?.[1];
  if (printed.agentBrowser === undefined || (version !== undefined && !atLeast(version, AGENT_BROWSER_MIN))) {
    missing.push('agent-browser');
  }
  return missing;
}

/** The release the copy's newest commit is, checked as an update checks one: a tag `v<x.y.z>` on that commit, under
 * its own name, signed with SSH by a key of `signers`, whose package.json declares that version, and not older than
 * `min` (the package's own version: an old signed release is refused). */
export function checkRelease(dir: string, signers: string, min = '0.0.0'): { tag?: string; problem?: string } {
  const head = git(dir, 'rev-parse', 'HEAD').out;
  const tags = git(dir, 'tag', '--points-at', 'HEAD', '--list', 'v*')
    .out.split('\n')
    .filter((tag) => RELEASE.test(tag))
    .sort((a, b) => {
      const [x, y] = [parts(a.slice(1)), parts(b.slice(1))];
      return (y[0] ?? 0) - (x[0] ?? 0) || (y[1] ?? 0) - (x[1] ?? 0) || (y[2] ?? 0) - (x[2] ?? 0);
    });
  const tag = tags[0];
  if (tag === undefined) return { problem: 'its newest commit is not a release' };
  const object = git(dir, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`).out;
  if (git(dir, 'cat-file', '-t', object).out !== 'tag') return { problem: `${tag} is not a signed tag` };
  const body = git(dir, 'cat-file', 'tag', object).out;
  const header = new Map(
    body
      .slice(0, body.indexOf('\n\n') === -1 ? undefined : body.indexOf('\n\n'))
      .split('\n')
      .map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)] as const),
  );
  if (header.get('tag') !== tag) return { problem: `${tag} is the tag ${header.get('tag')} under another name` };
  if (header.get('object') !== head) return { problem: `${tag} names another commit` };
  if (!body.includes('-----BEGIN SSH SIGNATURE-----') || /-----BEGIN (PGP|SIGNED MESSAGE)/.test(body)) {
    return { problem: `${tag} is not signed with an SSH key` };
  }
  const verified = git(dir, ...SSH_ONLY, '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', object);
  if (!verified.ok) return { problem: `${tag}'s signature is not one of the release keys this package carries` };
  let version = '';
  try {
    version = (JSON.parse(git(dir, 'show', `${head}:package.json`).out) as { version?: unknown }).version as string;
  } catch {}
  if (`v${version}` !== tag) return { problem: `${tag}'s package.json declares ${version || 'no version'}` };
  if (!atLeast(version, min)) return { problem: `${tag} is older than this installer, ${min}` };
  return { tag };
}

/** Runs a command; a test gives its own. */
export type Run = (command: string, args: string[], cwd: string) => boolean;

/** Puts the release of `repository` at `app`, checked before any of its code can run: cloned beside it without a
 * checkout and without hooks, checked, checked out, then moved into place. A copy that fails stays nowhere. */
export function fetchRelease(
  { app, repository, signers, min }: { app: string; repository: string; signers: string; min: string },
  run: Run,
): { tag?: string; problem?: string } {
  const partial = `${app}.partial`;
  rmSync(partial, { recursive: true, force: true }); // an earlier run's, never checked out
  const cloned = run(
    'git',
    [
      'clone',
      '--quiet',
      '--no-checkout',
      '--branch',
      'main',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'transfer.fsckObjects=true',
      repository,
      partial,
    ],
    dirname(app),
  );
  if (!cloned) return { problem: `git could not clone ${repository}` };
  const checked = checkRelease(partial, signers, min);
  if (checked.problem !== undefined || !run('git', ['reset', '--quiet', '--hard', 'HEAD'], partial)) {
    rmSync(partial, { recursive: true, force: true });
    return { problem: checked.problem ?? 'git could not check it out' };
  }
  renameSync(partial, app);
  return checked;
}

/** The folder of a Tabrika already on this Mac, the one its `tabrika` command (`~/.local/bin/tabrika`) runs: a git
 * install or an earlier one. The installer uses it instead of setting up a second copy. */
export function installedAt(home: string): string | undefined {
  try {
    const target = realpathSync(join(home, '.local/bin/tabrika'));
    const root = dirname(dirname(dirname(target)));
    return target === join(root, 'src/cli/main.ts') ? root : undefined;
  } catch {
    return undefined; // no command, or a link to nothing
  }
}
