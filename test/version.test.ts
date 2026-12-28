import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { type Gh, releasePages } from '../src/version/pages.ts';
import {
  compare,
  next,
  pinned,
  problems,
  SKILL_MAX,
  SKILL_UNTIL,
  section,
  VERSION,
  withoutPage,
  withPins,
  withSection,
  withVersion,
} from '../src/version/version.ts';

const pkg = (version: string) => `{\n  "name": "tabrika",\n  "version": "${version}",\n  "private": true\n}\n`;
const manifest = (version: string) =>
  `{\n  "manifest_version": 3,\n  "version": "${version}",\n  "permissions": ["a", "b"]\n}\n`;
const changelog =
  '# Changelog\n\nIntro.\n\n## 0.2.0 (2026-12-14)\n\n- Downloads.\n\n## 0.1.0 (2026-12-01)\n\n- First.\n';

describe('versions', () => {
  it('counts up by part and orders versions by number, not by text', () => {
    assert.equal(next('1.9.3', 'patch'), '1.9.4');
    assert.equal(next('1.9.3', 'minor'), '1.10.0');
    assert.equal(next('1.9.3', 'major'), '2.0.0');
    assert.ok(compare('0.10.0', '0.9.0') > 0);
    assert.equal(compare('1.2.3', '1.2.3'), 0);
    assert.throws(() => next('1.2', 'patch'), /not a version/);
  });

  it('sets a version in a JSON file and leaves the rest as written', () => {
    assert.equal(withVersion(manifest('0.2.0'), '0.3.0'), manifest('0.3.0'));
    assert.throws(() => withVersion('{"name": "x"}', '1.0.0'), /no "version"/);
  });

  it("reads a version's changelog section, up to the next one", () => {
    assert.equal(section(changelog, '0.2.0'), '- Downloads.');
    assert.equal(section(changelog, '0.1.0'), '- First.');
    assert.equal(section(changelog, '0.3.0'), undefined);
  });

  it('writes a new section on top, from the feature, fix and speed commits only', () => {
    const subjects = [
      'feat: tabrika download',
      'chore: tidy',
      'fix(relay): a lost tab',
      'docs: words',
      'perf!: faster',
    ];
    const written = withSection(changelog, '0.3.0', '2026-12-20', subjects);
    assert.equal(section(written, '0.3.0'), '- Tabrika download\n- A lost tab\n- Faster');
    assert.ok(written.startsWith('# Changelog\n\nIntro.\n\n## 0.3.0 (2026-12-20)'));
    assert.equal(section(written, '0.2.0'), '- Downloads.');
  });

  it('wants the manifest and the changelog to match package.json', () => {
    assert.deepEqual(problems({ packageJson: pkg('0.2.0'), manifest: manifest('0.2.0'), changelog }), []);
    const [skewed] = problems({ packageJson: pkg('0.2.0'), manifest: manifest('0.1.0'), changelog });
    assert.match(skewed ?? '', /manifest.json says 0.1.0 and package.json 0.2.0/);
    const [unlisted] = problems({ packageJson: pkg('0.3.0'), manifest: manifest('0.3.0'), changelog });
    assert.match(unlisted ?? '', /no "## 0.3.0" section/);
    const empty = changelog.replace('## 0.2.0 (2026-12-14)\n\n- Downloads.', '## 0.2.0 (2026-12-14)');
    const [bare] = problems({ packageJson: pkg('0.2.0'), manifest: manifest('0.2.0'), changelog: empty });
    assert.match(bare ?? '', /lists no change/);
  });

  it("wants Tabrika's own pnpm, and the installer's, to be exactly the one packageManager names", () => {
    const json = (packageManager: string | undefined, pnpm: string | undefined) =>
      JSON.stringify({
        version: '0.2.0',
        ...(packageManager === undefined ? {} : { packageManager }),
        dependencies: { ws: '^8.0.0', ...(pnpm === undefined ? {} : { pnpm }) },
      });
    const check = (packageJson: string, installer?: string) =>
      problems({
        packageJson,
        manifest: manifest('0.2.0'),
        changelog,
        ...(installer === undefined ? {} : { installer }),
      });
    const own = json('pnpm@10.34.6', '10.34.6');
    assert.deepEqual(check(own, json(undefined, '10.34.6')), []);
    assert.deepEqual(check(json('pnpm@10.34.6+sha512.abc', '10.34.6')), [], 'a hash after the version is no version');
    for (const other of ['10.34.5', '^10.34.6', 'latest', undefined]) {
      const [app, ...more] = check(json('pnpm@10.34.6', other), json(undefined, '10.34.6'));
      assert.match(app ?? '', /^package\.json depends on pnpm .* packageManager is pnpm@10\.34\.6/, String(other));
      assert.deepEqual(more, []);
      const [installer, ...rest] = check(own, json(undefined, other));
      assert.match(installer ?? '', /^installer\/package\.json depends on pnpm .* pnpm@10\.34\.6/, String(other));
      assert.deepEqual(rest, []);
    }
    assert.match(check(json(undefined, '10.34.6'))[0] ?? '', /packageManager is pnpm@\(none\)/);
  });

  it("wants each install line's pin to be package.json's version, naming the file that pins another", () => {
    const tree = { packageJson: pkg('0.2.0'), manifest: manifest('0.2.0'), changelog };
    const line = (version: string) =>
      `Run \`npx --yes tabrika@${version} guide\`, then \`npx --yes tabrika@${version} install chrome\`.`;
    const current = { 'README.md': line('0.2.0'), 'skills/tabrika/SKILL.md': line('0.2.0') };
    assert.deepEqual(problems({ ...tree, pins: current }), []);
    const stale = problems({ ...tree, pins: { ...current, 'README.md': line('0.1.0') } });
    assert.equal(stale.length, 1);
    assert.match(stale[0] ?? '', /^README\.md says npx --yes tabrika@0\.1\.0 and package\.json 0\.2\.0/);
    const latest = problems({ ...tree, pins: { 'README.md': line('latest') } });
    assert.match(latest[0] ?? '', /README\.md says npx --yes tabrika@latest/);
    const half = `${line('0.2.0')} Or \`npx --yes tabrika@0.1.0 guide\`.`;
    const [other] = problems({ ...tree, pins: { 'README.md': half } });
    assert.match(other ?? '', /README\.md says npx --yes tabrika@0\.1\.0/);
    const [none] = problems({ ...tree, pins: { 'README.md': 'No install line.' } });
    assert.match(none ?? '', /README\.md has no .*install line/);
  });

  it('refuses a skill longer than an agent should read, until the day that check ends', () => {
    const skill = (bytes: number) => 'npx --yes tabrika@0.2.0 guide\n'.padEnd(bytes, 'x');
    const at = (bytes: number, today: string) =>
      problems({
        packageJson: pkg('0.2.0'),
        manifest: manifest('0.2.0'),
        changelog,
        pins: { 'skills/tabrika/SKILL.md': skill(bytes), 'README.md': skill(40_000) },
        today,
      });
    assert.deepEqual(at(SKILL_MAX, '2027-01-01'), []);
    const [long, ...rest] = at(SKILL_MAX + 1, SKILL_UNTIL);
    assert.match(long ?? '', /^skills\/tabrika\/SKILL\.md is 16001 bytes, more than 16000/);
    assert.deepEqual(rest, []);
    assert.deepEqual(at(SKILL_MAX + 1, '2027-07-01'), []);
  });

  it('reads and sets the pins of a text, and leaves the rest as written', () => {
    const text = (pin: string, other: string) =>
      `Run \`npx --yes tabrika@${pin} guide\`.\nThen npx tabrika install chrome, or \`npx --yes tabrika@${other} install\`.\n`;
    assert.deepEqual(pinned(text('0.1.0', 'latest')), ['0.1.0', 'latest']);
    assert.equal(withPins(text('0.1.0', 'latest'), '0.3.0'), text('0.3.0', '0.3.0'));
    // PowerShell's own spelling is an install line like any other
    const windows = (pin: string) => `npx.cmd --yes tabrika@${pin} install chrome`;
    assert.deepEqual(pinned(windows('0.1.0')), ['0.1.0']);
    assert.equal(withPins(windows('0.1.0'), '0.3.0'), windows('0.3.0'));
  });

  it('wants a new version for a change that ships code, and never an older one', () => {
    const tree = { packageJson: pkg('0.2.0'), manifest: manifest('0.2.0'), changelog };
    const same = { packageJson: pkg('0.2.0'), changed: ['src/relay/browser.ts', 'README.md'] };
    assert.match(problems({ ...tree, base: same })[0] ?? '', /ships code and keeps version 0.2.0: run `pnpm run bump/);
    assert.deepEqual(problems({ ...tree, base: { ...same, changed: ['README.md', 'test/relay.test.ts'] } }), []);
    const skill = { ...same, changed: ['skills/tabrika/SKILL.md'] };
    assert.match(problems({ ...tree, base: skill })[0] ?? '', /ships code/);
    // the store copy's id reaches every computer by a release; the store's words do not ship
    const id = { ...same, changed: ['store/id.txt'] };
    assert.match(problems({ ...tree, base: id })[0] ?? '', /ships code/);
    assert.deepEqual(problems({ ...tree, base: { ...same, changed: ['store/listing.md', 'docs/store/id.txt'] } }), []);
    assert.deepEqual(problems({ ...tree, base: { packageJson: pkg('0.1.0'), changed: same.changed } }), []);
    assert.match(problems({ ...tree, base: { packageJson: pkg('0.10.0'), changed: [] } })[0] ?? '', /went back/);
  });

  it("is package.json's at run time", () => {
    assert.match(VERSION, /^\d+\.\d+\.\d+$/);
  });
});

describe('release pages of the public repository', () => {
  it('lists the release tags with no page yet, oldest first, and leaves other refs alone', () => {
    const lsRemote = [
      'aaa\trefs/tags/v0.4.2',
      'bbb\trefs/tags/v0.4.10',
      'ccc\trefs/tags/v0.4.3',
      'ddd\trefs/tags/v0.4.3^{}',
      'eee\trefs/tags/other',
      'fff\trefs/heads/main',
    ].join('\n');
    assert.deepEqual(withoutPage(lsRemote, ['v0.4.3', '']), ['v0.4.2', 'v0.4.10']);
    assert.deepEqual(withoutPage(lsRemote, ['v0.4.2', 'v0.4.3', 'v0.4.10']), []);
    // the API's refs, one per line
    assert.deepEqual(withoutPage('refs/tags/v0.5.0\nrefs/tags/v0.4.2\n', ['v0.4.2']), ['v0.5.0']);
  });
});

describe('the release job makes the public release pages', () => {
  /** A stand-in for gh that refuses what the real one refuses: --repo on `gh api`, a release page twice. */
  function fakeGh(tags: string[], pages: string[]) {
    const ran: string[][] = [];
    const gh: Gh = (args) => {
      ran.push(args);
      if (args[0] === 'api' && args.includes('--repo'))
        return { status: 1, stdout: '', stderr: 'unknown flag: --repo' };
      if (args[0] === 'api') return { status: 0, stdout: tags.map((tag) => `refs/tags/${tag}\n`).join(''), stderr: '' };
      if (args[0] === 'release' && !args.includes('--repo')) return { status: 1, stdout: '', stderr: 'no repo' };
      if (args[1] === 'list') return { status: 0, stdout: pages.map((tag) => `${tag}\n`).join(''), stderr: '' };
      if (args[1] === 'create') {
        const tag = args[2] ?? '';
        if (pages.includes(tag)) return { status: 1, stdout: '', stderr: 'already exists' };
        pages.push(tag);
        return { status: 0, stdout: '', stderr: '' };
      }
      return { status: 1, stdout: '', stderr: `unknown: ${args.join(' ')}` };
    };
    return { gh, ran };
  }
  const changelog = '# Changelog\n\n## 0.5.1 (2026-12-15)\n\n- fixed\n\n## 0.4.2 (2026-12-15)\n\n- copied\n';

  it('makes each missing page once, oldest first, with its notes, and nothing on a second run', () => {
    const pages = ['v0.5.0'];
    const { gh, ran } = fakeGh(['v0.4.2', 'v0.5.0', 'v0.5.1'], pages);
    assert.deepEqual(releasePages('owner/repo', changelog, gh), { made: ['v0.4.2', 'v0.5.1'] });
    const created = ran.filter((args) => args[1] === 'create');
    assert.equal(created[1]?.[created[1].indexOf('--notes') + 1], '- fixed');
    assert.deepEqual(releasePages('owner/repo', changelog, gh), { made: [] });
  });

  it('says which step failed', () => {
    const gh: Gh = () => ({ status: 1, stdout: '', stderr: 'HTTP 403' });
    assert.deepEqual(releasePages('owner/repo', changelog, gh), {
      made: [],
      problem: 'cannot list its releases: HTTP 403',
    });
  });
});

describe('the installer moves with the version', () => {
  const json = (version: string) => `{\n  "version": "${version}"\n}\n`;
  const changelog = '# Changelog\n\n## 1.0.1 (2026-12-15)\n\n- fixed\n';
  it('refuses an installer/package.json of another version, and counts installer/ as shipped code', () => {
    const release = { packageJson: json('1.0.1'), manifest: json('1.0.1'), changelog };
    assert.deepEqual(problems({ ...release, installer: json('1.0.1') }), []);
    assert.match(
      problems({ ...release, installer: json('1.0.0') }).join('\n'),
      /installer\/package\.json says 1\.0\.0/,
    );
    const base = { packageJson: json('1.0.1'), changed: ['installer/src/main.ts'] };
    assert.match(
      problems({ ...release, installer: json('1.0.1'), base }).join('\n'),
      /ships code and keeps version 1\.0\.1/,
    );
  });
});
