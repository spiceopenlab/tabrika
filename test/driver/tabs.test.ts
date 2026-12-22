// The agent's tabs on the driver (src/driver/tabs.ts): with TABRIKA_TABS=all the agent sees the person's tabs too, and
// still never takes one of theirs for its own (AT21). After its host ends, a new one goes back to the agent's own
// tab, from the labels it saved, and the person's tab keeps its address.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { alive, readInfo } from '../../src/driver/info.ts';
import { until } from '../helpers.ts';
import { Rig, withChrome } from './rig.ts';

describe("the agent's tabs", withChrome, () => {
  let rig: Rig;
  before(async () => {
    rig = await Rig.start();
  });
  after(() => rig?.stop());

  /** Chrome's own address of each page, by target. */
  const addresses = async (): Promise<Map<string, string>> => {
    const { targetInfos } = await rig.chrome.cdp.send('Target.getTargets');
    return new Map(
      (targetInfos as { targetId: string; type: string; url: string }[])
        .filter(({ type }) => type === 'page')
        .map(({ targetId, url }) => [targetId, url]),
    );
  };

  it("never takes the person's tab, and goes back to its own after its host ends (AT21)", async () => {
    const origin = rig.fixtures.url('');
    const all = { TABRIKA_TABS: 'all' };
    const person = await rig.bridge.personTab(`${origin}/late`);
    await until(
      async () => ((await addresses()).get(person.targetId)?.endsWith('/late') ? true : undefined),
      'the page',
    );

    assert.deepEqual(await rig.cli(['open', `${origin}/form`], 'drv-1', all), {
      code: 0,
      stdout: `✓ Sign up\n  ${origin}/form\n`,
      stderr: '',
    });
    const opened = [...(await addresses())].filter(([, url]) => url === `${origin}/form`);
    assert.equal(opened.length, 1);
    const [mine] = opened[0] ?? [];
    assert.ok(mine !== undefined && mine !== person.targetId);

    const host = readInfo(rig.home, 'tabrika-drv-1', process.platform === 'win32' ? 'win32' : 'darwin');
    assert.ok(host !== undefined);
    process.kill(host.pid);
    await until(() => !alive(host.pid) || undefined, 'the host to end', 3000);

    assert.deepEqual(await rig.cli(['open', `${origin}/next`], 'drv-1', all), {
      code: 0,
      stdout: `✓ Next\n  ${origin}/next\n`,
      stderr: '',
    });
    const now = await addresses();
    assert.equal(now.get(mine), `${origin}/next`);
    assert.equal(now.get(person.targetId), `${origin}/late`);
    const list = await rig.cli(['tab', 'list'], 'drv-1', all);
    assert.equal(list.code, 0);
    assert.match(list.stdout, new RegExp(`^→ \\[t\\d+\\] Next - ${origin}/next`, 'm'));
    assert.match(list.stdout, new RegExp(`^  \\[t\\d+\\] .* - ${origin}/late$`, 'm'));
  });

  it("leaves a person's tab theirs, and as it is, when the agent has no tab of its own", async () => {
    const origin = rig.fixtures.url('');
    const all = { TABRIKA_TABS: 'all' };
    const theirs = `${origin}/late?theirs`;
    const person = await rig.bridge.personTab(theirs);
    await until(async () => ((await addresses()).get(person.targetId) === theirs ? true : undefined), 'the page');
    assert.equal((await rig.cli(['open', `${origin}/form?live`], 'drv-live', all)).code, 0);
    const list = await rig.cli(['tab', 'list'], 'drv-live', all);
    const label = new RegExp(`^  \\[(t\\d+)\\] .* - ${theirs.replace('?', '\\?')}$`, 'm').exec(list.stdout)?.[1];
    assert.ok(label !== undefined, list.stdout);
    // its one tab closed, the agent has no current tab
    assert.equal((await rig.cli(['tab', 'close'], 'drv-live', all)).code, 0);
    for (const mode of ['live', 'frozen']) {
      const { code, stdout, stderr } = await rig.cli(['tab', 'keep', mode, label], 'drv-live', all);
      assert.deepEqual([code, stdout], [1, '']);
      assert.match(stderr, new RegExp(`^✗ Tab \\[${label}\\] is the person's own: `));
    }
    const next = `${origin}/next?live`;
    assert.deepEqual(await rig.cli(['open', next], 'drv-live', all), {
      code: 0,
      stdout: `✓ Next\n  ${next}\n`,
      stderr: '',
    });
    const now = await addresses();
    assert.equal(now.get(person.targetId), theirs);
    const opened = [...now].filter(([, url]) => url === next);
    assert.equal(opened.length, 1);
    assert.notEqual(opened[0]?.[0], person.targetId);
    // and a new host goes on in the agent's own tab, never the person's
    const host = readInfo(rig.home, 'tabrika-drv-live', process.platform === 'win32' ? 'win32' : 'darwin');
    assert.ok(host !== undefined);
    process.kill(host.pid);
    await until(() => !alive(host.pid) || undefined, 'the host to end', 3000);
    assert.deepEqual(await rig.cli(['get', 'url'], 'drv-live', all), { code: 0, stdout: `${next}\n`, stderr: '' });
    assert.equal((await addresses()).get(person.targetId), theirs);
  });
  it('says a title on one plain line, whatever control characters the page put in it', async () => {
    const origin = rig.fixtures.url('');
    const page = `${origin}/next?plain`;
    assert.equal((await rig.cli(['open', page], 'drv-plain')).code, 0);
    // the browser makes a control character of a title a space, and keeps a mark that turns the line's direction
    assert.equal((await rig.cli(['eval', 'document.title = "Ne\\u202ext\\u202e!"; 1'], 'drv-plain')).code, 0);
    assert.match((await rig.cli(['eval', 'document.title'], 'drv-plain')).stdout, /\u202e/);
    const list = await rig.cli(['tab', 'list'], 'drv-plain');
    const label = /^→ \[(t\d+)\] (.*) - (\S*)( \(live\))?$/m.exec(list.stdout);
    assert.deepEqual([label?.[2], label?.[3]], ['Next!', page], list.stdout);
    assert.deepEqual(await rig.cli(['tab', label?.[1] ?? ''], 'drv-plain'), {
      code: 0,
      stdout: `✓ Next!\n  ${page}\n`,
      stderr: '',
    });
  });
});
