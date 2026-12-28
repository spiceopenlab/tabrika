// The package for the browser's store (scripts/store-package.ts, 0.29.0): the same bytes for the same sources, all the
// extension needs and nothing more, and nothing the store or a person would be misled by. It is read back here by a
// reader of its own, from its bytes alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { crc32 } from 'node:zlib';
import { packageFiles, refusals, zipOf } from '../scripts/store-package.ts';
import { build, builtExtension } from './built-extension.ts';

const REPOSITORY = join(import.meta.dirname, '..');
const SCRIPT = join(REPOSITORY, 'scripts/store-package.ts');

/** The files of a zip, by its table at the end, each checked against its size, its sum and its own header. */
function unzipped(zip: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  assert.ok(end > 0, 'the end of the table');
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left -= 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50, 'an entry');
    const [method, sum, size, full] = [
      ...[zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 16), zip.readUInt32LE(at + 20), zip.readUInt32LE(at + 24)],
    ];
    const names = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + names);
    const from = zip.readUInt32LE(at + 42);
    assert.equal(zip.readUInt32LE(from), 0x04034b50, `${name}: its header`);
    assert.equal(zip.toString('utf8', from + 30, from + 30 + names), name);
    const start = from + 30 + names + zip.readUInt16LE(from + 28);
    const body = zip.subarray(start, start + (size ?? 0));
    assert.deepEqual([method, full, crc32(body)], [0, size, sum], name);
    assert.ok(!files.has(name), `${name} once`);
    files.set(name, body);
    at += 46 + names + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

