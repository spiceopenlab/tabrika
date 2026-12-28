import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  BUILD_MODULE,
  BUILT_MODULE,
  extensionBuild,
  fingerprint,
  folderBuild,
  inOrder,
  relayCode,
  sourcesIn,
  writeBuildFile,
} from '../src/version/build.ts';

const root = mkdtempSync(join(tmpdir(), 'tabrika-build-'));
after(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

describe("the code's fingerprint", () => {
  write('package.json', '{"version":"1.0.0"}');
  write('src/a.ts', 'a');
  write('src/deep/b.ts', 'b');
  write('src/notes.md', 'not code');
  write('extension/manifest.json', '{}');
  write('extension/src/background.ts', 'bg');
  write('extension/page/frames.ts', 'frames');
  write('extension/icons/16.png', 'png');
  write('extension/kit/classes.css', '.sp-btn{}');
  write('tsconfig.json', '{}');
  write('extension/tsconfig.json', '{}');

  it('lists the TypeScript files under a folder, deep ones included, in order', () => {
    assert.deepEqual(sourcesIn(root, 'src'), ['src/a.ts', 'src/deep/b.ts']);
  });

  it('changes with a file of the code, and only then', () => {
    const before = relayCode(root);
    assert.match(before, /^[0-9a-f]{12}$/);
    assert.equal(relayCode(root), before);
    write('src/notes.md', 'still not code');
    assert.equal(relayCode(root), before);
    write('src/deep/b.ts', 'b2');
    assert.notEqual(relayCode(root), before);
  });

  it('tells a renamed file from the same text under its old name', () => {
    write('x/one.ts', 'same');
    write('y/two.ts', 'same');
    assert.notEqual(fingerprint(root, ['x/one.ts']), fingerprint(root, ['y/two.ts']));
  });

  it('is the same on Windows, which splits a path by a backslash: the same names, in the same order', () => {
    // on this system the first is a file whose name holds backslashes, read as Windows would read the second
    write('w\\deep\\one.ts', 'same');
    write('w/deep/one.ts', 'same');
    assert.equal(fingerprint(root, ['w\\deep\\one.ts'], '\\'), fingerprint(root, ['w/deep/one.ts'], '/'));
    // by their own characters, a backslash comes after a digit or a capital, and a slash before both
    const files = ['src/driver/a.ts', 'src/driver.ts', 'src/driver2.ts', 'src/driverA.ts', 'src/driver_b.ts'];
    const order = ['src/driver.ts', 'src/driver/a.ts', 'src/driver2.ts', 'src/driverA.ts', 'src/driver_b.ts'];
    assert.deepEqual(inOrder(files, '/'), order);
    const windows = (names: string[]) => names.map((name) => name.replaceAll('/', '\\'));
    assert.deepEqual(inOrder(windows(files), '\\'), windows(order), 'each path as its system writes it');
    assert.notDeepEqual(windows(files).sort(), windows(order), 'which a plain sort does not give');
    // a system whose paths are split by a slash keeps a name as it is
    assert.deepEqual(inOrder(['b\\c', 'b/a'], '/'), ['b/a', 'b\\c']);
  });

  it("changes with the extension's icons and how it compiles, never with a hidden file", () => {
    const before = extensionBuild(root);
    write('extension/icons/.DS_Store', 'finder');
    assert.equal(extensionBuild(root), before);
    write('extension/icons/16.png', 'png 2');
    const icon = extensionBuild(root);
    assert.notEqual(icon, before);
    write('extension/kit/classes.css', '.sp-btn{top:0}');
    assert.notEqual(extensionBuild(root), icon, 'a new design kit');
    write('extension/tsconfig.json', '{"strict":true}');
    assert.notEqual(extensionBuild(root), icon);
  });

  it('tells the relay only the fingerprint the compile made, never one ahead of it', () => {
    assert.equal(writeBuildFile(root), undefined);
    assert.equal(folderBuild(root), undefined);
    write(BUILT_MODULE, "export const BUILD = 'abc123abc123';\n");
    write(BUILD_MODULE, "export const BUILD = 'ffffffffffff';\n"); // written for the next compile, not compiled yet
    assert.equal(writeBuildFile(root), 'abc123abc123');
    assert.equal(folderBuild(root), 'abc123abc123');
  });

  it("leaves out the file that carries the extension's own fingerprint", () => {
    const before = extensionBuild(root);
    write(BUILD_MODULE, "export const BUILD = 'anything';\n");
    assert.equal(extensionBuild(root), before);
    write('extension/page/frames.ts', 'frames 2');
    assert.notEqual(extensionBuild(root), before);
  });
});
