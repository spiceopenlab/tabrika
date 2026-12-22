// Tabrika's own driver on a real Windows (AT18), the way a PC whose Smart App Control blocks agent-browser runs it: the
// tests' rig (the runner's Chrome, headless on a temporary profile, behind the relay's loopback link) and `tabrika` as an
// agent runs it, with TABRIKA_DRIVER=own, through an agent's whole loop (AT8 to AT14): a page opened, its snapshot and
// refs, a form filled and sent, a read and a wait, a screenshot, tabs, back, a dialog the page opens, and done. The
// host's file, which holds the token of its calls, is given to the person alone by the same helper as Tabrika's other
// secret files, and read back with the real icacls. Skipped on any other system.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { othersWhoCanRead } from '../../src/cli/windows.ts';
import { infoPath } from '../../src/driver/info.ts';
import { readGolden } from '../driver/golden.ts';
import { Rig } from '../driver/rig.ts';

const onWindows = { skip: process.platform !== 'win32' ? 'Windows only' : false };

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });

describe("Tabrika's own driver on Windows", onWindows, () => {
  let rig: Rig;
  let folder: string | undefined;
  before(async () => {
    rig = await Rig.start();
    // under the profile folder by its long name, as the rig's home
    folder = mkdtempSync(join(homedir(), 'AppData', 'Local', 'Temp', 'tabrika-shots-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  it('runs an agent’s loop, and keeps its file for the person alone (AT18)', async () => {
    const origin = rig.fixtures.url('');
    const cli = (...args: string[]) => rig.cli(args, 'drv-1', {}, folder);
    // AT8: a page, its title and address
    assert.deepEqual(await cli('open', `${origin}/form`), ok(`✓ Sign up\n  ${origin}/form\n`));
    assert.equal(othersWhoCanRead(infoPath(rig.home, 'tabrika-drv-1')), undefined);
    assert.deepEqual(await cli('get', 'title'), ok('Sign up\n'));

    // AT9 and AT10: the refs agent-browser gives, and a form filled, checked, chosen and sent through them
    const refs = readGolden('form-i')?.[1]?.stdout;
    assert.ok(refs !== undefined, 'the golden of form-i');
    assert.deepEqual(await cli('snapshot', '-i'), ok(refs));
    assert.deepEqual(await cli('fill', '@e5', 'ana@example.com'), ok('✓ Done\n'));
    assert.deepEqual(await cli('check', '@e2'), ok('✓ Done\n'));
    assert.deepEqual(await cli('select', '@e6', 'Pro', '--by', 'label'), ok('✓ Done\n'));
    assert.deepEqual(await cli('click', '@e3'), ok('✓ Done\n'));
    assert.deepEqual(await cli('get', 'title'), ok('sent\n'));
    assert.deepEqual(await cli('eval', 'document.querySelector("input").value'), ok('"ana@example.com"\n'));

    // AT12: a wait and a screenshot, saved from the caller's folder
    assert.deepEqual(await cli('wait', '--text', 'Sign up'), ok('Sign up\n'));
    assert.deepEqual(await cli('screenshot', 'shot.png'), ok('✓ Screenshot saved to shot.png\n'));
    assert.ok(existsSync(join(folder ?? '', 'shot.png')));

    // tabs, and back
    assert.deepEqual(await cli('tab', 'new', `${origin}/next`), ok(`${origin}/next\n`));
    const list = await cli('tab', 'list');
    assert.match(list.stdout, /^ {2}\[t1\] sent - .*\/form \(live\)\r?\n→ \[t2\] .* - .*\/next\r?\n$/);
    assert.deepEqual(await cli('tab', 't1'), ok(`✓ sent\n  ${origin}/form\n`));
    assert.deepEqual(await cli('tab', 'close', 't2'), ok('✓ Tab [t2] closed\n'));
    assert.deepEqual(await cli('open', `${origin}/next`), ok(`✓ Next\n  ${origin}/next\n`));
    assert.deepEqual(await cli('back'), ok(`${origin}/form\n`));

    // AT13: a dialog the page opens on a click ends the click, and waits for the agent's answer
    assert.deepEqual(await cli('open', `${origin}/confirm`), ok(`✓ Confirm\n  ${origin}/confirm\n`));
    const asked = await cli('click', '#ask');
    assert.equal(asked.code, 0, asked.stderr);
    assert.equal(asked.stdout, '✓ Done\n');
    assert.match(asked.stderr, /^⚠ A JavaScript confirm dialog is blocking the page: "Delete it\?"/);
    const held = await cli('dialog', 'status');
    assert.match(held.stdout, /^⚠ JavaScript confirm dialog is open: "Delete it\?"/);
    assert.deepEqual(await cli('dialog', 'accept'), ok('✓ Done\n'));
    assert.deepEqual(await cli('get', 'title'), ok('yes\n'));

    // AT14: done closes the agent's tab and ends its host
    const done = await cli('done');
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /^tabrika: closed your 1 tab\(s\) and ended your session \(tabrika-drv-1\)\r?\n$/);
    assert.deepEqual(rig.hostPids(), []);
  });
});
