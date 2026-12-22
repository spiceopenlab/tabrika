// What the npm installer checks before it runs any code of the copy it cloned: the computer's tools, and that the
// copy's newest commit is a release signed by a key the package carries. Only Node and git run here; the package's one
// dependency, pnpm, runs once the copy is checked.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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

/** The script that runs the pnpm package at `folder`; undefined when the package is not there whole (an install that
 * stopped half way leaves some of it), is another package, or, with `version`, is another version. */
export function pnpmScript(folder: string, version?: string): string | undefined {
  const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  const script = join(folder, 'bin', 'pnpm.cjs');
  if (!isFile(script) || !isFile(join(folder, 'dist', 'pnpm.cjs'))) return undefined;
  try {
    const own = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { name?: string; version?: string };
    return own.name === 'pnpm' && (version === undefined || own.version === version) ? script : undefined;
  } catch {
    return undefined;
  }
}

/** This package's own pnpm, exactly `version`, a script this Node runs, which npm put in the package's own
 * `node_modules` or in the one the package is in; undefined when it is in neither (the pnpm beside a package installed
 * with `--global` is the person's, of any version). Only those two are looked in: Node's own search goes on to every
 * folder above, up to `C:\node_modules`, which any account of a PC may make. */
export function pnpmBeside(folder: string, version: string): string | undefined {
  const beside = dirname(join(folder, 'package.json'));
  const above = dirname(beside);
  for (const modules of [join(beside, 'node_modules'), ...(basename(above) === 'node_modules' ? [above] : [])]) {
    const script = pnpmScript(join(modules, 'pnpm'), version);
    if (script !== undefined) return script;
  }
  return undefined;
}

/** The environment that pnpm runs in, Tabrika's own or the person's: it stays the pnpm that runs, where it would else
 * fetch and run the version package.json names (a newer pnpm fetches it as a program of its own, which Windows may not
 * start); and the `node` of a script it runs is this Node, whatever PATH has. Each pnpm has its own switch for that:
 * pnpm 9 and 10 read manage-package-manager-versions, from `npm_config_*` and from `pnpm_config_*`; pnpm 11, which
 * removed it, reads pm-on-fail from `pnpm_config_*` only. */
export function ownPnpmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...env,
    npm_config_manage_package_manager_versions: 'false',
    pnpm_config_manage_package_manager_versions: 'false',
    pnpm_config_pm_on_fail: 'ignore',
    npm_config_scripts_prepend_node_path: 'true',
  };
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
 * antivirus holds a file). `failed` says which step a problem is of: only one of its `signature` says that the copy is
 * not a release. */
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
): { tag?: string; problem?: string; failed?: 'download' | 'signature' | 'place' } {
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
  if (!cloned) return { failed: 'download', problem: `git could not clone ${repository}` };
  const checked = checkRelease(partial, signers, min, tools);
  if (checked.problem !== undefined) {
    rmSync(partial, { recursive: true, force: true });
    return { failed: 'signature', problem: checked.problem };
  }
  const moved = run(tools.file, [...tools.always, 'reset', '--quiet', '--hard', 'HEAD'], partial, env)
    ? move(partial, app)
    : 'git could not check it out';
  if (moved !== undefined) {
    rmSync(partial, { recursive: true, force: true });
    return { failed: 'place', problem: moved };
  }
  return checked;
}

/** What the installer says when the release is not in place, by the step that failed: only a copy whose signature is not
 * right is called that. `app` is where it goes, `again` the line that tries once more. */
export function fetchFailure(
  { failed, problem }: { failed?: string | undefined; problem: string },
  app: string,
  again: string,
): string {
  if (failed === 'download')
    return `Could not download Tabrika from GitHub: check your connection, then run this again. Nothing was installed.\n  ${again}`;
  if (failed === 'signature')
    return `the copy is not a signed release (${problem}): nothing of it ran, and it is removed. Try again later:\n  ${again}\nIf it says so again, tell us: https://github.com/spiceopenlab/tabrika/issues`;
  return `could not put Tabrika in ${app} (${problem}). Nothing was installed. Run this again:\n  ${again}`;
}

/** Whether a Tabrika folder has its packages, all of them: pnpm writes this file last, so an install that was stopped
 * halfway has a node_modules without it. */
export const packagesWhole = (app: string, exists: (path: string) => boolean = existsSync): boolean =>
  exists(join(app, 'node_modules', '.modules.yaml'));

/** A version as package.json declares one: `major.minor.patch`. */
const PLAIN_VERSION = /^\d+\.\d+\.\d+$/;

/** The version a Tabrika folder's package.json declares; undefined when it cannot be read or declares none. */
export function versionIn(app: string): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof version === 'string' && PLAIN_VERSION.test(version) ? version : undefined;
  } catch {
    return undefined;
  }
}

/** The version of the Tabrika at `app` when it has no `tabrika` command (at `command`) and is older than this installer
 * (`own`): its code is there and the command is not, as after an install that stopped early or a `tabrika uninstall`,
 * which keeps the code. Such a copy is set aside and fetched again. Undefined for any other folder: one with its
 * command, one at this installer's version or newer (its own install goes on from there), one whose version cannot be
 * read. */
export function unfinishedCopy(
  { app, command, own }: { app: string; command: string; own: string },
  exists: (path: string) => boolean = existsSync,
  versionAt: (app: string) => string | undefined = versionIn,
): string | undefined {
  if (!exists(join(app, 'src', 'cli', 'main.ts')) || exists(command)) return undefined;
  const version = versionAt(app);
  return version === undefined || atLeast(version, own) ? undefined : version;
}

/** Where a copy at `app`, of `version`, is set aside: `<app>.old-<version>`, and the time after it when a copy set
 * aside before has that name. */
export function asideOf(
  app: string,
  version: string,
  exists: (path: string) => boolean = existsSync,
  now: () => number = Date.now,
): string {
  const aside = `${app}.old-${version}`;
  return exists(aside) ? `${aside}-${now()}` : aside;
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
