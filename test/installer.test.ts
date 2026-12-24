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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  BROWSER_MIN,
  type BrowserLook,
  browserProblem,
  browserVersion,
  INSTALLABLE,
  installArgs,
  installUsage,
  macApp,
} from '../installer/src/browsers.ts';
import {
  commandLine,
  elevationProblem,
  forTerminal,
  npxLine,
  type PlaceFiles,
  portProblem,
  portTaken,
  powershellQuoted,
  privateApp,
  privateAppText,
  privateCopyOf,
  RELAY_PORT,
  shellQuoted,
  stopText,
} from '../installer/src/checks.ts';
import {
  checkRelease,
  fetchFailure,
  fetchRelease,
  type Git,
  installedAt,
  MAC_GIT,
  packagesWhole,
  type Run,
  systemProblem,
} from '../installer/src/release.ts';
import {
  findTool,
  gitEnv,
  INSTALLED_BY,
  installedOnWindows,
  makeHooksFolder,
  markInstall,
  moveHeld,
  pathFolders,
  sshTooOld,
  type ToolRun,
  usrBinOf,
  windowsGit,
  windowsHome,
  windowsOptions,
} from '../installer/src/windows.ts';
import { DEFAULT_PORT } from '../src/relay/config.ts';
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

    it('refuses a tag changed after a release key signed it', () => {
      commit('1.0.9');
      ok(signTag(repo, 'v1.0.9', 'Tabrika 1.0.9', keyOf('release')));
      assert.deepEqual(checkRelease(repo, signers), { tag: 'v1.0.9' });
      const signed = git(repo, 'cat-file', 'tag', 'v1.0.9').out;
      const changed = signed.replace('\n\nTabrika 1.0.9\n', '\n\nTabrika 1.0.9, and more\n');
      assert.notEqual(changed, signed);
      const text = join(dir, 'changed-tag');
      writeFileSync(text, `${changed}\n`);
      const made = git(repo, 'hash-object', '-t', 'tag', '-w', '--no-filters', text);
      ok(made);
      ok(git(repo, 'update-ref', 'refs/tags/v1.0.9', made.out));
      assert.equal(
        checkRelease(repo, signers).problem,
        "v1.0.9's signature is not one of the release keys this package carries",
      );
    });

    it('refuses a signed release older than the installer itself', () => {
      commit('1.1.0');
      ok(signTag(repo, 'v1.1.0', 'Tabrika 1.1.0', keyOf('release')));
      assert.deepEqual(checkRelease(repo, signers, '1.1.0'), { tag: 'v1.1.0' });
      assert.equal(checkRelease(repo, signers, '1.2.0').problem, 'v1.1.0 is older than this installer, 1.2.0');
    });

    it('lets no signature pass when the program that checks it, or refuses it, is not there or does not start', () => {
      // the person's own git config names a gpg that finds every signature good
      const yes = join(dir, 'yes');
      const good = '[GNUPG:] NEWSIG\\n[GNUPG:] GOODSIG 0123456789ABCDEF Anyone\\n[GNUPG:] TRUST_ULTIMATE 0 pgp\\n';
      writeFileSync(yes, `#!/bin/sh\ncat > /dev/null\nprintf '${good}'\n`, { mode: 0o755 });
      const config = join(dir, 'yes-config');
      writeFileSync(config, `[gpg]\n\tprogram = ${yes}\n[gpg "x509"]\n\tprogram = ${yes}\n`);
      const head = git(repo, 'rev-parse', 'HEAD').out;
      const tagged = (kind: string): string => {
        const text = `object ${head}\ntype commit\ntag v9.0.0\ntagger Test <test@example.com> 1765800000 +0000\n\nTabrika\n-----BEGIN ${kind}-----\n\nxx\n-----END ${kind}-----\n`;
        const made = spawnSync('git', ['mktag'], { cwd: repo, input: text, encoding: 'utf8' });
        assert.equal(made.status, 0, made.stderr);
        return made.stdout.trim();
      };
      // Windows' list with this computer's paths: <tools>/false.exe says no to every other kind of signature
      const usrBin = join(dir, 'usr-bin');
      mkdirSync(usrBin);
      const never = join(usrBin, 'false.exe');
      const list = (sshKeygen: string): string[] =>
        windowsOptions(usrBin, join(dir, 'hooks'), sshKeygen).signing.map((option) => option.replaceAll('\\', '/'));
      const passes = (object: string, options: string[]): boolean => git(repo, ...options, 'verify-tag', object).ok;
      const kinds = [tagged('PGP SIGNATURE'), tagged('SIGNED MESSAGE')];
      process.env.GIT_CONFIG_GLOBAL = config;
      try {
        for (const object of kinds) assert.ok(passes(object, []), "the person's own gpg passes it");
        for (const [state, mode] of [
          ['not there', undefined],
          ['refused by the system', 0o644],
          ['there, saying no', 0o755],
        ] as const) {
          rmSync(never, { force: true });
          if (mode !== undefined) writeFileSync(never, '#!/bin/sh\nexit 1\n', { mode });
          for (const object of kinds) assert.ok(!passes(object, list('/usr/bin/ssh-keygen')), state);
        }
        // the same for the ssh-keygen of a tag a release key did sign
        const tools = (sshKeygen: string): Git => ({ ...MAC_GIT, signing: list(sshKeygen) });
        assert.deepEqual(checkRelease(repo, signers, '0.0.0', tools('/usr/bin/ssh-keygen')), { tag: 'v1.1.0' });
        const refused = join(usrBin, 'ssh-keygen.exe');
        const unsigned = "v1.1.0's signature is not one of the release keys this package carries";
        assert.equal(checkRelease(repo, signers, '0.0.0', tools(refused)).problem, unsigned, 'not there');
        writeFileSync(refused, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
        assert.equal(checkRelease(repo, signers, '0.0.0', tools(refused)).problem, unsigned, 'refused by the system');
      } finally {
        process.env.GIT_CONFIG_GLOBAL = '/dev/null';
      }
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

    it('clones on Windows with a private hooks folder, never /dev/null, and its line ends kept in the copy', () => {
      commit('1.5.0');
      ok(signTag(repo, 'v1.5.0', 'Tabrika 1.5.0', keyOf('release')));
      const hooks = join(dir, 'no-hooks');
      assert.equal(makeHooksFolder(hooks), undefined);
      // Windows' options with this computer's paths: the real git and ssh-keygen run them
      const tools: Git = { ...MAC_GIT, ...windowsOptions('/usr/bin', hooks), signing: MAC_GIT.signing };
      const ran: string[][] = [];
      const quiet: Run = (command, args, cwd) => {
        ran.push([command, ...args]);
        return spawnSync(command, args, { cwd, stdio: 'ignore' }).status === 0;
      };
      let held = 0;
      const busy = (from: string, to: string) => {
        held += 1;
        if (held < 3) throw Object.assign(new Error('held'), { code: 'EBUSY' });
        renameSync(from, to);
      };
      const app = join(dir, 'windows-app');
      const move = (from: string, to: string) => moveHeld(from, to, { rename: busy, sleep: () => undefined });
      assert.deepEqual(fetchRelease({ app, repository: repo, signers, min: '1.0.0', git: tools, move }, quiet), {
        tag: 'v1.5.0',
      });
      assert.equal(held, 3, 'the move is tried again while a file is held');
      assert.ok(ran.flat().every((arg) => !arg.includes('/dev/null')));
      assert.equal(git(app, 'config', 'core.hooksPath').out, hooks);
      assert.equal(git(app, 'config', 'core.autocrlf').out, 'false');
      assert.equal(git(app, 'config', 'core.eol').out, 'lf');
      assert.equal(git(app, 'config', 'core.fsmonitor').out, 'false');
      assert.equal(git(app, 'config', 'transfer.fsckObjects').out, 'true');
      markInstall(app);
      assert.ok(existsSync(join(app, '.git', INSTALLED_BY)));
      assert.equal(git(app, 'status', '--porcelain').out, '', 'the mark is no change of the tree');

      const stuck = join(dir, 'stuck-app');
      const never = (from: string, to: string) =>
        moveHeld(from, to, {
          rename: () => {
            throw Object.assign(new Error('held'), { code: 'EPERM' });
          },
          sleep: () => undefined,
          tries: 3,
        });
      assert.match(
        JSON.stringify(
          fetchRelease({ app: stuck, repository: repo, signers, min: '1.0.0', git: tools, move: never }, quiet),
        ),
        /"failed":"place","problem":"another program held one of its files .*\(EPERM\)"/,
      );
      assert.ok(!existsSync(stuck) && !existsSync(`${stuck}.partial`));
    });

    it('tells a download that failed from a copy that is not signed, and says for each what to do', () => {
      commit('1.6.0'); // and no tag of it
      const quiet: Run = (command, args, cwd) => spawnSync(command, args, { cwd, stdio: 'ignore' }).status === 0;
      const again = 'npx --yes tabrika@1.0.0 install chrome';
      const app = join(dir, 'failed-app');
      const from = (repository: string) => {
        const { failed, problem = '' } = fetchRelease({ app, repository, signers, min: '1.0.0' }, quiet);
        assert.ok(!existsSync(app) && !existsSync(`${app}.partial`), 'nothing of it stays');
        return { failed, text: fetchFailure({ failed, problem }, app, again) };
      };
      const offline = from(join(dir, 'no-such-repo'));
      assert.equal(offline.failed, 'download');
      assert.match(offline.text, /Could not download Tabrika from GitHub: check your connection, then run this again/);
      assert.match(offline.text, /Nothing was installed/);
      assert.doesNotMatch(offline.text, /signed/);
      const unsigned = from(repo);
      assert.equal(unsigned.failed, 'signature');
      assert.match(unsigned.text, /not a signed release .*: nothing of it ran, and it is removed/);
      assert.match(fetchFailure({ failed: 'place', problem: 'held' }, app, again), /could not put Tabrika in .*held/);
      for (const { text } of [offline, unsigned]) assert.ok(text.includes(`\n  ${again}`), 'the line to paste');
    });
  });

  it('builds a package folder: plain JavaScript that runs, the release keys and the licence', () => {
    const { dir, problem } = buildInstaller(ROOT, VERSION);
    assert.equal(problem, undefined);
    try {
      for (const file of [
        'dist/main.js',
        'dist/release.js',
        'dist/usage.js',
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
      // the guide pins the package's own version, so an agent installs what it read about (never @latest)
      const { version } = JSON.parse(readFileSync(join(dir ?? '', 'package.json'), 'utf8')) as { version: string };
      assert.ok(help.stdout.includes(`npx --yes tabrika@${version} install chrome`), help.stdout);
      assert.doesNotMatch(help.stdout, /tabrika@latest/);
    } finally {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
    assert.match(buildInstaller(ROOT, '9.9.9').problem ?? '', /declares .* not 9\.9\.9/);
  });

  it('says what install and guide take when asked for help, and looks at, makes and runs nothing', () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-installer-help-')));
    try {
      // a home of its own, and Node lets it start no program and write nowhere else: an install that ran would stop here
      const asked = (...args: string[]) => {
        const home = mkdtempSync(join(top, 'home-'));
        const ran = spawnSync(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--permission',
            '--allow-fs-read=*',
            `--allow-fs-write=${home}`,
            join(ROOT, 'installer/src/main.ts'),
            ...args,
          ],
          {
            encoding: 'utf8',
            env: { HOME: home, TABRIKA_APP: join(home, 'app'), TABRIKA_PORT: '9', PATH: join(top, 'nothing') },
            timeout: 20_000,
          },
        );
        assert.deepEqual(readdirSync(home), [], args.join(' '));
        return ran;
      };
      const usages = {
        install: /^usage: tabrika install \[chrome\|brave\|edge\] \[--profile <folder>\]\n/,
        guide: /^usage: tabrika guide\n/,
      };
      for (const [command, usage] of Object.entries(usages)) {
        const said = asked(command, '--help');
        assert.deepEqual([said.status, said.stderr], [0, ''], command);
        assert.match(said.stdout, usage);
        for (const same of [
          [command, '-h'],
          [command, 'brave', '--profile', 'Profile 1', '--help'],
          ['help', command],
        ])
          assert.equal(asked(...same).stdout, said.stdout, same.join(' '));
      }
      // help alone stays the install guide, on a computer with no Tabrika
      for (const alone of ['--help', '-h', 'help']) {
        const guide = asked(alone);
        assert.equal(guide.status, 0, `${alone}: ${guide.stderr}`);
        assert.match(guide.stdout, /To install it \(an AI agent does steps/);
      }
      // the skill is Tabrika's own, not this package's: said as what is missing, with the line that says how to install
      const skill = asked('--skill');
      assert.deepEqual([skill.status, skill.stdout], [3, '']);
      assert.match(skill.stderr, /^tabrika: the skill comes with an installed Tabrika/);
      assert.ok(skill.stderr.trimEnd().endsWith(`npx --yes tabrika@${VERSION} guide`), skill.stderr);
      // after `--` it is no question: an install then says what stops it here, before any change
      assert.notEqual(asked('install', '--', '--help').status, 0);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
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
      // its own pnpm, at the version this repository uses, and nothing else
      cpSync(join(ROOT, 'package.json'), join(copy, 'package.json'));
      for (const dependencies of [
        { ...manifest.dependencies, other: '1.0.0' },
        { pnpm: '^10.0.0' },
        { pnpm: 'latest' },
        {},
        undefined,
      ]) {
        writeFileSync(join(copy, 'installer/package.json'), JSON.stringify({ ...manifest, dependencies }));
        assert.match(
          buildInstaller(copy, VERSION).problem ?? '',
          /^installer\/package\.json must depend on \{"pnpm":"\d+\.\d+\.\d+"\} alone: /,
          JSON.stringify(dependencies),
        );
      }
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

describe('the npm installer on Windows', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const USR_BIN = 'C:\\Program Files\\Git\\usr\\bin';
  const HOOKS = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika\\no-hooks';
  /** A PC's files, by their Windows paths. */
  const pc = (files: Record<string, string>) => ({
    isFile: (path: string) => path in files,
    read: (path: string) => {
      const text = files[path];
      if (text === undefined) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      return text;
    },
  });
  /** git and ssh as Git for Windows answers, with what each was run with. */
  const answers = (sshVersion: string, execPath = 'C:/Program Files/Git/mingw64/libexec/git-core\n') => {
    const ran: { line: string[]; env: NodeJS.ProcessEnv }[] = [];
    const run: ToolRun = (file, args, env) => {
      ran.push({ line: [file, ...args], env });
      return file === GIT
        ? { status: 0, stdout: execPath, stderr: '' }
        : { status: 0, stdout: '', stderr: `${sshVersion}\r\n` };
    };
    return { ran, run };
  };
  const gitForWindows = (path: string) => path.startsWith(`${USR_BIN}\\`);

  it('runs on macOS and on Windows 10 1809 or later, and stops with one line anywhere else', () => {
    assert.equal(systemProblem('darwin', '25.0.0'), undefined);
    assert.equal(systemProblem('win32', '10.0.26100'), undefined);
    assert.equal(systemProblem('win32', '10.0.17763'), undefined);
    assert.equal(`tabrika: ${systemProblem('linux', '6.8.0')}`, 'tabrika: Tabrika runs on macOS and Windows');
    assert.equal(systemProblem('win32', '10.0.17134'), 'Tabrika needs Windows 10 version 1809 or later');
    assert.equal(systemProblem('win32', '6.3.9600'), 'Tabrika needs Windows 10 version 1809 or later');
  });

  it('keeps its folders in %LOCALAPPDATA%\\Tabrika, out of the roaming profile', () => {
    assert.equal(
      windowsHome({ LOCALAPPDATA: 'C:\\Users\\Gabriel Klein\\AppData\\Local' }, 'C:\\Users\\Gabriel Klein'),
      'C:\\Users\\Gabriel Klein\\AppData\\Local\\Tabrika',
    );
    assert.equal(windowsHome({}, 'C:\\Users\\gabri'), 'C:\\Users\\gabri\\AppData\\Local\\Tabrika');
    assert.equal(
      windowsHome({ LOCALAPPDATA: 'AppData' }, 'C:\\Users\\gabri'),
      'C:\\Users\\gabri\\AppData\\Local\\Tabrika',
    );
  });

  it('finds each tool by an absolute path: an .exe as it is, a .cmd by what it runs, never a .bat', () => {
    const files = pc({
      [GIT]: '',
      'C:\\npm\\agent-browser.cmd': '@echo off\r\n"%~dp0\\node_modules\\agent-browser\\bin\\agent-browser.exe" %*\r\n',
      'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe': '',
      // npm's own form, install scripts blocked: the Node beside it is named first, the tool's script after
      'C:\\npm2\\agent-browser.cmd':
        '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\agent-browser\\bin\\agent-browser.js" %*\r\n',
      'C:\\npm2\\node_modules\\agent-browser\\bin\\agent-browser.js': '',
      'C:\\tools\\bin\\pnpm.cmd':
        '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\pnpm\\bin\\pnpm.cjs" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\pnpm\\bin\\pnpm.cjs" %*\r\n)\r\n',
      'C:\\tools\\pnpm\\bin\\pnpm.cjs': '',
      'C:\\tools\\x.bat': '',
      'C:\\gone\\pnpm.cmd': '"%~dp0\\node_modules\\pnpm\\bin\\pnpm.cjs" %*',
    });
    const find = (name: string, path: string) => findTool(name, { path, node: NODE, ...files });
    assert.deepEqual(find('git', 'C:\\Program Files\\Git\\cmd'), { file: GIT, prefix: [] });
    assert.deepEqual(find('agent-browser', 'C:\\npm'), {
      file: 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.exe',
      prefix: [],
    });
    assert.deepEqual(find('agent-browser', 'C:\\npm2'), {
      file: NODE,
      prefix: ['C:\\npm2\\node_modules\\agent-browser\\bin\\agent-browser.js'],
    });
    assert.deepEqual(find('pnpm', 'C:\\tools\\bin'), { file: NODE, prefix: ['C:\\tools\\pnpm\\bin\\pnpm.cjs'] });
    assert.equal(`tabrika: ${find('x', 'C:\\tools')}`, 'tabrika: x is a batch file, which Tabrika does not run');
    assert.match(String(find('pnpm', 'C:\\gone')), /pnpm\.cmd runs no program Tabrika can find/);
    assert.equal(find('git', 'C:\\nowhere'), undefined);
  });

  it("searches only absolute PATH folders, never the current folder, a relative one or a project's node_modules\\.bin", () => {
    assert.deepEqual(
      pathFolders('.;bin;;"C:\\Program Files\\Git\\cmd";C:\\work\\repo\\node_modules\\.bin;\\\\server\\share;C:/npm'),
      ['C:\\Program Files\\Git\\cmd', 'C:\\npm'],
    );
    const everywhere = { isFile: () => true, read: () => '' };
    assert.equal(
      findTool('git', { path: '.;bin;;C:\\work\\repo\\node_modules\\.bin', node: NODE, ...everywhere }),
      undefined,
    );
  });

  it('finds ssh-keygen and false.exe in <Git>\\usr\\bin from git --exec-path, never beside git.exe', () => {
    assert.equal(usrBinOf('C:/Program Files/Git/mingw64/libexec/git-core\n'), USR_BIN);
    // newer Git for Windows releases, as on GitHub's Windows runner
    assert.equal(usrBinOf('C:/Program Files/Git/ucrt64/libexec/git-core\n'), USR_BIN);
    assert.equal(
      usrBinOf('C:\\Users\\gabri\\scoop\\apps\\git\\current\\clangarm64\\libexec\\git-core\\'),
      'C:\\Users\\gabri\\scoop\\apps\\git\\current\\usr\\bin',
    );
    // at a drive's root, usr\bin is the very folder any user may create
    assert.equal(usrBinOf('C:\\mingw64\\libexec\\git-core'), undefined);
    assert.equal(usrBinOf('/usr/libexec/git-core'), undefined);
    assert.equal(usrBinOf('C:\\Program Files\\Git\\cmd'), undefined);
  });

  it("reads ssh-keygen's OpenSSH version: 8.2 or later, else one line with the numbers it read", () => {
    assert.equal(sshTooOld('OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2'), undefined);
    assert.equal(sshTooOld('OpenSSH_9.9p1, OpenSSL 3.2.3 3 Sep 2024'), undefined);
    assert.equal(sshTooOld('OpenSSH_8.2p1 Ubuntu-4ubuntu0.13, OpenSSL 1.1.1f  31 Mar 2020'), undefined);
    assert.equal(
      `tabrika: ${sshTooOld('OpenSSH_for_Windows_7.7p1, LibreSSL 2.6.5')}`,
      'tabrika: ssh-keygen 7.7 is too old to check a signed release (8.2 or later)',
    );
    assert.equal(sshTooOld('OpenSSH_8.1p1'), 'ssh-keygen 8.1 is too old to check a signed release (8.2 or later)');
    assert.match(sshTooOld('') ?? '', /did not say its version/);
  });

  it("checks a release with Git for Windows' own ssh-keygen and false.exe, its line ends and private hooks (AT7)", () => {
    for (const version of ['OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2', 'OpenSSH_9.9p1, OpenSSL 3.2.3 3 Sep 2024']) {
      const { ran, run } = answers(version);
      const setup = windowsGit(
        { git: GIT, hooks: HOOKS, env: { PATH: 'C:\\x', GIT_DIR: 'C:\\evil', GIT_EXEC_PATH: 'C:\\evil' } },
        run,
        gitForWindows,
      );
      assert.ok(typeof setup !== 'string', String(setup));
      assert.equal(setup.file, GIT);
      assert.equal(setup.scrub, true);
      assert.deepEqual(setup.always, [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.eol=lf',
        '-c',
        'core.fsmonitor=false',
        '-c',
        `core.hooksPath=${HOOKS}`,
      ]);
      assert.deepEqual(setup.signing, [
        '-c',
        `gpg.ssh.program=${USR_BIN}\\ssh-keygen.exe`,
        '-c',
        `gpg.program=${USR_BIN}\\false.exe`,
        '-c',
        `gpg.openpgp.program=${USR_BIN}\\false.exe`,
        '-c',
        `gpg.x509.program=${USR_BIN}\\false.exe`,
      ]);
      assert.deepEqual(setup.clone, setup.always);
      const list = [...setup.always, ...setup.signing, ...setup.clone];
      assert.ok(
        list.every((option) => !option.includes('/usr/bin') && !option.includes('/dev/null')),
        list.join(' '),
      );
      // git's own folder found from git, ssh's version from beside ssh-keygen, both with git's variables cleaned
      assert.deepEqual(
        ran.map(({ line }) => line),
        [
          [GIT, '--exec-path'],
          [`${USR_BIN}\\ssh.exe`, '-V'],
        ],
      );
      for (const { env } of ran) assert.deepEqual(env, { PATH: 'C:\\x', GIT_NO_REPLACE_OBJECTS: '1' });
    }
  });

  describe("with Windows' own ssh-keygen, which Microsoft signs", () => {
    const OPENSSH = 'C:\\Windows\\System32\\OpenSSH';
    /** git and each ssh.exe as they answer: Git for Windows' own is one Smart App Control does not start. */
    const pcWith = (windowsSsh: string, gitSsh: string | null = null) => {
      const ran: string[] = [];
      const run: ToolRun = (file, args) => {
        ran.push([file, ...args].join(' '));
        if (file === GIT) return { status: 0, stdout: 'C:/Program Files/Git/mingw64/libexec/git-core\n', stderr: '' };
        const said = file.startsWith(USR_BIN) ? gitSsh : windowsSsh;
        return said === null
          ? { status: null, stdout: '', stderr: '' }
          : { status: 0, stdout: '', stderr: `${said}\r\n` };
      };
      return { ran, run };
    };
    const every = (path: string) => gitForWindows(path) || path.startsWith(`${OPENSSH}\\`);
    const signer = (setup: Git | string): string | undefined =>
      typeof setup === 'string' ? undefined : setup.signing.find((option) => option.startsWith('gpg.ssh.program='));

    it("checks a release with it when it is 8.2 or later, and starts nothing of Git for Windows' own tools", () => {
      for (const version of [
        'OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2',
        'OpenSSH_for_Windows_8.6p1, LibreSSL 3.4.3',
      ]) {
        const { ran, run } = pcWith(version);
        const setup = windowsGit({ git: GIT, hooks: HOOKS, env: { SystemRoot: 'C:\\Windows' } }, run, every);
        assert.ok(typeof setup !== 'string', String(setup));
        assert.deepEqual(setup.signing, [
          '-c',
          `gpg.ssh.program=${OPENSSH}\\ssh-keygen.exe`,
          '-c',
          `gpg.program=${USR_BIN}\\false.exe`,
          '-c',
          `gpg.openpgp.program=${USR_BIN}\\false.exe`,
          '-c',
          `gpg.x509.program=${USR_BIN}\\false.exe`,
        ]);
        assert.deepEqual(ran, [`${GIT} --exec-path`, `${OPENSSH}\\ssh.exe -V`]);
      }
    });

    it("falls back to Git for Windows' own when Windows has none, or one before 8.2", () => {
      const git = 'OpenSSH_9.9p1, OpenSSL 3.2.3 3 Sep 2024';
      const old = pcWith('OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2', git);
      const gits = `gpg.ssh.program=${USR_BIN}\\ssh-keygen.exe`;
      assert.equal(signer(windowsGit({ git: GIT, hooks: HOOKS, env: {} }, old.run, every)), gits);
      const none = pcWith('', git);
      assert.equal(signer(windowsGit({ git: GIT, hooks: HOOKS, env: {} }, none.run, gitForWindows)), gits);
      // an ssh-keygen with no ssh.exe beside it cannot say its version, and is not used
      const alone = (path: string) => gitForWindows(path) || path === `${OPENSSH}\\ssh-keygen.exe`;
      assert.equal(signer(windowsGit({ git: GIT, hooks: HOOKS, env: {} }, none.run, alone)), gits);
    });

    it("names it from %SystemRoot% only when that is a drive's own Windows folder", () => {
      const { run } = pcWith('OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2');
      const from = (SystemRoot: string) =>
        signer(windowsGit({ git: GIT, hooks: HOOKS, env: { SystemRoot } }, run, () => true));
      assert.equal(from('D:\\Windows'), 'gpg.ssh.program=D:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe');
      for (const elsewhere of ['C:\\Users\\me\\evil', '\\\\server\\Windows', 'Windows', ''])
        assert.equal(from(elsewhere), `gpg.ssh.program=${OPENSSH}\\ssh-keygen.exe`, elsewhere);
    });

    it("says which Windows has, none or an old one, when Git for Windows' own does not start", () => {
      const from = (windowsSsh: string, isFile: (path: string) => boolean) =>
        String(windowsGit({ git: GIT, hooks: HOOKS, env: {} }, pcWith(windowsSsh).run, isFile));
      const none = from('', gitForWindows);
      assert.match(none, /ssh-keygen, which would check a signed release, does not start on this PC\./);
      assert.match(none, /Windows has none of its own: add "OpenSSH Client" in Windows' Settings, Optional features$/);
      const old = from('OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2', every);
      assert.match(old, /Windows' own ssh-keygen 8\.1 is too old .*: install Windows' updates, in Settings$/);
      assert.doesNotMatch(old, /none of its own|OpenSSH Client/);
      for (const line of [none, old]) assert.doesNotMatch(line, /turn|unblock|administrator/i);
    });
  });

  it('stops on Windows when ssh-keygen is too old, missing, or git is not Git for Windows', () => {
    const old = windowsGit(
      { git: GIT, hooks: HOOKS, env: {} },
      answers('OpenSSH_for_Windows_7.7p1').run,
      gitForWindows,
    );
    assert.equal(
      `tabrika: ${old}`,
      'tabrika: ssh-keygen 7.7 is too old to check a signed release (8.2 or later): update Git for Windows from https://git-scm.com/download/win',
    );
    assert.match(
      String(windowsGit({ git: GIT, hooks: HOOKS, env: {} }, answers('OpenSSH_9.9p1').run, () => false)),
      /no ssh-keygen\.exe in C:\\Program Files\\Git\\usr\\bin/,
    );
    assert.match(
      String(
        windowsGit(
          { git: GIT, hooks: HOOKS, env: {} },
          answers('OpenSSH_9.9p1', '/usr/libexec/git-core').run,
          gitForWindows,
        ),
      ),
      /is not Git for Windows/,
    );
  });

  it("keeps the Mac's git exactly as it was", () => {
    assert.deepEqual(MAC_GIT, {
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
      clone: ['-c', 'core.hooksPath=/dev/null'],
      scrub: false,
    });
  });

  it('drops every git variable but who commits, so none points git at another config, store, tree or ssh', () => {
    assert.deepEqual(
      gitEnv({
        Path: 'C:\\Windows',
        GIT_DIR: 'C:\\x',
        GIT_WORK_TREE: 'C:\\x',
        GIT_OBJECT_DIRECTORY: 'C:\\x',
        GIT_ALTERNATE_OBJECT_DIRECTORIES: 'C:\\x',
        GIT_CONFIG_GLOBAL: 'C:\\x',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'gpg.ssh.program',
        GIT_CONFIG_VALUE_0: 'C:\\x',
        GIT_EXEC_PATH: 'C:\\x',
        git_ssh_command: 'C:\\x',
        GIT_SSH: 'C:\\x',
        GIT_NO_REPLACE_OBJECTS: '0',
        GIT_AUTHOR_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      }),
      {
        Path: 'C:\\Windows',
        GIT_AUTHOR_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
    );
  });

  it('makes an empty hooks folder, and refuses one that holds anything', () => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-hooks-'));
    try {
      const hooks = join(home, 'no-hooks');
      assert.equal(makeHooksFolder(hooks), undefined);
      assert.equal(makeHooksFolder(hooks), undefined);
      writeFileSync(join(hooks, 'post-checkout'), '');
      assert.match(makeHooksFolder(hooks) ?? '', /must be empty, and holds post-checkout/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('tries a held move again, then says so; any other error is thrown', () => {
    let tries = 0;
    const sleeps: number[] = [];
    const flaky = () => {
      tries += 1;
      if (tries < 3) throw Object.assign(new Error('held'), { code: tries === 1 ? 'EBUSY' : 'EPERM' });
    };
    assert.equal(moveHeld('a', 'b', { rename: flaky, sleep: (ms) => sleeps.push(ms) }), undefined);
    assert.equal(sleeps.length, 2);
    const held = () => {
      throw Object.assign(new Error('held'), { code: 'EACCES' });
    };
    assert.match(moveHeld('a', 'b', { rename: held, sleep: () => undefined, tries: 2 }) ?? '', /\(EACCES\)$/);
    const gone = () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    };
    assert.throws(() => moveHeld('a', 'b', { rename: gone }), /gone/);
  });

  it("finds an earlier Windows install through its tabrika.cmd's target, and nothing else", () => {
    const home = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika';
    const command = `${home}\\bin\\tabrika.cmd`;
    const at = (text: string | undefined, env: NodeJS.ProcessEnv = {}, cli = `${home}\\app\\src\\cli\\main.ts`) =>
      installedOnWindows(home, env, pc({ ...(text === undefined ? {} : { [command]: text }), [cli]: '' }));
    assert.equal(at(`@echo off\r\n"${NODE}" "${home}\\app\\src\\cli\\main.ts" %*\r\n`), `${home}\\app`);
    assert.equal(at(`@echo off\r\n"${NODE}" "%~dp0..\\app\\src\\cli\\main.ts" %*\r\n`), `${home}\\app`);
    // the lines setup wrote up to 0.24.1, and writes now
    const runs = `"${NODE}" "${home}\\app\\src\\cli\\main.ts" %*`;
    assert.equal(at(`@echo off\r\n${runs} & exit /b\r\n`), `${home}\\app`);
    assert.equal(at(`@echo off\r\ngoto #_undefined_# 2>nul || title %COMSPEC% & ${runs}\r\n`), `${home}\\app`);
    const zoe = 'C:\\Users\\Zo\u00eb\\AppData\\Local';
    assert.equal(
      at(
        `@echo off\r\n"${NODE}" "%LOCALAPPDATA%\\Tabrika\\app\\src\\cli\\main.ts" %*\r\n`,
        { LOCALAPPDATA: zoe },
        `${zoe}\\Tabrika\\app\\src\\cli\\main.ts`,
      ),
      `${zoe}\\Tabrika\\app`,
    );
    assert.equal(
      at(
        `"${NODE}" "C:\\Users\\a%%b\\code\\tabrika\\src\\cli\\main.ts" %*`,
        {},
        'C:\\Users\\a%b\\code\\tabrika\\src\\cli\\main.ts',
      ),
      'C:\\Users\\a%b\\code\\tabrika',
    );
    assert.equal(at(undefined), undefined);
    assert.equal(at(`"${NODE}" "${home}\\app\\other.js" %*`), undefined);
    assert.equal(at(`"${NODE}" "${home}\\elsewhere\\src\\cli\\main.ts" %*`), undefined);
  });
});

describe('what an install checks before it changes anything', () => {
  const HOME = 'C:\\Users\\someone';
  const LOCAL = `${HOME}\\AppData\\Local`;
  const PACKAGE = 'Claude_pzs8sxrjxfjjc';

  /** The probe's file calls, where a new folder really is at `where` of its path; what it did, in `did`. */
  function files(where: (folder: string) => string): { did: string[]; files: PlaceFiles } {
    const did: string[] = [];
    return {
      did,
      files: {
        make: (folder) => void did.push(`make ${folder}`),
        real: where,
        remove: (folder) => void did.push(`remove ${folder}`),
      },
    };
  }

  it('finds an app Windows keeps apart by a new folder of its own, which it takes away', () => {
    const apart = files((folder) => folder.replace(LOCAL, `${LOCAL}\\Packages\\${PACKAGE}\\LocalCache\\Local`));
    assert.equal(privateApp({ LOCALAPPDATA: LOCAL }, HOME, apart.files), PACKAGE);
    const [made = '', removed = '', ...more] = apart.did;
    assert.ok(made.startsWith(`make ${LOCAL}\\tabrika-check-`), made);
    assert.equal(removed, made.replace('make', 'remove'), 'the very folder it made');
    assert.deepEqual(more, []);
    // one more time is another folder: an old one could be the real one
    privateApp({ LOCALAPPDATA: LOCAL }, HOME, apart.files);
    assert.notEqual(apart.did[2], made);
    // with no %LOCALAPPDATA% said, the profile's own
    const unsaid = files((folder) => folder);
    assert.equal(privateApp({}, HOME, unsaid.files), undefined);
    assert.ok(unsaid.did[0]?.startsWith(`make ${LOCAL}\\tabrika-check-`));
  });

  it('takes a moved profile, a junction or a folder it cannot make for no such app', () => {
    for (const where of ['D:\\Profiles\\someone\\Local', 'C:\\Packages\\someone\\Local', '\\\\server\\home\\Local'])
      assert.equal(
        privateApp({ LOCALAPPDATA: LOCAL }, HOME, files((folder) => folder.replace(LOCAL, where)).files),
        undefined,
        where,
      );
    const stops = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    const { did, files: plain } = files((folder) => folder);
    assert.equal(privateApp({ LOCALAPPDATA: LOCAL }, HOME, { ...plain, make: stops('EPERM') }), undefined);
    assert.deepEqual(did, [], 'nothing was made, so nothing is taken away');
    assert.equal(privateApp({ LOCALAPPDATA: LOCAL }, HOME, { ...plain, real: stops('EIO') }), undefined);
    assert.equal(did.length, 2, 'what it made is taken away even so');
    assert.equal(privateApp({ LOCALAPPDATA: LOCAL }, HOME, { ...plain, remove: stops('EBUSY') }), undefined);
  });

  it('says of such an app what happened, where to go, and the line to run there', () => {
    const again = npxLine(true, '1.2.3', ['install', 'chrome', '--profile', 'Profile 1']);
    assert.equal(again, 'npx.cmd --yes tabrika@1.2.3 install chrome --profile "Profile 1"');
    const text = privateAppText(PACKAGE, 'Tabrika cannot be installed', again);
    assert.match(text, /cannot be installed from inside this app \(Claude_pzs8sxrjxfjjc\)/);
    assert.match(text, /private copy, which your browser cannot see/);
    assert.match(text, /Nothing was changed/);
    assert.match(text, /Open Windows PowerShell from the Start menu/);
    assert.match(text, /Claude desktop app, its own Terminal panel/);
    assert.ok(text.includes(`\n  ${again}\n`), 'alone on its line, to paste');
  });

  it('names the private copy a file is in, by where it really is', () => {
    const token = `${LOCAL}\\Tabrika\\token`;
    const copy = `${LOCAL}\\Packages\\${PACKAGE}\\LocalCache\\Local\\Tabrika`;
    assert.deepEqual(
      privateCopyOf(token, () => `${copy}\\token`),
      { app: PACKAGE, folder: copy },
    );
    assert.equal(
      privateCopyOf(token, (path) => path),
      undefined,
    );
    const gone = () => {
      throw new Error('ENOENT');
    };
    assert.equal(privateCopyOf(token, gone), undefined);
  });

  it('says every problem at once, numbered, then the line to run again', () => {
    const text = stopText(['Install git:\n  brew install git', 'Close it.'], 'npx --yes tabrika@1.2.3 install');
    assert.match(text, /^2 things to do first\. Nothing was changed\./);
    assert.match(text, /^ {2}1\. Install git:\n {7}brew install git$/m);
    assert.match(text, /^ {2}2\. Close it\.$/m);
    assert.match(text, /Then run this again:\n {2}npx --yes tabrika@1\.2\.3 install$/);
    assert.match(stopText(['Close it.'], 'x'), /^one thing to do first/);
  });

  it("writes a command as each system's own terminal runs it", () => {
    assert.equal(commandLine(true, ['open', 'https://example.com']), 'tabrika.cmd open https://example.com');
    assert.equal(commandLine(false, ['get', 'title']), 'tabrika get title');
    // in PowerShell each of these quotes ends a string in single quotes, and is doubled inside one; `$` is left alone
    for (const quote of ["'", '\u2018', '\u2019', '\u201A', '\u201B'])
      assert.equal(powershellQuoted(`C:\\O${quote}N $5`), `'C:\\O${quote}${quote}N $5'`);
    assert.equal(shellQuoted("/Users/o'neil $5"), "'/Users/o'\\''neil $5'");
    // PowerShell reads a bare @e3 as a variable of its own
    assert.equal(commandLine(true, ['click', '@e3']), 'tabrika.cmd click "@e3"');
    const line = 'run `tabrika update`, then `npm install x`; the `tabrika` command';
    assert.equal(forTerminal(false, line), line);
    assert.equal(forTerminal(true, line), 'run `tabrika.cmd update`, then `npm.cmd install x`; the `tabrika` command');
  });

  it('refuses an administrator window, and one whoami says nothing of', () => {
    const whoami = (level: number | undefined): ToolRun => {
      return (file, args) => {
        assert.match(file, /\\System32\\whoami\.exe$/);
        assert.deepEqual(args, ['/groups', '/fo', 'csv', '/nh']);
        return level === undefined
          ? { status: 1, stdout: '', stderr: '' }
          : { status: 0, stdout: `"Mandatory Label","Label","S-1-16-${level}",""\r\n`, stderr: '' };
      };
    };
    assert.equal(elevationProblem({}, whoami(8192)), undefined);
    assert.match(elevationProblem({}, whoami(12288)) ?? '', /normal window, not as administrator.*Start menu/);
    assert.match(elevationProblem({}, whoami(undefined)) ?? '', /did not say.*Start menu/);
  });

  it('sees a program on the port, and gives the line that names it', async () => {
    assert.equal(RELAY_PORT, DEFAULT_PORT, 'the port of the relay');
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    assert.equal(await portTaken(port), true);
    await new Promise((done) => server.close(done));
    assert.equal(await portTaken(port), false);
    assert.match(portProblem(9339, false), /port 9339[\s\S]*lsof -nP -iTCP:9339/);
    assert.match(portProblem(9339, true), /port 9339[\s\S]*PowerShell[\s\S]*Get-NetTCPConnection -LocalPort 9339/);
  });

  it('installs its packages again when an install of them was stopped halfway', () => {
    const app = mkdtempSync(join(tmpdir(), 'tabrika-packages-'));
    try {
      assert.equal(packagesWhole(app), false);
      mkdirSync(join(app, 'node_modules', '.pnpm'), { recursive: true });
      assert.equal(packagesWhole(app), false, 'the folder is there, and the file pnpm writes last is not');
      writeFileSync(join(app, 'node_modules', '.modules.yaml'), '');
      assert.equal(packagesWhole(app), true);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
    assert.equal(packagesWhole(ROOT), true, 'as pnpm left this checkout');
  });
});

describe('the browser an install is for', () => {
  it('is the one named, Chrome when none is, in the profile named', () => {
    assert.deepEqual(installArgs([]), { key: 'chrome' });
    assert.deepEqual(installArgs(['Edge']), { key: 'edge' });
    assert.deepEqual(installArgs(['--profile', 'Profile 1', 'brave']), { key: 'brave', profile: 'Profile 1' });
    assert.deepEqual(installArgs(['--profile', 'Profile 1']), { key: 'chrome', profile: 'Profile 1' });
    assert.equal(installUsage({ key: 'chrome' }), undefined);
    for (const wrong of [{ key: 'firefox' }, { key: 'toString' }, installArgs(['chrome', '--profile'])])
      assert.match(installUsage(wrong) ?? '', /^usage: tabrika install \[chrome\|brave\|edge\]/);
  });

  it('is new enough for the extension: the version its manifest asks for', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'extension', 'manifest.json'), 'utf8'));
    assert.equal(String(BROWSER_MIN), manifest.minimum_chrome_version);
    const look =
      (version: number | undefined): BrowserLook =>
      () => ({ place: '/x', version });
    const problem = (version: number | undefined) =>
      browserProblem('edge', { windows: true, look: look(version), line: () => '' });
    assert.equal(problem(BROWSER_MIN), undefined);
    assert.equal(problem(undefined), undefined, 'one that does not say goes on');
    assert.match(
      problem(BROWSER_MIN - 1) ?? '',
      /Microsoft Edge 127 is too old.*128 or later.*edge:\/\/settings\/help/,
    );
  });

  it('is named with another that is here, and its command, when it is not', () => {
    const only =
      (...here: string[]): BrowserLook =>
      (key) =>
        here.includes(key) ? { place: '/x', version: undefined } : undefined;
    const line = (key: string) => npxLine(true, '1.2.3', ['install', key]);
    const other = browserProblem('chrome', { windows: true, look: only('edge'), line }) ?? '';
    assert.match(other, /Google Chrome is not installed on this PC\. Microsoft Edge is/);
    assert.ok(other.includes('\n  npx.cmd --yes tabrika@1.2.3 install edge\n'), other);
    const none = browserProblem('chrome', { windows: false, look: only(), line }) ?? '';
    assert.match(none, /not installed on this Mac\. Install it from https:\/\/www\.google\.com\/chrome/);
    assert.equal(browserProblem('chrome', { windows: false, look: only('chrome'), line }), undefined);
  });

  it('says its version from its app on a Mac, and from the folder beside its program on a PC', () => {
    const plist = '<key>CFBundleShortVersionString</key>\n\t<string>159.0.8154.113</string>';
    const read = (path: string): string => {
      assert.equal(path, join('/Applications/Google Chrome.app', 'Contents', 'Info.plist'));
      return plist;
    };
    assert.equal(browserVersion('/Applications/Google Chrome.app', false, { read }), 159);
    const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const names = (found: string[]) => (folder: string) => {
      assert.equal(folder, 'C:\\Program Files\\Google\\Chrome\\Application');
      return found;
    };
    assert.equal(browserVersion(exe, true, { names: names(['99.0.1.2', '128.0.6613.84', 'SetupMetrics']) }), 128);
    assert.equal(browserVersion(exe, true, { names: names(['chrome.exe']) }), undefined);
    const gone = (): never => {
      throw new Error('ENOENT');
    };
    assert.equal(browserVersion(exe, true, { names: gone }), undefined);
    assert.equal(browserVersion('/x.app', false, { read: () => 'bplist00' }), undefined);
    const app = INSTALLABLE.brave?.app ?? '';
    const own = '/Users/someone/Applications/Brave Browser.app';
    assert.equal(
      macApp(app, '/Users/someone', (path) => path === own),
      own,
    );
    assert.equal(
      macApp(app, '/Users/someone', () => false),
      undefined,
    );
  });
});
