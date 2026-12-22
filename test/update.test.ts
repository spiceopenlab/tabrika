import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { type ToolRun, windowsGit } from '../installer/src/windows.ts';
import { CHECKED, checkInBackground } from '../src/update/check.ts';
import { backToRelease, checkTag, copyRelease, git, gitFor, signTag, windowsGitSetup } from '../src/update/release.ts';
import { CHECK_EVERY_MS, chooseRelease, due, mayReset, skipReason, versionOf } from '../src/update/update.ts';

const clean = {
  branch: 'main',
  upstream: 'origin/main',
  dirty: false,
  origin: 'https://github.com/spiceopenlab/tabrika.git',
};

describe('automatic updates', () => {
  it('follow the releases only in a clean checkout of main that tracks origin, and never when turned off', () => {
    assert.equal(skipReason(clean, false), undefined);
    assert.match(skipReason(clean, true) ?? '', /are off/);
    assert.match(skipReason({ ...clean, branch: 'pepper-logo' }, false) ?? '', /on pepper-logo, not main/);
    assert.match(skipReason({ ...clean, branch: 'HEAD' }, false) ?? '', /not main/);
    assert.match(skipReason({ ...clean, upstream: '' }, false) ?? '', /does not track/);
    assert.match(skipReason({ ...clean, dirty: true }, false) ?? '', /changes of its own/);
    assert.equal(skipReason({ ...clean, origin: 'git@github.com:spiceopenlab/tabrika.git' }, false), undefined);
    assert.equal(skipReason({ ...clean, origin: 'https://github.com/Spice-Finance/tabrika' }, false), undefined);
    assert.match(
      skipReason({ ...clean, origin: 'https://github.com/someone/tabrika.git' }, false) ?? '',
      /not spiceopenlab\/tabrika/,
    );
    assert.match(skipReason({ ...clean, origin: '' }, false) ?? '', /not set/);
  });

  it('look at most every 6 hours, and at once after the clock went back', () => {
    const now = Date.UTC(2026, 11, 14, 12);
    assert.equal(due(undefined, now), true);
    assert.equal(due(now - CHECK_EVERY_MS + 60_000, now), false);
    assert.equal(due(now - CHECK_EVERY_MS, now), true);
    assert.equal(due(now + 3_600_000, now), true);
    assert.equal(due(now - 60_000, now, 60_000), true, 'a shorter wait, for an update left unfinished');
  });

  it('start in the background once a look is due, and never from an app Windows keeps apart, which leaves it due', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-check-'));
    try {
      const started: string[][] = [];
      const start = (...args: string[]): void => void started.push(args);
      const now = Date.now();
      const stamp = join(home, CHECKED);
      const look = (app: string | undefined, at = now) =>
        checkInBackground(home, 'win32', { app: () => app, start, now: at });
      assert.equal(look('Claude_x'), false);
      assert.equal(existsSync(stamp), false, 'the next look from a normal terminal, or the relay, is not put off');
      assert.deepEqual(started, []);
      assert.equal(look(undefined), true);
      assert.deepEqual(started, [[home, 'win32']]);
      assert.equal(look(undefined, now + 60_000), false, 'the relay and the command share one stamp');
      // the same once a stamp is old: an app kept apart leaves it as it was
      const old = new Date(now - CHECK_EVERY_MS - 60_000);
      utimesSync(stamp, old, old);
      assert.equal(look('Claude_x'), false);
      assert.equal(look(undefined), true);
      assert.equal(started.length, 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('take the highest release above their own that passes, and say why each higher one was left aside', () => {
    const tags = ['v0.3.9', 'v0.4.0', 'v0.4.2', 'v0.10.0', 'v0.5.0', 'v1.0.0-rc.1', 'x1.0.0', 'v0.4.1'];
    const problems: Record<string, string> = {
      'v0.10.0': 'it is not a signed tag',
      'v0.5.0': 'its commit is not on main',
    };
    const asked: string[] = [];
    const choice = chooseRelease(tags, '0.4.0', (tag) => {
      asked.push(tag);
      return problems[tag];
    });
    assert.equal(choice.tag, 'v0.4.2');
    assert.deepEqual(choice.skipped, [
      { tag: 'v0.10.0', why: 'it is not a signed tag' },
      { tag: 'v0.5.0', why: 'its commit is not on main' },
    ]);
    assert.deepEqual(asked, ['v0.10.0', 'v0.5.0', 'v0.4.2']);
  });

  it('never move to a release at or below their own, even a signed one', () => {
    assert.deepEqual(
      chooseRelease(['v0.3.9', 'v0.4.0'], '0.4.0', () => undefined),
      { skipped: [] },
    );
    assert.deepEqual(
      chooseRelease(['v0.5.0'], 'not a version', () => undefined),
      { skipped: [] },
    );
    assert.deepEqual(versionOf('v1.2.3'), [1, 2, 3]);
    assert.equal(versionOf('v1.2'), undefined);
  });

  it("put the installer's copy back on its own release only when changes in its tree are its one fault", () => {
    const halfMoved = { ...clean, dirty: true, ahead: false };
    const own = { installer: true, optedOut: false };
    assert.equal(mayReset(halfMoved, own), true);
    assert.equal(mayReset(halfMoved, { ...own, installer: false }), false, 'a folder the installer did not make');
    assert.equal(mayReset(halfMoved, { ...own, optedOut: true }), false);
    assert.equal(mayReset({ ...halfMoved, ahead: true }, own), false, 'commits of its own');
    assert.equal(mayReset({ ...clean, dirty: true }, own), false, 'commits of its own not known');
    assert.equal(mayReset({ ...halfMoved, branch: 'pepper-logo' }, own), false);
    assert.equal(mayReset({ ...halfMoved, origin: 'https://github.com/someone/tabrika.git' }, own), false);
    assert.equal(mayReset({ ...clean, ahead: false }, own), false, 'nothing to put back');
  });
});

describe('git for updates', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const USR_BIN = 'C:\\Program Files\\Git\\usr\\bin';
  const HOOKS = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\no-hooks';
  const answers =
    (sshVersion: string): ToolRun =>
    (file) =>
      file === GIT
        ? { status: 0, stdout: 'C:/Program Files/Git/mingw64/libexec/git-core\n', stderr: '' }
        : { status: 0, stdout: '', stderr: `${sshVersion}\r\n` };
  const files = new Set([GIT, `${USR_BIN}\\ssh-keygen.exe`, `${USR_BIN}\\false.exe`, `${USR_BIN}\\ssh.exe`]);
  const lookup = (path: string, sshVersion: string, more: Record<string, string> = {}) => ({
    path,
    node: NODE,
    hooks: HOOKS,
    env: { GIT_DIR: 'C:\\evil' },
    isFile: (file: string) => files.has(file) || file in more,
    read: (file: string) => more[file] ?? '',
    run: answers(sshVersion),
  });

  it("checks signatures on macOS with today's -c list, by git's name", () => {
    for (const platform of ['darwin', 'linux'] as const)
      assert.deepEqual(
        gitFor(platform, () => assert.fail('no Windows lookup off Windows')),
        {
          file: 'git',
          always: [],
          signing: [
            '-c',
            'gpg.ssh.program=/usr/bin/ssh-keygen',
            '-c',
            'gpg.program=/usr/bin/false',
            '-c',
            'gpg.openpgp.program=/usr/bin/false',
            '-c',
            'gpg.x509.program=/usr/bin/false',
          ],
          clone: [],
          scrub: false,
        },
      );
  });

  it("checks with Windows' own ssh-keygen when it is there and recent, with the very list the installer uses", () => {
    const own = 'C:\\Windows\\System32\\OpenSSH';
    const at = 'C:\\Program Files\\Git\\cmd';
    const old = 'OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2';
    const recent = 'OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2';
    for (const [windows, git, program] of [
      [recent, old, `${own}\\ssh-keygen.exe`],
      [old, recent, `${USR_BIN}\\ssh-keygen.exe`],
    ] as const) {
      const run: ToolRun = (file, ...rest) => answers(file.startsWith(own) ? windows : git)(file, ...rest);
      const isFile = (file: string) =>
        files.has(file) || file === `${own}\\ssh-keygen.exe` || file === `${own}\\ssh.exe`;
      const setup = windowsGitSetup({ ...lookup(at, git), run, isFile });
      assert.ok(typeof setup !== 'string', String(setup));
      assert.ok(setup.signing.includes(`gpg.ssh.program=${program}`), setup.signing.join(' '));
      for (const kind of ['gpg.program', 'gpg.openpgp.program', 'gpg.x509.program'])
        assert.ok(setup.signing.includes(`${kind}=${USR_BIN}\\false.exe`), kind);
      assert.deepEqual(setup, windowsGit({ git: GIT, hooks: HOOKS, env: {} }, run, isFile));
    }
  });

  it("finds git on Windows by an absolute PATH folder and checks with Git for Windows' own ssh-keygen (AT7)", () => {
    for (const version of ['OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2', 'OpenSSH_9.9p1, OpenSSL 3.2.3 3 Sep 2024']) {
      const setup = gitFor('win32', () => windowsGitSetup(lookup('.;bin;;C:\\Program Files\\Git\\cmd', version)));
      assert.ok(typeof setup !== 'string', String(setup));
      assert.equal(setup.file, GIT);
      assert.equal(setup.scrub, true);
      const list = [...setup.always, ...setup.signing];
      for (const option of [
        `gpg.ssh.program=${USR_BIN}\\ssh-keygen.exe`,
        `gpg.program=${USR_BIN}\\false.exe`,
        'core.autocrlf=false',
        'core.eol=lf',
        'core.fsmonitor=false',
        `core.hooksPath=${HOOKS}`,
      ])
        assert.ok(list.includes(option), option);
      assert.ok(
        list.every((option) => !option.includes('/usr/bin') && !option.includes('/dev/null')),
        list.join(' '),
      );
      // the very setup the installer checks its first copy with
      assert.deepEqual(
        setup,
        windowsGit({ git: GIT, hooks: HOOKS, env: {} }, answers(version), (file) => files.has(file)),
      );
    }
  });

  it('runs on Windows the git setup saved while it is still a file, and looks again when it is gone', () => {
    const saved = { git: GIT };
    const setup = windowsGitSetup({ ...lookup('', 'OpenSSH_9.9p1'), saved });
    assert.ok(typeof setup !== 'string' && setup.file === GIT, String(setup));
    const moved = { git: 'D:\\Old\\Git\\cmd\\git.exe' };
    assert.equal(
      windowsGitSetup({ ...lookup('', 'OpenSSH_9.9p1'), saved: moved }),
      'git is not installed (not found on PATH)',
    );
  });

  it('refuses on Windows an old ssh-keygen, a git that is a script, and a git found only in the current folder', () => {
    assert.equal(
      windowsGitSetup(lookup('C:\\Program Files\\Git\\cmd', 'OpenSSH_for_Windows_7.7p1, LibreSSL 2.6.5')),
      'ssh-keygen 7.7 is too old to check a signed release (8.2 or later): update Git for Windows from https://git-scm.com/download/win',
    );
    const script = lookup('C:\\npm', 'OpenSSH_9.9p1', {
      'C:\\npm\\git.cmd': '"%dp0%\\node_modules\\git\\bin\\git.js" %*',
      'C:\\npm\\node_modules\\git\\bin\\git.js': '',
    });
    assert.match(String(windowsGitSetup(script)), /git on PATH is a script/);
    assert.match(
      String(windowsGitSetup(lookup('.;bin;', 'OpenSSH_9.9p1', { 'git.exe': '', 'bin\\git.exe': '' }))),
      /^git /,
    );
    assert.equal(
      typeof windowsGitSetup(lookup('.;bin;', 'OpenSSH_9.9p1', { 'git.exe': '', 'bin\\git.exe': '' })),
      'string',
    );
  });
});

describe('signed release tags', () => {
  const saved = { ...process.env };
  let dir: string;
  let repo: string;
  let signers: string;
  const keyOf = (name: string) => join(dir, name);
  const ok = (result: { ok: boolean; out: string }) => assert.ok(result.ok, result.out);
  /** A commit on the current branch whose package.json declares `version`. */
  const release = (version: string) => {
    writeFileSync(join(repo, 'package.json'), `{\n  "name": "tabrika",\n  "version": "${version}"\n}\n`);
    ok(git(repo, 'add', 'package.json'));
    ok(git(repo, 'commit', '--quiet', '--allow-empty', '-m', `version ${version}`));
    return git(repo, 'rev-parse', 'HEAD').out;
  };
  const check = (tag: string, options: { above?: string } = {}) =>
    checkTag(repo, tag, signers, { main: 'main', ...options });

  before(() => {
    // the person's own git config (signing on every commit, another signer program) never reaches these repos
    Object.assign(process.env, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    });
    dir = mkdtempSync(join(tmpdir(), 'tabrika-release-test-'));
    for (const name of ['release', 'other'])
      assert.equal(spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', keyOf(name)]).status, 0);
    const [type, key] = readFileSync(`${keyOf('release')}.pub`, 'utf8').split(' ');
    signers = join(dir, 'release-signers.txt');
    writeFileSync(signers, `release@tabrika namespaces="git" ${type} ${key}\n`);
    repo = join(dir, 'repo');
    ok(git(dir, 'init', '--quiet', '--initial-branch=main', repo));
  });

  after(() => {
    process.env = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it("trusts a version's own tag on main, signed by a release key, and gives its commit", () => {
    const commit = release('1.0.0');
    ok(signTag(repo, 'v1.0.0', 'Tabrika 1.0.0', keyOf('release')));
    assert.deepEqual(check('v1.0.0'), { commit });
  });

  it('refuses a tag signed by another key, an unsigned tag and a plain one', () => {
    release('1.0.1');
    ok(signTag(repo, 'v1.0.1', 'signed by another key', keyOf('other')));
    assert.match(check('v1.0.1').problem ?? '', /not one of the release keys .*No principal/);
    ok(git(repo, 'tag', '--force', '-a', '-m', 'unsigned', 'v1.0.1'));
    assert.match(check('v1.0.1').problem ?? '', /not signed with an SSH key/);
    ok(git(repo, 'tag', '--force', 'v1.0.1'));
    assert.equal(check('v1.0.1').problem, 'it is not a signed tag');
    assert.equal(check('v9.9.9').problem, 'there is no such tag');
  });

  it('refuses a signed tag copied under a higher name, and one whose package.json declares another version', () => {
    const object = git(repo, 'rev-parse', 'refs/tags/v1.0.0').out;
    ok(git(repo, 'update-ref', 'refs/tags/v99.0.0', object));
    assert.equal(check('v99.0.0').problem, 'it is the tag v1.0.0 under another name');
    ok(signTag(repo, 'v1.2.0', 'Tabrika 1.2.0', keyOf('release')));
    assert.equal(check('v1.2.0').problem, 'its package.json declares 1.0.1');
  });

  it('refuses a tag with another kind of signature, even when the person trusts it', () => {
    // a tag carrying a PGP block, under a git config whose gpg program accepts anything
    const global = join(dir, 'gitconfig');
    writeFileSync(global, '[gpg]\n\tprogram = /usr/bin/true\n');
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      const head = git(repo, 'rev-parse', 'HEAD').out;
      const text = `object ${head}\ntype commit\ntag v1.0.1\ntagger Test <test@example.com> 1765800000 +0000\n\nTabrika\n-----BEGIN PGP SIGNATURE-----\n\nxx\n-----END PGP SIGNATURE-----\n`;
      const made = spawnSync('git', ['mktag'], { cwd: repo, input: text, encoding: 'utf8' });
      assert.equal(made.status, 0, made.stderr);
      ok(git(repo, 'update-ref', 'refs/tags/v1.0.1', made.stdout.trim()));
      assert.equal(check('v1.0.1').problem, 'it is not signed with an SSH key');
    } finally {
      process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    }
  });

  it('refuses a signed tag whose commit is not on main, or does not come after the one this copy runs', () => {
    ok(git(repo, 'switch', '--quiet', '-c', 'side'));
    release('1.1.0');
    ok(signTag(repo, 'v1.1.0', 'off main', keyOf('release')));
    ok(git(repo, 'switch', '--quiet', 'main'));
    assert.equal(check('v1.1.0').problem, 'its commit is not on main');
    const first = check('v1.0.0').commit ?? '';
    assert.equal(check('v1.0.0', { above: first }).problem, 'its commit does not come after the one this copy runs');
    const latest = release('1.3.0');
    ok(signTag(repo, 'v1.3.0', 'Tabrika 1.3.0', keyOf('release')));
    assert.deepEqual(check('v1.3.0', { above: first }), { commit: latest });
    assert.equal(check('v1.0.0', { above: latest }).problem, 'its commit does not come after the one this copy runs');
  });

  it('refuses every tag when this copy holds no release keys', () => {
    assert.match(checkTag(repo, 'v1.0.0', join(dir, 'missing.txt')).problem ?? '', /run `tabrika install` again/);
  });

  it('copies each release to the public repository as one fresh commit with its own signed tag', () => {
    const remote = join(dir, 'public.git');
    ok(git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', remote));
    const copy = (tag: string, keyFile = keyOf('release')) =>
      copyRelease(repo, tag, { remote, keyFile, signers, message: `Tabrika ${tag}\n\nWhat changed.` });
    const published = (version: string) => {
      release(version);
      ok(signTag(repo, `v${version}`, `Tabrika ${version}`, keyOf('release')));
      return copy(`v${version}`);
    };

    const first = published('3.0.0');
    assert.ok(first.ok && first.commit !== undefined, JSON.stringify(first));
    // the public history starts at the release: none of the private commits, their authors or messages
    assert.equal(git(remote, 'rev-list', '--count', 'main').out, '1');
    assert.equal(git(remote, 'rev-parse', 'main^{tree}').out, git(repo, 'rev-parse', 'v3.0.0^{tree}').out);
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'main').out, 'Tabrika v3.0.0');
    assert.deepEqual(checkTag(remote, 'v3.0.0', signers, { main: 'main' }), { commit: first.commit });

    const second = published('3.1.0');
    assert.ok(second.ok && second.commit !== undefined, JSON.stringify(second));
    assert.equal(git(remote, 'rev-parse', 'main^').out, first.commit);
    // an install of the first public release moves to the second
    assert.deepEqual(checkTag(remote, 'v3.1.0', signers, { main: 'main', above: first.commit }), {
      commit: second.commit,
    });
    assert.deepEqual(copy('v3.1.0'), { ok: true, already: true });

    // a release that would not pass an install's check is never pushed
    release('3.2.0');
    ok(signTag(repo, 'v3.2.0', 'Tabrika 3.2.0', keyOf('release')));
    const refused = copy('v3.2.0', keyOf('other'));
    assert.ok(!refused.ok && /would not pass an install's check/.test(refused.problem), JSON.stringify(refused));
    assert.equal(git(remote, 'rev-parse', 'main').out, second.commit);
    assert.equal(git(remote, 'tag', '--list', 'v3.2.0').out, '');
  });

  it('puts a tree left half moved back on its own signed release, and nothing else', () => {
    const head = git(repo, 'rev-parse', 'HEAD').out;
    assert.deepEqual(check('v3.2.0'), { commit: head });
    // a move another program held: one file changed, one the move added
    writeFileSync(join(repo, 'package.json'), '{ "half": "moved" }\n');
    writeFileSync(join(repo, 'added.ts'), 'export {};\n');
    assert.notEqual(git(repo, 'status', '--porcelain').out, '');
    assert.deepEqual(backToRelease(repo, signers, { main: 'main' }), { tag: 'v3.2.0' });
    assert.equal(git(repo, 'status', '--porcelain').out, '');
    assert.equal(git(repo, 'rev-parse', 'HEAD').out, head);
    assert.match(readFileSync(join(repo, 'package.json'), 'utf8'), /"version": "3\.2\.0"/);

    // a commit that is not a signed release is left as it is, changes and all
    release('3.3.0');
    writeFileSync(join(repo, 'mine.txt'), "a person's work\n");
    assert.match(
      backToRelease(repo, signers, { main: 'main' }).problem ?? '',
      /^its own commit is not a signed release \(v3\.3\.0: /,
    );
    assert.equal(readFileSync(join(repo, 'mine.txt'), 'utf8'), "a person's work\n");
    rmSync(join(repo, 'mine.txt'));
  });

  it('says why when the public repository cannot be read', () => {
    const copied = copyRelease(repo, 'v1.0.0', {
      remote: join(dir, 'no-such-repository.git'),
      keyFile: keyOf('release'),
      signers,
      message: 'Tabrika 1.0.0',
    });
    assert.ok(!copied.ok && /could not read/.test(copied.problem), JSON.stringify(copied));
  });
});