describe("the store's package", () => {
  let root: string;
  const at = (file: string) => join(root, file);
  const textAt = (file: string) => readFileSync(at(file), 'utf8');

  before(() => {
    root = builtExtension();
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  /** What the script says of this root, run as its own command on another folder: its exit code and its words. */
  function packs(file = at('made.zip')) {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', SCRIPT, '--from', root, file],
      { encoding: 'utf8', timeout: 30_000 },
    );
    return { status, stdout, stderr };
  }

  it('has the same bytes twice, no key, and every file a page or a script names', () => {
    const [first, second] = [at('first.zip'), at('second.zip')];
    for (const file of [first, second]) assert.deepEqual([packs(file).status, existsSync(file)], [0, true]);
    assert.ok(readFileSync(first).equals(readFileSync(second)));

    const files = unzipped(readFileSync(first));
    const manifest = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? '') as Record<string, unknown>;
    const { key, ...rest } = JSON.parse(textAt('extension/manifest.json')) as Record<string, unknown>;
    assert.equal(typeof key, 'string', 'the folder copy keeps its key');
    assert.deepEqual(manifest, rest, 'the manifest but for its key, as it is');

    let named = 0;
    const holds = (from: string, address: string, folder = posix.dirname(from)) => {
      named += 1;
      const file = posix.normalize(posix.join(folder, address));
      assert.ok(files.has(file), `${from} names ${address}: ${file} is inside`);
    };
    for (const name of JSON.stringify(manifest).match(/"[^"]+\.(png|html|js)"/g) ?? [])
      holds('manifest.json', JSON.parse(name) as string);
    for (const [file, body] of files) {
      const text = body.toString('utf8');
      if (file.endsWith('.html'))
        for (const [, name = ''] of text.matchAll(/(?:src|href)="([^"#]+)"/g)) holds(file, name);
      if (file.endsWith('.css')) for (const [, name = ''] of text.matchAll(/url\(['"]?([^'")]+)/g)) holds(file, name);
      if (!file.endsWith('.js')) continue;
      for (const [, name = ''] of text.matchAll(/'(\.\.?\/[^'\s]+\.js)'/g)) holds(file, name);
      for (const [, name = ''] of text.matchAll(/'((?:dist|page|icons|kit)\/[^'\s]+\.\w+)'/g)) holds(file, name, '.');
    }
    assert.ok(named > 100, `${named} names read`);
  });

  it('holds what the extension runs and the licences of what it carries, and nothing else of the folder', () => {
    const files = [...packageFiles(root).keys()];
    for (const file of [
      'dist/background.js',
      'dist/frames.js',
      'dist/home-page.js',
      'page/pair.html',
      'kit/inter.woff2',
    ])
      assert.ok(files.includes(file), file);
    for (const file of ['kit/LICENSE', 'kit/NOTICE.md', 'kit/inter-LICENSE']) assert.ok(files.includes(file), file);
    for (const file of files) assert.match(file, /^(manifest\.json|(dist|page|kit|icons)\/[\w.-]+)$/);
    assert.deepEqual(
      files.filter((file) => /\.ts$|\.json$/.test(file)),
      ['manifest.json'],
    );
    assert.deepEqual(files, files.toSorted());
  });

  describe('is not made', () => {
    /** Runs on a changed file, puts it back, and gives the one line that was said. */
    function refused(file: string, change: (text: string) => string, rebuilt = false): string {
      const [was, zip] = [textAt(file), at('refused.zip')];
      try {
        writeFileSync(at(file), change(was));
        if (rebuilt) build(root);
        const { status, stdout, stderr } = packs(zip);
        assert.deepEqual([status, stdout, existsSync(zip)], [1, '', false], stderr);
        assert.match(stderr, /^store-package: /);
        return stderr;
      } finally {
        writeFileSync(at(file), was);
        if (rebuilt) build(root);
      }
    }

    it('with a permission that has no written reason, which it names', () => {
      const without = (name: string) => (text: string) =>
        text.replace(new RegExp(`(^## \`${name}\`\\n)[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm'), '$1\n');
      for (const name of ['downloads.ui', '<all_urls>'])
        assert.ok(refused('store/permissions.md', without(name)).includes(`\`${name}\``), name);
      const added = (text: string) => text.replace('"debugger",', '"debugger",\n    "history",');
      assert.match(refused('extension/manifest.json', added, true), /`history` .*store\/permissions\.md/);
    });

    it('with a reason for a permission the extension does not ask', () => {
      const more = (text: string) => `${text}\n## \`history\`\n\nIt reads what the person visited.\n`;
      assert.match(refused('store/permissions.md', more), /`history`.* does not ask/);
    });

    it('with a description longer than a store takes, 132 characters', () => {
      const of = (length: number) => (text: string) =>
        text.replace(/"description": "[^"]*"/, `"description": "${'a'.repeat(length)}"`);
      assert.match(
        refused('extension/manifest.json', of(133), true),
        /`description` of manifest\.json is 133 characters long.* 132 at most/,
      );
      const files = packageFiles(root);
      const manifest = JSON.parse(of(132)(String(files.get('manifest.json')))) as { description: string };
      assert.equal(manifest.description.length, 132);
      const most = new Map(files).set('manifest.json', Buffer.from(JSON.stringify(manifest)));
      assert.deepEqual(refusals(most, textAt('store/permissions.md')), []);
    });

    it('with a script loaded from an address, however it is named', () => {
      const first = (line: string) => (text: string) => `${line}\n${text}`;
      const page = (line: string) => (text: string) => text.replace('</head>', `${line}</head>`);
      for (const line of [
        "import { x } from 'https://cdn.example/x.js';",
        "const more = await import('https://cdn.example/x.js');",
        'const more = await import(globalThis.place);',
        "const from = 'https://cdn.example/x.js';",
        "const node = document.createElement('script');",
        "const made = new Function('return 1');",
        "eval('1');",
      ])
        assert.match(refused('extension/dist/home-page.js', first(line)), /dist\/home-page\.js/, line);
      for (const line of [
        '<script src="https://cdn.example/x.js"></script>',
        '<script src="//cdn.example/x.js"></script>',
        '<script>let x;</script>',
        '<link rel="stylesheet" href="https://cdn.example/x.css">',
      ])
        assert.match(refused('extension/page/home.html', page(line), true), /page\/home\.html/, line);
      const style = first("@import url('https://cdn.example/x.css');");
      assert.match(refused('extension/kit/base.css', style, true), /kit\/base\.css/);
    });

    it('with a file missing, or from sources that changed since the build', () => {
      const missing = (text: string) => `import './not-there.js';\n${text}`;
      assert.match(refused('extension/dist/parts.js', missing), /dist\/not-there\.js/);
      assert.match(
        refused('extension/src/limit.ts', (text) => `${text}\n// later\n`),
        /not built.*pnpm run build/,
      );
    });

    it('when what it would hold has a key in its manifest', () => {
      const files = packageFiles(root);
      const reasons = textAt('store/permissions.md');
      assert.deepEqual(refusals(files, reasons), []);
      const manifest = { ...JSON.parse(String(files.get('manifest.json'))), key: 'MIIB' };
      const [said, ...rest] = refusals(
        new Map(files).set('manifest.json', Buffer.from(JSON.stringify(manifest))),
        reasons,
      );
      assert.match(said ?? '', /manifest\.json holds a `key`/);
      assert.deepEqual(rest, []);
    });
  });

  it('is a zip that says nothing of when or where it was made', () => {
    const files = new Map([
      ['b/ü.txt', Buffer.from('two')],
      ['a.txt', Buffer.from('')],
    ]);
    const zip = zipOf(files);
    assert.deepEqual([...unzipped(zip).keys()], ['a.txt', 'b/ü.txt']);
    assert.ok(zip.equals(zipOf(new Map([...files].toReversed()))), 'whatever order its files came in');
  });
});
