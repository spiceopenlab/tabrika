import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { checkRelease, fetchRelease, installedAt, missingTools, type Run } from '../installer/src/release.ts';
import { git, signTag } from '../src/update/release.ts';
import {
  buildInstaller,
  compiled,
  onNpm,
  publishable,
  publishFolder,
  publishInstaller,
  type Runner,
} from '../src/version/npm.ts';
import { VERSION } from '../src/version/version.ts';

const ROOT = join(import.meta.dirname, '..');

describe('the npm installer', () => {
  it('names the Homebrew packages to install first, an agent-browser older than 0.45 included', () => {
    assert.deepEqual(missingTools({}), ['git', 'pnpm', 'agent-browser']);
    assert.deepEqual(missingTools({ git: 'git 2.50', pnpm: '10.1.0', agentBrowser: 'agent-browser 0.44.2' }), [
      'agent-browser',
    ]);
    assert.deepEqual(missingTools({ git: 'git 2.50', pnpm: '10.1.0', agentBrowser: 'agent-browser 0.45.0' }), []);
  });

  describe('checks the clone is a signed release before any of its code runs', () => {
    const saved = { ...process.env };
    let dir = '';
    let repo = '';
    let signers = '';
    const keyOf = (name: string) => join(dir, name);
    const ok = (result: { ok: boolean; out: string }) => assert.ok(result.ok, result.out);
    const commit = (version: string) => {
      writeFileSync(join(repo, 'package.json'), `{\n  "name": "tabrika",\n  "version": "${version}"\n}\n`);
      ok(git(repo, 'add', 'package.json'));
      ok(git(repo, 'commit', '--quiet', '--allow-empty', '-m', `version ${version}`));
    };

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
      dir = mkdtempSync(join(tmpdir(), 'tabrika-installer-test-'));
      for (const name of ['release', 'other'])
        assert.equal(
          spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', keyOf(name)]).status,
          0,
        );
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

    it('accepts the newest commit when it is a release signed by a carried key', () => {
      commit('1.0.0');
      ok(signTag(repo, 'v1.0.0', 'Tabrika 1.0.0', keyOf('release')));
      assert.deepEqual(checkRelease(repo, signers), { tag: 'v1.0.0' });
    });

    it('refuses a newest commit that is no release, one signed by another key, and a tag under another name', () => {
      commit('1.0.1');
      assert.equal(checkRelease(repo, signers).problem, 'its newest commit is not a release');
      ok(signTag(repo, 'v1.0.1', 'Tabrika 1.0.1', keyOf('other')));
      assert.equal(
        checkRelease(repo, signers).problem,
        "v1.0.1's signature is not one of the release keys this package carries",
      );
      ok(git(repo, 'tag', '--delete', 'v1.0.1'));
      commit('1.0.2');
      // a signed tag of this commit under a lower name, copied under the version's name
      ok(signTag(repo, 'v0.0.1', 'Tabrika 0.0.1', keyOf('release')));
      ok(git(repo, 'update-ref', 'refs/tags/v1.0.2', git(repo, 'rev-parse', 'refs/tags/v0.0.1').out));
      assert.equal(checkRelease(repo, signers).problem, 'v1.0.2 is the tag v0.0.1 under another name');
      ok(git(repo, 'tag', '--delete', 'v1.0.2', 'v0.0.1'));
      ok(signTag(repo, 'v1.0.3', 'Tabrika 1.0.3', keyOf('release')));
      assert.equal(checkRelease(repo, signers).problem, "v1.0.3's package.json declares 1.0.2");
    });

    it('refuses a signed release older than the installer itself', () => {
      commit('1.1.0');
      ok(signTag(repo, 'v1.1.0', 'Tabrika 1.1.0', keyOf('release')));
      assert.deepEqual(checkRelease(repo, signers, '1.1.0'), { tag: 'v1.1.0' });
      assert.equal(checkRelease(repo, signers, '1.2.0').problem, 'v1.1.0 is older than this installer, 1.2.0');
    });

    it('moves a checked release into place, and leaves nothing of one that fails the check', () => {
      const quiet: Run = (command, args, cwd) => spawnSync(command, args, { cwd, stdio: 'ignore' }).status === 0;
      const good = join(dir, 'good-app');
      assert.deepEqual(fetchRelease({ app: good, repository: repo, signers, min: '1.0.0' }, quiet), { tag: 'v1.1.0' });
      assert.equal(JSON.parse(readFileSync(join(good, 'package.json'), 'utf8')).version, '1.1.0');
      assert.ok(!existsSync(`${good}.partial`));
      commit('1.2.0'); // the newest commit, not a release
      const bad = join(dir, 'bad-app');
      assert.equal(
        fetchRelease({ app: bad, repository: repo, signers, min: '1.0.0' }, quiet).problem,
        'its newest commit is not a release',
      );
      assert.ok(!existsSync(bad) && !existsSync(`${bad}.partial`));
    });

    it('publishes only a clean tree whose HEAD is the signed tag of its version', () => {
      writeFileSync(join(repo, 'release-signers.txt'), readFileSync(signers, 'utf8'));
      ok(git(repo, 'add', 'release-signers.txt'));
      commit('1.3.0');
      assert.match(publishable(repo, '1.3.0') ?? '', /^v1\.3\.0: there is no such tag/);
      ok(signTag(repo, 'v1.3.0', 'Tabrika 1.3.0', keyOf('release')));
      assert.equal(publishable(repo, '1.3.0'), undefined);
      writeFileSync(join(repo, 'stray.txt'), 'x');
      assert.match(publishable(repo, '1.3.0') ?? '', /the tree has changes/);
      rmSync(join(repo, 'stray.txt'));
      commit('1.4.0');
      assert.match(publishable(repo, '1.3.0') ?? '', /HEAD is not v1\.3\.0/);
    });
  });

  it('builds a package folder: plain JavaScript that runs, the release keys and the licence', () => {
    const { dir, problem } = buildInstaller(ROOT, VERSION);
    assert.equal(problem, undefined);
    try {
      for (const file of [
        'dist/main.js',
        'dist/release.js',
        'package.json',
        'README.md',
        'LICENSE.md',
        'release-signers.txt',
      ])
        assert.ok(existsSync(join(dir ?? '', file)), file);
      assert.match(readFileSync(join(dir ?? '', 'dist/main.js'), 'utf8'), /from '\.\/release\.js'/);
      assert.equal(
        readFileSync(join(dir ?? '', 'release-signers.txt'), 'utf8'),
        readFileSync(join(ROOT, 'release-signers.txt'), 'utf8'),
      );
      const help = spawnSync(process.execPath, [join(dir ?? '', 'dist/main.js'), '--help'], {
        encoding: 'utf8',
        env: { ...process.env, TABRIKA_APP: join(dir ?? '', 'no-app-here') },
      });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /npx tabrika install chrome/);
    } finally {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
    assert.match(buildInstaller(ROOT, '9.9.9').problem ?? '', /declares .* not 9\.9\.9/);
  });

  it("builds with Node's own type stripping: the shebang kept, relative imports pointed at .js", () => {
    const js = compiled("#!/usr/bin/env node\nimport { a, type B } from './release.ts';\nconst n: number = a;\n");
    assert.match(js, /^#!\/usr\/bin\/env node\n/);
    assert.match(js, /from '\.\/release\.js';/);
    assert.doesNotMatch(js, /: number|type B/);
    assert.match(
      compiled('import "./side.ts";\nconst m = await import("./lazy.ts");\n'),
      /"\.\/side\.js";[\s\S]*"\.\/lazy\.js"/,
    );
    assert.throws(() => compiled("import { a } from '../src/x.ts';\n"), /cannot point at a \.js file/);
    assert.throws(() => compiled('import "../x.ts";\n'), /cannot point at a \.js file/);
  });

  it('refuses an installer package.json that would run code at publish or at npx', () => {
    const copy = mkdtempSync(join(tmpdir(), 'tabrika-installer-src-'));
    try {
      cpSync(join(ROOT, 'installer'), join(copy, 'installer'), {
        recursive: true,
        filter: (from) => !from.includes('dist'),
      });
      const manifest = JSON.parse(readFileSync(join(copy, 'installer/package.json'), 'utf8'));
      writeFileSync(join(copy, 'installer/package.json'), JSON.stringify({ ...manifest, scripts: { prepack: 'x' } }));
      assert.equal(
        buildInstaller(copy, VERSION).problem,
        'installer/package.json has scripts: the installer runs no package code',
      );
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it("publishes a built folder only when its version and its release keys are this tree's", () => {
    const into = mkdtempSync(join(tmpdir(), 'tabrika-installer-'));
    try {
      const noop: Runner = () => ({ status: 0, out: '' });
      assert.equal(buildInstaller(ROOT, VERSION, into).dir, into);
      assert.deepEqual(publishFolder(ROOT, into, VERSION, noop), { done: `tabrika@${VERSION} published` });
      assert.equal(publishFolder(ROOT, into, '9.9.9', noop).problem, `the package folder is ${VERSION}, not 9.9.9`);
      writeFileSync(join(into, 'release-signers.txt'), 'someone@else namespaces="git" ssh-ed25519 AAAA\n');
      assert.equal(
        publishFolder(ROOT, into, VERSION, noop).problem,
        "the package folder's release-signers.txt is not this tree's",
      );
      assert.match(publishFolder(ROOT, join(into, 'nothing'), VERSION, noop).problem ?? '', /is not a package folder/);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  it('finds the Tabrika the tabrika command runs, and nothing else', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-home-'));
    try {
      assert.equal(installedAt(home), undefined);
      const app = join(home, 'code/tabrika');
      mkdirSync(join(app, 'src/cli'), { recursive: true });
      writeFileSync(join(app, 'src/cli/main.ts'), '');
      mkdirSync(join(home, '.local/bin'), { recursive: true });
      symlinkSync(join(app, 'src/cli/main.ts'), join(home, '.local/bin/tabrika'));
      assert.equal(installedAt(home), realpathSync(app));
      rmSync(join(home, '.local/bin/tabrika'));
      writeFileSync(join(home, 'other.js'), '');
      symlinkSync(join(home, 'other.js'), join(home, '.local/bin/tabrika'));
      assert.equal(installedAt(home), undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('reads what npm has, and tells a missing package from an npm that does not answer', () => {
    const answer =
      (status: number, out: string): Runner =>
      () => ({ status, out });
    assert.equal(onNpm(ROOT, '1.0.0', answer(0, '["0.9.0","1.0.0"]')), 'there');
    assert.equal(onNpm(ROOT, '1.0.0', answer(0, '"0.9.0"')), 'older');
    assert.equal(onNpm(ROOT, '1.0.0', answer(1, 'npm error code E404\nnpm error 404 Not Found')), 'absent');
    assert.equal(onNpm(ROOT, '1.0.0', answer(1, 'npm error code ETIMEDOUT')), 'unknown');
  });

  it('publishes with public access, its prompts shown when a person publishes, and removes the package folder', () => {
    const ran: { line: string; shown: boolean }[] = [];
    let folder = '';
    const fake: Runner = (command, args, _cwd, shown = false) => {
      if (args[0] === 'publish') folder = args[1] ?? '';
      ran.push({
        line: [command, ...args.map((arg) => (arg.includes('tabrika-installer-') ? '<dir>' : arg))].join(' '),
        shown,
      });
      return { status: 0, out: '' };
    };
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('tabrika-installer-')).length;
    assert.deepEqual(publishInstaller(ROOT, VERSION, fake, true), { done: `tabrika@${VERSION} published` });
    assert.deepEqual(ran.at(-1), { line: 'npm publish <dir> --access public --ignore-scripts', shown: true });
    assert.ok(folder !== '' && !existsSync(folder), 'the package folder is removed');
    assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith('tabrika-installer-')).length, before);
  });
});
