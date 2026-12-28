// What `tabrika status` and `tabrika version` say of a relay or an extension that runs other code than the folder holds
// (src/cli/out-of-step.ts): each comes level by itself, and the person is asked for something only where it cannot.
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { INSTALLABLE } from '../installer/src/browsers.ts';
import { beforeWait, type Connected, installed, notLoaded, storeNamed, waitForExtension } from '../src/cli/install.ts';
import { outOfStep } from '../src/cli/out-of-step.ts';
import type { StoreCopy } from '../src/relay/store-copy.ts';

const browser = (version: string, needsReload = false) => ({ name: 'Brave', version, needsReload });

describe("code that is not the folder's", () => {
  it('is none when all run it', () => {
    assert.deepEqual(outOfStep({ relay: '0.22.0', browsers: [browser('0.22.0')] }, '0.22.0'), []);
  });

  it('is taken by the relay and the extension themselves, once no agent works: no command is named', () => {
    for (const runs of ['0.21.0', '0.23.0', '0.2.0'])
      assert.deepEqual(outOfStep({ relay: runs, browsers: [browser(runs)] }, '0.22.0'), [
        `tabrika: the relay runs ${runs} and this folder holds 0.22.0: it restarts itself once no agent works.`,
        `tabrika: the extension in Brave is ${runs} and this folder holds 0.22.0: it reloads itself once no agent works.`,
      ]);
  });

  it("is the person's to bring level where it cannot be: a relay before 0.2.0, an extension that said so", () => {
    const [relay, extension, ...more] = outOfStep({ relay: '', browsers: [browser('0.1.0', true)] }, '0.22.0');
    assert.match(
      relay ?? '',
      /a version before 0\.2\.0 .*run `tabrika install chrome` \(or brave, edge\) to restart it\.$/,
    );
    assert.match(extension ?? '', /brave:\/\/extensions and click Reload/);
    assert.deepEqual(more, []);
  });
});

