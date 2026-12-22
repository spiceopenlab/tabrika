// A page that a dialog holds, end to end, on the rig's real Chrome behind the real relay, run as an agent runs
// `tabrika` (TABRIKA_DRIVER=own): a dialog left open in one tab holds no command of another; and a dialog that was open
// before the driver's host started, which the browser tells of no more, leaves no command without an answer.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { alive, readInfo } from '../../src/driver/info.ts';
import { until } from '../helpers.ts';
import { type Ran, Rig, withChrome } from './rig.ts';

/** How long a command may take here: well over what the driver gives a page that does not answer. */
const MOST_MS = 15_000;

describe('a page that a dialog holds', withChrome, () => {
  let rig: Rig;
  let origin: string;
  before(async () => {
    // the relay readies a tab before the driver has it, and waits this long for a page that does not answer
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000, ownCommandMs: 1000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  const agent = (name: string) => {
    /** A command's answer; one that does not come is an error that names the command. */
    const ran = async (...args: string[]): Promise<Ran> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer to: ${args.join(' ')}`)), MOST_MS);
      });
      try {
        return await Promise.race([rig.cli(args, name), late]);
      } finally {
        clearTimeout(timer);
      }
    };
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await ran(...args);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    /** The host ends as it is, and the next command starts another. */
    const restarted = async () => {
      const host = readInfo(rig.home, `tabrika-${name}`, process.platform === 'win32' ? 'win32' : 'darwin');
      assert.ok(host !== undefined);
      process.kill(host.pid);
      await until(() => !alive(host.pid) || undefined, 'the host to end', 3000);
    };
    return { ran, said, restarted };
  };

  it('holds no command of another tab', async () => {
    const { said, ran } = agent('drv-other');
    await said('open', `${origin}/net`);
    await said('tab', 'new', `${origin}/confirm`);
    assert.match((await ran('click', '#ask')).stderr, /confirm dialog is blocking the page/);
    await said('tab', 't1');
    await said('network', 'har', 'start');
    await said('network', 'route', '**/api/x', '--body', '{"mocked":true}');
    await said('set', 'offline', 'on');
    await said('set', 'offline', 'off');
    await said('set', 'headers', '{"X-Asked":"yes"}');
    assert.match(await said('eval', "fetch('/api/x').then((answer) => answer.text())"), /mocked/);
    // the request of the held page, whose body the browser would give once the dialog is answered
    const { requests } = JSON.parse(await said('network', 'requests', '--filter', 'confirm', '--json')).data;
    assert.match(await said('network', 'request', requests[0].requestId), /\/confirm/);
    // the held tab takes this once it can: neither the command nor the next one waits for it
    await said('tab', 'keep', 'live', 't2');
    assert.match(await said('tab', 't2'), /confirm dialog is open: "Delete it\?"/);
    assert.equal(await said('dialog', 'accept'), '✓ Done\n');
    assert.equal(await said('get', 'title'), 'yes\n');
    // and what was set from the other tab holds in it now
    assert.match(await said('eval', "fetch('/api/x').then((answer) => answer.text())"), /mocked/);
  });

  it('answers each command when the dialog was open before its host started, and leaves the page', async () => {
    const { said, ran, restarted } = agent('drv-before');
    const held = async () => {
      await said('open', `${origin}/confirm`);
      await said('click', '#ask');
      await restarted();
    };
    await held();
    const first = await ran('get', 'text', 'body');
    assert.equal(first.code, 1);
    assert.match(first.stderr, /^✗ ⚠ The page does not answer: a dialog was open in it already/);
    assert.match(await said('dialog', 'status'), /`reload`, `open <url>` and `tab close` leave the page/);
    assert.equal(JSON.parse(await said('dialog', 'status', '--json')).data.hasDialog, true);
    for (const word of ['accept', 'dismiss']) {
      const { code, stderr } = await ran('dialog', word);
      assert.deepEqual([code, /can only be answered in the browser itself/.test(stderr)], [1, true], stderr);
    }
    assert.equal(await said('open', `${origin}/next`), `✓ Next\n  ${origin}/next\n`);
    assert.equal(await said('get', 'title'), 'Next\n');
    assert.equal(await said('dialog', 'status'), '✓ No dialog is currently open\n');

    await held();
    assert.equal(await said('reload'), `${origin}/confirm\n`);
    assert.equal(await said('get', 'title'), 'Confirm\n');

    await held();
    assert.match(await said('dialog', 'status'), /does not answer/);
    assert.equal(await said('close'), '✓ Browser closed\n');
    assert.match(await said('tab', 'close'), /closed$/m);
  });

  it('ends a command that goes to a page which asks as it loads, and says what it asks', async () => {
    const { said, ran } = agent('drv-loads');
    const asks = `${origin}/load-asks`;
    const video = join(rig.home, 'asked.webm');
    for (const args of [
      ['diff', 'url', `${origin}/next`, asks],
      ['diff', 'url', asks, `${origin}/next`],
      ['record', 'start', video, asks],
      ['a11y', asks],
      ['vitals', asks],
    ]) {
      const { code, stdout, stderr } = await ran(...args);
      assert.deepEqual([code, stdout], [1, ''], args.join(' '));
      assert.match(stderr, /confirm dialog .*"Stay on this page\?"/, args.join(' '));
      await said('dialog', 'accept');
      await said('wait', '--load', 'load');
      assert.equal(await said('get', 'title'), 'stayed\n', args.join(' '));
    }
    // nothing goes on behind a recording that never began
    assert.equal(existsSync(video), false);
    assert.match((await ran('record', 'stop')).stderr, /^✗ /);
  });

  it('ends a command whose question makes the page ask, and lets the agent answer', async () => {
    const { said, ran } = agent('drv-getter');
    await said('open', `${origin}/next`);
    await said(
      'eval',
      `customElements.define('my-field', class extends HTMLElement { get value() { return confirm('Read it?'); } });
      document.body.append(document.createElement('my-field'));
      addEventListener('beforeprint', () => confirm('Print it?'), { once: true }); 1`,
    );
    for (const [args, asks] of [
      [['get', 'value', 'my-field'], 'Read it'],
      [['pdf', join(rig.home, 'asked.pdf')], 'Print it'],
    ] as const) {
      const { code, stdout, stderr } = await ran(...args);
      assert.deepEqual([code, stdout], [1, ''], args.join(' '));
      assert.match(stderr, new RegExp(`confirm dialog .*"${asks}\\?"`));
      await said('dialog', 'accept');
      assert.equal(await said('get', 'count', 'my-field'), '1\n');
    }
  });

  it('goes on once the page answers after all', async () => {
    const { said, ran, restarted } = agent('drv-busy');
    await said('open', `${origin}/confirm`);
    // a script that keeps the page busy looks the same from outside, and ends by itself
    await said('eval', 'setTimeout(() => { for (const end = Date.now() + 9000; Date.now() < end; ); }, 300); 1');
    await restarted();
    await new Promise((done) => setTimeout(done, 300));
    assert.match((await ran('get', 'title')).stderr, /does not answer/);
    await until(
      async () => ((await ran('get', 'title')).stdout === 'Confirm\n' ? true : undefined),
      'the page',
      10_000,
    );
  });
});
