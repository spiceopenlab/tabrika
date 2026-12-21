// A signed release tag, checked on a Windows runner with Windows' own ssh-keygen (System32\OpenSSH), then, as on a PC
// without it, with Git for Windows' own: each found as an update finds it, never on PATH, and run through the very `-c`
// list and environment the code builds. A throwaway key signs a tag in a temporary repository and the installer's check
// passes it; a tag signed by another key fails, as does one changed after it was signed, and any tag once the program
// that checks it is gone. No release key is used. Skipped on any other system.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { checkRelease, type Git } from '../../installer/src/release.ts';
import {
  gitEnv,
  hooksFolder,
  makeHooksFolder,
  sshTooOld,
  system32,
  windowsOptions,
} from '../../installer/src/windows.ts';
import { pathOf, spawnOptions } from '../../src/platform/command.ts';
import { isDrivePath } from '../../src/platform/system.ts';
import { windowsGitSetup } from '../../src/update/release.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** Who makes the test's commits and tags: kept by the cleaned environment, which drops every other `GIT_*`. */
const MAKER = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** A new folder in the profile's own temp folder: never the runner's real Tabrika folder. */
function profileFolder(prefix: string): string {
  const temp = join(homedir(), 'AppData', 'Local', 'Temp');
  mkdirSync(temp, { recursive: true });
  return mkdtempSync(join(temp, prefix));
}

/** The value a `-c name=value` pair of `list` gives `name`. */
function option(list: readonly string[], name: string): string | undefined {
  for (let at = 0; at < list.length - 1; at += 1) {
    const pair = list[at + 1] ?? '';
    if (list[at] === '-c' && pair.startsWith(`${name}=`)) return pair.slice(name.length + 1);
  }
  return undefined;
}

/** Windows' own OpenSSH, as the code finds it. */
const WINDOWS_SSH = system32(process.env, 'OpenSSH');
const fileThere = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