describe('a copy of the extension from the store', () => {
  const store = (version: string, update?: StoreCopy['update']) => {
    const copy: StoreCopy = update === undefined ? {} : { update };
    return { name: 'Brave', version, store: copy };
  };
  const said = (update?: StoreCopy['update'], version = '0.28.0') =>
    outOfStep({ relay: '0.30.0', browsers: [store(version, update)] }, '0.30.0');

  it("is not out of step for its version, which is the store's matter: nobody hears that it reloads itself", () => {
    for (const version of ['0.29.0', '0.30.0', '0.31.0']) assert.deepEqual(said(undefined, version), []);
  });

  it('names the update to wait for when the relay does not speak its protocol, and never a reload', () => {
    const [older, ...none] = said('extension');
    assert.match(
      older ?? '',
      /^tabrika: Tabrika in Brave .*from the store.* older .*works again once the browser has its update/,
    );
    assert.deepEqual(none, []);
    const [newer] = said('tabrika');
    assert.match(newer ?? '', /^tabrika: Tabrika in Brave .*from the store.* newer .*run `tabrika update`/);
    for (const line of [older, newer]) assert.doesNotMatch(line ?? '', /reload|this folder|0\.28\.0/i);
  });

  const chrome = INSTALLABLE.chrome ?? assert.fail('Chrome is known');
  /** An install at 0.30.0 that finds this extension connected: how its wait ends, after how long, and what it said. */
  async function installs(found: Connected) {
    let clock = 0;
    const lines: string[] = [];
    const end = await waitForExtension({
      app: chrome.app,
      version: '0.30.0',
      connected: async () => found,
      say: (line) => lines.push(line),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    return { end, lines, waited: clock };
  }

  it('is taken by `tabrika install` for its protocol, whatever its version', async () => {
    for (const version of ['0.29.0', '0.31.2'])
      assert.deepEqual(await installs({ version, store: {} }), {
        ...{ end: { ready: true, found: { version, store: {} } }, lines: [], waited: 0 },
      });
    // the folder copy is still taken by its version alone
    assert.equal((await installs({ version: '0.29.0' })).end.ready, false);
  });

  const after = { key: 'chrome', version: '0.29.0', blocked: false, several: false, advice: undefined };
  const line = (args: readonly string[]) => `tabrika ${args.join(' ')}`;
  const FOLDER_WORDS = /Load unpacked|Developer mode|This is the only time/;

  it('is said to be the copy `tabrika install` found, and nobody is asked to load the folder copy beside it', () => {
    const found: Connected = { version: '0.29.0', store: {} };
    for (const store of [true, false])
      assert.equal(beforeWait(chrome.app, found, { version: '0.30.0', store }), undefined, 'nothing to click');
    const text = installed(chrome, { ...after, line, store: true });
    assert.match(text, /^✓ Tabrika 0\.29\.0 is connected to Google Chrome\. .*from the store.* nothing to load/);
    assert.doesNotMatch(text, FOLDER_WORDS);
    // the folder copy's own words are as they were
    assert.match(
      installed(chrome, { ...after, line, store: false }),
      /^✓ Tabrika 0\.29\.0 is connected to Google Chrome\.\n/,
    );
    assert.equal(installed(chrome, { ...after, line, store: false }), installed(chrome, { ...after, line }));
    const older = beforeWait(chrome.app, { version: '0.28.0' }, { version: '0.30.0', store: true });
    assert.equal(older, 'Google Chrome has Tabrika 0.28.0: it updates itself now.');
    assert.equal(beforeWait(chrome.app, { version: '0.30.0' }, { version: '0.30.0', store: true }), undefined);
  });

  it('is told to wait on a first install, which alone lets it connect, once the store gave it an id', () => {
    const first = (store: boolean) => beforeWait(chrome.app, undefined, { version: '0.30.0', store });
    assert.equal(first(false), undefined, 'no store copy can connect: not a word of it');
    assert.match(first(true) ?? '', /from the store.* click nothing: it connects by itself/);
    // an install in a profile that is named waits for a new one: a store copy there already is named, never waited for
    const beside = beforeWait(chrome.app, undefined, { version: '0.30.0', store: true, beside: ['Chrome (Work)'] });
    assert.match(beside ?? '', /^Tabrika from the store is connected already in Chrome \(Work\): .*needs nothing/);
    assert.ok(beside?.endsWith(`\n${first(true)}`));
    const late = (store?: boolean) =>
      notLoaded(chrome, {
        ...{ windows: false, version: '0.30.0', found: undefined, again: 'tabrika install chrome' },
        ...(store === undefined ? {} : { store }),
      });
    assert.equal(late(false), late());
    assert.doesNotMatch(late(), /store/);
    assert.match(late(true), /Load unpacked[\s\S]*from the store.* load nothing/);
    assert.ok(late(true).endsWith('\n  tabrika install chrome'));
  });

  it("has an id once this code folder's store/id.txt holds one", () => {
    const root = mkdtempSync(join(tmpdir(), 'tabrika-store-'));
    try {
      mkdirSync(join(root, 'extension'));
      mkdirSync(join(root, 'store'));
      copyFileSync(join(import.meta.dirname, '../extension/manifest.json'), join(root, 'extension/manifest.json'));
      assert.equal(storeNamed(root), false, 'no file');
      for (const [text, named] of [
        ['', false],
        ['\n', false],
        ['not an id', false],
        [`${'ab'.repeat(16)}\n`, true],
      ] as const) {
        writeFileSync(join(root, 'store/id.txt'), text);
        assert.equal(storeNamed(root), named, JSON.stringify(text));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops `tabrika install` at once when the relay does not speak it, with the update to wait for', async () => {
    for (const update of ['extension', 'tabrika'] as const) {
      const found = { version: '0.29.0', store: { update } };
      const { end, lines, waited } = await installs(found);
      assert.deepEqual([end, lines, waited], [{ ready: false, found }, [], 0]);
      const text = notLoaded(chrome, { windows: false, version: '0.30.0', found, again: 'tabrika install chrome' });
      assert.match(text, update === 'extension' ? /once the browser has its update/ : /run `tabrika update`/);
      assert.doesNotMatch(text, /round arrow|Load unpacked|reload/i);
      assert.ok(text.endsWith('\n  tabrika install chrome'), text);
    }
  });
});
