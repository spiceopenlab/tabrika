import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gitBashCommand, installGuide } from '../installer/src/guide.ts';
import { signerFingerprints } from '../installer/src/release.ts';

const ROOT = join(import.meta.dirname, '..');
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

// two release keys as release-signers.txt holds them (ssh's allowed-signers lines), and `ssh-keygen -l`'s fingerprints
const SIGNERS = [
  'release@example.com namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDNg0VhBbCtxRaS36GwDHwJj2NMAsu58nXJnDyRbBcUz release',
  '# the next key, while the keys change',
  '',
  'next@example.com namespaces="git" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICtY5AEVvWtqJ3kmZGNdCwepSpKmdQCmJWqibhvFVFcx',
].join('\n');
const FINGERPRINTS = [
  'SHA256:kw9Da7ZLZqeC3dBbd3beTp5yMgYjCY5k4AsyeobQfVo',
  'SHA256:5TZmlmdbzFo3wzOXT+MZZst0mw7wsF2/+FhENIjmlSc',
];

const WINDOWS_PLACES = {
  windows: true,
  extension: 'C:\\Users\\someone\\AppData\\Local\\Tabrika\\app\\extension',
  command: 'C:\\Users\\someone\\AppData\\Local\\Tabrika\\bin\\tabrika.cmd',
};
const MAC_PLACES = {
  windows: false,
  extension: '/Users/someone/.tabrika/app/extension',
  command: '/Users/someone/.local/bin/tabrika',
};