for (const { whose, there, folder } of [
  { whose: "Windows' own", there: fileThere, folder: /\\System32\\OpenSSH$/i },
  {
    whose: "Git for Windows' own, on a PC without Windows' own,",
    there: (path: string) => !path.toLowerCase().startsWith(WINDOWS_SSH.toLowerCase()) && fileThere(path),
    folder: /\\usr\\bin$/i,
  },
])
  describe(`a signed release tag, checked with ${whose} ssh-keygen`, onWindows, () => {
    let dir = '';
    let repo = '';
    let signers = '';
    let tools: Git;
    let sshKeygen = '';

    /** git as Tabrika runs it, in the test's repository: its options first, the cleaned environment, no shell. */
    const git = (...args: string[]): { ok: boolean; out: string } => {
      const result = spawnSync(
        tools.file,
        [...tools.always, ...args],
        spawnOptions({ cwd: repo, encoding: 'utf8', env: gitEnv({ ...process.env, ...MAKER }), timeout: 30_000 }),
      );
      return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
    };
    const ok = (result: { ok: boolean; out: string }): void => assert.ok(result.ok, result.out);
    const key = (name: string): string => join(dir, name);

    /** A commit that declares `version`, then its tag signed by `signer`, as the release job signs one (signTag). */
    const release = (version: string, signer: string): void => {
      writeFileSync(join(repo, 'package.json'), `{\n  "name": "tabrika",\n  "version": "${version}"\n}\n`);
      ok(git('add', 'package.json'));
      ok(git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `version ${version}`));
      const tag = `v${version}`;
      ok(
        git(
          ...tools.signing,
          '-c',
          'gpg.format=ssh',
          '-c',
          `user.signingkey=${key(signer)}`,
          'tag',
          '-s',
          '-m',
          tag,
          tag,
        ),
      );
    };

    before(() => {
      dir = profileFolder('tabrika-tag-');
      const hooks = hooksFolder(dir);
      assert.equal(makeHooksFolder(hooks), undefined);
      const found = windowsGitSetup({
        path: pathOf(process.env),
        node: process.execPath,
        hooks,
        env: process.env,
        isFile: there,
      });
      assert.ok(typeof found !== 'string', `Git for Windows found: ${found}`);
      tools = found;
      sshKeygen = option(tools.signing, 'gpg.ssh.program') ?? '';
      for (const name of ['release', 'other']) {
        const made = spawnSync(
          sshKeygen,
          ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', key(name)],
          spawnOptions({ encoding: 'utf8', timeout: 30_000 }),
        );
        assert.equal(made.status, 0, `ssh-keygen made the ${name} key: ${made.stderr}`);
      }
      const [type, publicKey] = readFileSync(`${key('release')}.pub`, 'utf8').split(' ');
      signers = join(dir, 'release-signers.txt');
      writeFileSync(signers, `release@tabrika namespaces="git" ${type} ${publicKey}\n`);
      repo = join(dir, 'repo');
      mkdirSync(repo);
      ok(git('init', '--quiet', '--initial-branch=main'));
    });

    after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

    it("is that ssh-keygen, 8.2 or later, with Git for Windows' false.exe for any other signature", (t) => {
      assert.ok(isDrivePath(sshKeygen) && folder.test(dirname(sshKeygen)), sshKeygen);
      const never = option(tools.signing, 'gpg.program') ?? '';
      assert.match(never, /\\usr\\bin\\false\.exe$/i);
      assert.ok(fileThere(never), never);
      for (const name of ['gpg.openpgp.program', 'gpg.x509.program'])
        assert.equal(option(tools.signing, name), never, name);
      const ssh = spawnSync(join(dirname(sshKeygen), 'ssh.exe'), ['-V'], spawnOptions({ encoding: 'utf8' }));
      const line = `${ssh.stderr ?? ''}${ssh.stdout ?? ''}`.trim().split(/\r?\n/)[0] ?? '';
      const version = spawnSync(tools.file, ['--version'], spawnOptions({ encoding: 'utf8' })).stdout?.trim();
      t.diagnostic(`${version} at ${tools.file}; ${line}`);
      assert.equal(sshTooOld(line), undefined, line);
      assert.equal(option(tools.always, 'core.autocrlf'), 'false');
      assert.equal(option(tools.always, 'core.eol'), 'lf');
      assert.equal(option(tools.always, 'core.fsmonitor'), 'false');
      assert.equal(option(tools.always, 'core.hooksPath'), hooksFolder(dir));
      const every = [...tools.always, ...tools.signing];
      assert.ok(!every.some((arg) => arg.includes('/usr/bin') || arg.includes('/dev/null')), every.join(' '));
    });

    it('passes a tag signed by a release key, and refuses one signed by another key', () => {
      release('1.0.0', 'release');
      assert.deepEqual(checkRelease(repo, signers, '0.0.0', tools), { tag: 'v1.0.0' });
      release('1.0.1', 'other');
      assert.equal(
        checkRelease(repo, signers, '0.0.0', tools).problem,
        "v1.0.1's signature is not one of the release keys this package carries",
      );
    });

    it('refuses a tag changed after a release key signed it', () => {
      release('1.0.2', 'release');
      assert.deepEqual(checkRelease(repo, signers, '0.0.0', tools), { tag: 'v1.0.2' });
      const signed = git('cat-file', 'tag', 'v1.0.2').out;
      const changed = signed.replace('\n\nv1.0.2\n', '\n\nv1.0.2, and more\n');
      assert.notEqual(changed, signed);
      const text = join(dir, 'changed-tag');
      writeFileSync(text, `${changed}\n`);
      const made = git('hash-object', '-t', 'tag', '-w', '--no-filters', text);
      ok(made);
      ok(git('update-ref', 'refs/tags/v1.0.2', made.out));
      assert.equal(
        checkRelease(repo, signers, '0.0.0', tools).problem,
        "v1.0.2's signature is not one of the release keys this package carries",
      );
    });

    it('refuses a good tag when the program that checks it is not there', () => {
      release('1.0.3', 'release');
      const gone = windowsOptions(dir, hooksFolder(dir), join(dir, 'no-ssh-keygen.exe'));
      assert.equal(
        checkRelease(repo, signers, '0.0.0', { ...tools, ...gone }).problem,
        "v1.0.3's signature is not one of the release keys this package carries",
      );
      assert.deepEqual(checkRelease(repo, signers, '0.0.0', tools), { tag: 'v1.0.3' });
    });
  });
