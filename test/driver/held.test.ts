// What a command that asks the page several things does when a dialog holds the page, with no browser: a page that asks
// as it loads (basics.ts `pageAt`), and one that asks while it is read (snapshot.ts `readPage`). It says so at once: the
// page answers nothing until the agent does, and the agent's answer is a command that would wait behind this one.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { A11Y } from '../../src/driver/a11y.ts';
import { DIFF } from '../../src/driver/diff.ts';
import { DialogOpen } from '../../src/driver/output.ts';
import { PAGE_CALLS } from '../../src/driver/page-calls.ts';
import { RECORD } from '../../src/driver/record.ts';
import { readPage } from '../../src/driver/snapshot.ts';
import type { Command } from '../../src/driver/types.ts';
import { asks, callOf, sessionOf } from './fake-tab.ts';

/** What comes of it, or that nothing did in a second. */
function outcome(work: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve('no answer'), 1000);
  });
  const ended = work.then(
    () => 'done',
    (error: unknown) => error,
  );
  return Promise.race([ended, late]).finally(() => clearTimeout(timer));
}

describe('a page that asks', () => {
  let folder: string;
  before(() => {
    folder = mkdtempSync(join(tmpdir(), 'tabrika-held-'));
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  it('as it loads ends each command that goes to it for what it says or shows', async () => {
    const commands: [string, Command | undefined, string[]][] = [
      ['diff url', DIFF, ['url', 'http://a.test/', 'http://a.test/b']],
      ['record start', RECORD, ['start', 'x.webm', 'http://a.test/']],
      ['a11y', A11Y, ['http://a.test/']],
      ['vitals', PAGE_CALLS.vitals, ['http://a.test/']],
    ];
    for (const [name, command, words] of commands) {
      // the page is held once it was gone to, and answers nothing from then on
      const { session, tab, sent } = sessionOf(() => new Promise(() => {}));
      const { go } = session.tabs;
      Object.assign(session.tabs, {
        go: async (url: string) => {
          asks(tab, () => {}, 'Stay?');
          return go.call(session.tabs, url);
        },
      });
      const said = await outcome(Promise.resolve(command?.run(callOf(words, {}, folder), session)));
      assert.ok(said instanceof DialogOpen, `${name}: ${said}`);
      assert.match(said.message, /confirm dialog is open: "Stay\?"/);
      assert.deepEqual(sent, [], `${name} asks it nothing`);
    }
    assert.equal(existsSync(join(folder, 'x.webm')), false);
  });

  it('while it is read ends the reading', async () => {
    const { tab } = sessionOf((method, _params, emit) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1', loaderId: 'L1' } } };
      if (method !== 'Accessibility.getFullAXTree') return undefined;
      asks(tab, emit);
      return new Promise(() => {});
    });
    const said = await outcome(readPage(tab));
    assert.ok(said instanceof DialogOpen, String(said));
  });
});