describe('the install guide an agent reads from npx tabrika', () => {
  it("gives a PC the line that never prompts, the clicks that stay the person's, and its own folders", () => {
    const guide = installGuide(WINDOWS_PLACES);
    assert.match(guide, new RegExp(`^ +npx\\.cmd --yes tabrika@${VERSION} install chrome$`, 'm'), 'alone on its line');
    assert.match(guide, /click the address bar, type chrome:\/\/extensions/);
    assert.match(guide, /Developer mode.*leave it on[\s\S]*Load unpacked[\s\S]*Allow access to file URLs/);
    assert.ok(guide.includes(WINDOWS_PLACES.extension), 'the folder to paste');
    assert.ok(guide.includes(`& '${WINDOWS_PLACES.command}' status`), 'PowerShell, with the old PATH');
    assert.ok(
      guide.includes("'/c/Users/someone/AppData/Local/Tabrika/bin/tabrika' status"),
      'Git Bash, with the old PATH',
    );
    // a user's name in the path is neither expanded nor cut short
    const odd = installGuide({ ...WINDOWS_PLACES, command: "C:\\Users\\o'neil $5\\bin\\tabrika.cmd" });
    assert.ok(odd.includes("& 'C:\\Users\\o''neil $5\\bin\\tabrika.cmd' status"), odd);
    assert.ok(odd.includes("'/c/Users/o'\\''neil $5/bin/tabrika' status"), odd);
    assert.match(guide, /Never make them yourself/);
    assert.match(guide, /never as administrator/);
    assert.match(guide, /^ +agent-browser\.cmd --version$/m);
    assert.match(guide, /installs the newest signed release of Tabrika, never one older/);
    // PowerShell takes npm's own scripts first, and its default policy runs none: every line here names the .cmd
    assert.doesNotMatch(guide, /\bnpx --yes|\bnpm install|^ *tabrika (?:open|get|status)/m);
    // an agent inside an app that Windows keeps apart reads where to go instead
    assert.match(guide, /Claude desktop app[\s\S]*PowerShell from the Start menu/);
    assert.match(guide, /timeout over 10 minutes/);
    assert.match(guide, /git-scm\.com\/download\/win/);
    assert.match(guide, /#install-windows$/);
    assert.doesNotMatch(guide, /Cmd\+|brew /);
  });

  it('opens a first page, and says before that the browser asks, and what to do when no page loads', () => {
    for (const [places, npx] of [
      [WINDOWS_PLACES, 'npx.cmd'],
      [MAC_PLACES, 'npx'],
    ] as const) {
      const guide = installGuide(places);
      assert.match(guide, /click Allow, once, within 2 minutes/);
      // the person hears who may use the browser now, and where to change it, before the first page
      assert.match(
        guide,
        /4\. Tell the person, in one sentence: [\s\S]*every agent on this computer may use that browser, the tabs they\s+opened too, without asking them[\s\S]*switch off This\s+computer\. Then open a page:/,
      );
      for (const line of ['open https://example.com', 'get title'])
        assert.ok(guide.includes(`\n     ${npx} --yes tabrika@${VERSION} ${line}\n`), line);
      assert.match(guide, /If no web page loads, ask the person to restart the browser once/);
      assert.doesNotMatch(guide, /smoke/);
      assert.match(guide, /Exit 3:[\s\S]*Exit 4:[\s\S]*Exit 5:[\s\S]*Exit 6:/);
    }
  });

  it('says so when Tabrika is on the computer already, and how to add a browser', () => {
    const app = 'C:\\Users\\someone\\AppData\\Local\\Tabrika\\app';
    const guide = installGuide({ ...WINDOWS_PLACES, installed: app });
    assert.ok(guide.includes(`on this PC already, in ${app}`));
    assert.match(guide, /steps 2 to 4 with another browser's name/);
    assert.doesNotMatch(guide, /not installed/);
    assert.match(installGuide(WINDOWS_PLACES), /It is not installed on this PC yet/);
  });

  it('pins the version it prints, never @latest, and names each release key by its fingerprint', () => {
    for (const places of [WINDOWS_PLACES, MAC_PLACES]) {
      const guide = installGuide({ ...places, version: '0.12.0', signers: signerFingerprints(SIGNERS) });
      assert.match(guide, /npx(?:\.cmd)? --yes tabrika@0\.12\.0 install chrome/);
      assert.doesNotMatch(guide, /@latest/);
      for (const fingerprint of FINGERPRINTS) assert.ok(guide.includes(fingerprint), `names ${fingerprint}`);
    }
    // with none given, this package's own: its version, and the keys of the repository's release-signers.txt
    const own = installGuide(MAC_PLACES);
    assert.ok(own.includes(`tabrika@${VERSION} install`));
    for (const fingerprint of signerFingerprints(readFileSync(join(ROOT, 'release-signers.txt'), 'utf8'))) {
      assert.ok(own.includes(fingerprint), 'a key of release-signers.txt');
    }
  });

  it("gives a release key's fingerprint as ssh-keygen does, and skips what is no key", () => {
    assert.deepEqual(signerFingerprints(SIGNERS), FINGERPRINTS);
    assert.deepEqual(signerFingerprints(''), []);
    assert.deepEqual(signerFingerprints('someone@example.com namespaces="git" ssh-ed25519\n# ssh-ed25519 AAAA\n'), []);
  });

  it('asks for no pnpm: the package brings its own', () => {
    for (const places of [WINDOWS_PLACES, MAC_PLACES]) assert.doesNotMatch(installGuide(places), /pnpm/);
  });

  it('says on a PC what Smart App Control stops and what still works, and never to turn it off', () => {
    const guide = installGuide(WINDOWS_PLACES);
    assert.match(
      guide,
      /Smart App Control blocks agent-browser", agents on this PC browse with\s+Tabrika's own driver/,
    );
    assert.doesNotMatch(guide, /cannot browse/);
    assert.match(guide, /works for an agent on\s+another computer, by a remote link/);
    assert.match(guide, /Leave Smart App Control on/);
    assert.doesNotMatch(guide, /turn (?:it|Smart App Control) off|turn off Smart/i);
    assert.doesNotMatch(installGuide(MAC_PLACES), /Smart App Control|spawn UNKNOWN/);
  });

  it('spells the command for Git Bash, and leaves a path it cannot read as it is', () => {
    assert.equal(gitBashCommand('D:\\Data\\Tabrika\\bin\\tabrika.cmd'), '/d/Data/Tabrika/bin/tabrika');
    assert.equal(gitBashCommand('\\\\server\\share\\tabrika.cmd'), '\\\\server\\share\\tabrika.cmd');
  });

  it("gives a Mac Homebrew, the folder dialog's key and the PATH folder", () => {
    const guide = installGuide(MAC_PLACES);
    assert.match(guide, /brew install git node agent-browser/);
    assert.match(guide, /No Homebrew\? Get it at https:\/\/brew\.sh first/);
    assert.match(guide, /Cmd\+Shift\+G/);
    assert.ok(guide.includes(MAC_PLACES.extension));
    assert.ok(guide.includes(`${MAC_PLACES.command} status`));
    assert.match(guide, /#install-macos$/);
    assert.doesNotMatch(guide, /git-scm|edge:\/\/extensions|administrator/);
  });

  describe('printed by the package', () => {
    const empty = mkdtempSync(join(tmpdir(), 'tabrika-guide-'));
    after(() => rmSync(empty, { recursive: true, force: true }));
    const main = join(import.meta.dirname, '..', 'installer', 'src', 'main.ts');
    const npx = (args: string[]) =>
      spawnSync(process.execPath, [main, ...args], {
        encoding: 'utf8',
        env: { ...process.env, TABRIKA_APP: join(empty, 'app') },
        timeout: 20_000,
      });

    it('for guide, for no command, and for help, on a computer without Tabrika', () => {
      for (const args of [['guide'], [], ['--help']]) {
        const run = npx(args);
        assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
        assert.ok(run.stdout.includes(`npx --yes tabrika@${VERSION} install chrome`), 'the command pins its version');
        assert.ok(run.stdout.includes(join(empty, 'app', 'extension')), 'the folder this computer would paste');
      }
    });

    const onMac = { skip: process.platform === 'darwin' ? false : 'the installer stops earlier on this system' };
    it('stops an install that lacks something before it changes anything, with all that is missing', onMac, () => {
      const folder = join(empty, 'home');
      mkdirSync(folder);
      const env = { HOME: folder, TABRIKA_APP: join(folder, 'app'), TABRIKA_PORT: '9', PATH: join(empty, 'nothing') };
      const install = (...args: string[]) =>
        spawnSync(process.execPath, [main, 'install', ...args], { encoding: 'utf8', env, timeout: 20_000 });
      const run = install('edge', '--profile', 'Profile 1');
      assert.equal(run.status, 3, run.stderr);
      assert.match(run.stderr, /brew install git .*agent-browser/);
      assert.ok(
        run.stderr.trimEnd().endsWith(`\n  npx --yes tabrika@${VERSION} install edge --profile "Profile 1"`),
        run.stderr,
      );
      const unknown = install('firefox');
      assert.equal(unknown.status, 2);
      assert.match(unknown.stderr, /usage: tabrika install \[chrome\|brave\|edge\]/);
      assert.deepEqual(readdirSync(folder), [], 'nothing was written');
    });

    it('and still says it, with exit 2, for a command it does not know', () => {
      const run = npx(['frobnicate']);
      assert.equal(run.status, 2);
      assert.ok(run.stdout.includes(`npx --yes tabrika@${VERSION} install chrome`), 'the command pins its version');
    });
  });
});
