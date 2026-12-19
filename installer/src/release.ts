// What the npm installer checks before it runs any code of the copy it cloned: the computer's tools, and that the
// copy's newest commit is a release signed by a key the package carries. No dependency: only Node and git.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitEnv, installedOnWindows } from './windows.ts';

export const REPOSITORY = 'https://github.com/spiceopenlab/tabrika.git';
/** The oldest agent-browser whose commands the relay's allow list was built from. */
export const AGENT_BROWSER_MIN = '0.45.0';
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** The fingerprint of each key in a `release-signers.txt` (ssh's allowed-signers lines: principal, options, key type,
 * key), as `ssh-keygen -l` prints it: `SHA256:` and the unpadded base64 of the SHA-256 of the key. A blank line, a
 * comment and a line with no key are left out. */
export function signerFingerprints(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] === '' || fields[0]?.startsWith('#')) continue;
    const at = fields.findIndex((field) => /^(ssh-|ecdsa-sha2-|sk-)/.test(field));
    const blob = at < 0 ? undefined : Buffer.from(fields[at + 1] ?? '', 'base64');
    if (blob === undefined || blob.length === 0) continue;
    found.push(`SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`);
  }
  return found;
}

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

/** How git runs: the program, the `-c` options before every command's own, those of a signature check, those a clone
 * writes into the copy it makes, and whether its environment is cleaned of the `GIT_*` variables that redirect it. */
export interface Git {
  file: string;
  always: string[];
  signing: string[];
  clone: string[];
  scrub: boolean;
}

/** macOS: git by its name, the system's own ssh-keygen and `false`, and hooks from `/dev/null`, all system paths there.
 * Windows has its own (windows.ts). */
export const MAC_GIT: Git = {
  file: 'git',
  always: [],
  signing: SSH_ONLY,
  clone: ['-c', 'core.hooksPath=/dev/null'],
  scrub: false,
};

/** The environment git runs with: this process's own, or that cleaned. */
export const envOf = (tools: Git): NodeJS.ProcessEnv | undefined => (tools.scrub ? gitEnv(process.env) : undefined);

/** git's answer: its output alone (a warning on stderr never mixes into a hash or a file). */
function gitIn(tools: Git, dir: string, ...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync(tools.file, [...tools.always, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: envOf(tools),
    windowsHide: true,
  });
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() };
}

/** Why the installer cannot run on `platform` (`osRelease` is `os.release()`, `10.0.<build>` on Windows 10 and 11), or
 * undefined on macOS and on Windows 10 1809 (build 17763) or later: the lines Tabrika's own entry points say. */
export function systemProblem(platform: NodeJS.Platform, osRelease = ''): string | undefined {
  if (platform === 'darwin') return undefined;
  if (platform !== 'win32') return 'Tabrika runs on macOS and Windows';
  const [major, , build] = osRelease.split('.').map((part) => Number.parseInt(part, 10));
  if (major === undefined || build === undefined || Number.isNaN(major) || Number.isNaN(build)) return undefined;
  return major < 10 || (major === 10 && build < 17_763) ? 'Tabrika needs Windows 10 version 1809 or later' : undefined;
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
export function checkRelease(
  dir: string,
  signers: string,
  min = '0.0.0',
  tools: Git = MAC_GIT,
): { tag?: string; problem?: string } {
  const git = (folder: string, ...args: string[]) => gitIn(tools, folder, ...args);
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
  const verified = git(dir, ...tools.signing, '-c', `gpg.ssh.allowedSignersFile=${signers}`, 'verify-tag', object);
  if (!verified.ok) return { problem: `${tag}'s signature is not one of the release keys this package carries` };
  let version = '';
  try {
    version = (JSON.parse(git(dir, 'show', `${head}:package.json`).out) as { version?: unknown }).version as string;
  } catch {}
  if (`v${version}` !== tag) return { problem: `${tag}'s package.json declares ${version || 'no version'}` };
  if (!atLeast(version, min)) return { problem: `${tag} is older than this installer, ${min}` };
  return { tag };
}

/** Runs a command, with `env` when given, else this process's own; a test gives its own. */
export type Run = (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => boolean;

/** Moves a checked copy into place: a line when it cannot. */
export type Move = (from: string, to: string) => string | undefined;

const rename: Move = (from, to) => {
  renameSync(from, to);
  return undefined;
};

/** Puts the release of `repository` at `app`, checked before any of its code can run: cloned beside it without a
 * checkout and without hooks, checked, checked out, then moved into place. A copy that fails stays nowhere. `git` is
 * how git runs here (Windows: windows.ts), and `move` how the copy goes into place (Windows: tried again while an
 * antivirus holds a file). */
export function fetchRelease(
  {
    app,
    repository,
    signers,
    min,
    git: tools = MAC_GIT,
    move = rename,
  }: { app: string; repository: string; signers: string; min: string; git?: Git; move?: Move },
  run: Run,
): { tag?: string; problem?: string } {
  const partial = `${app}.partial`;
  rmSync(partial, { recursive: true, force: true }); // an earlier run's, never checked out
  const env = envOf(tools);
  const cloned = run(
    tools.file,
    [
      ...tools.always,
      'clone',
      '--quiet',
      '--no-checkout',
      '--branch',
      'main',
      ...tools.clone,
      '-c',
      'transfer.fsckObjects=true',
      repository,
      partial,
    ],
    dirname(app),
    env,
  );
  if (!cloned) return { problem: `git could not clone ${repository}` };
  const checked = checkRelease(partial, signers, min, tools);
  if (
    checked.problem !== undefined ||
    !run(tools.file, [...tools.always, 'reset', '--quiet', '--hard', 'HEAD'], partial, env)
  ) {
    rmSync(partial, { recursive: true, force: true });
    return { problem: checked.problem ?? 'git could not check it out' };
  }
  const moved = move(partial, app);
  if (moved !== undefined) {
    rmSync(partial, { recursive: true, force: true });
    return { problem: moved };
  }
  return checked;
}

/** The folder of a Tabrika already on this Mac, the one its `tabrika` command (`~/.local/bin/tabrika`) runs: a git
 * install or an earlier one. The installer uses it instead of setting up a second copy. On Windows, given Tabrika's
 * folder there (%LOCALAPPDATA%\Tabrika), the one its `bin\tabrika.cmd` runs. */
export function installedAt(home: string, windowsHome?: string): string | undefined {
  if (windowsHome !== undefined) return installedOnWindows(windowsHome, process.env);
  try {
    const target = realpathSync(join(home, '.local/bin/tabrika'));
    const root = dirname(dirname(dirname(target)));
    return target === join(root, 'src/cli/main.ts') ? root : undefined;
  } catch {
    return undefined; // no command, or a link to nothing
  }
}
