// A tab of the person's own beside the agent's, end to end, on the rig's real Chrome behind the real relay, run as an
// agent runs `tabrika` that sees every tab (TABRIKA_TABS=all): what the agent sets in its own tabs (routes, headers,
// the network cut, a HAR recording) never reaches the person's page, its frames, or what they load later, though the
// agent looked at that tab; what it sets in the person's tab, by a command run there, holds in that tab alone, and only
// while the agent is in it; and a dialog there is the person's to answer.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { until } from '../helpers.ts';
import { Rig, withChrome } from './rig.ts';

const ALL = { TABRIKA_TABS: 'all' };

describe("a tab of the person's", withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-person-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  const agent = (name: string) => {
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli(args, name, ALL, folder);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    /** The label of the tab at an address. */
    const labelOf = async (url: string) => {
      const line = (await said('tab', 'list')).split('\n').find((each) => each.includes(` - ${url}`));
      const label = /\[(t\d+)\]/.exec(line ?? '')?.[1];
      assert.ok(label !== undefined, `no tab at ${url}`);
      return label;
    };
    return { said, labelOf };
  };

  /** Runs a script in a page as the person's own browser would, past the relay and the agent. */
  const inPage = async (targetId: string, expression: string): Promise<string> => {
    const { cdp } = rig.chrome;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      const asked = { expression, awaitPromise: true, returnByValue: true };
      const { result } = await cdp.send('Runtime.evaluate', asked, String(sessionId));
      return String((result as { value?: unknown }).value);
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId });
    }
  };
  /** The frame of another site a page's address ends in. */
  const frameAt = (end: string) =>
    until(async () => {
      const { targetInfos } = await rig.chrome.cdp.send('Target.getTargets');
      const frames = targetInfos as { targetId: string; type: string; url: string }[];
      return frames.find(({ type, url }) => type === 'iframe' && url.endsWith(end))?.targetId;
    }, `the frame ${end}`);

  const asks = "fetch('/api/x').then((answer) => answer.text(), (error) => error.name)";

  it('is left as it is by what the agent sets in its own', async () => {
    const { said, labelOf } = agent('drv-mine');
    const page = `${origin}/around?other=${encodeURIComponent('/inner?theirs')}`;
    const person = await rig.bridge.personTab(page);
    const frame = await frameAt('/inner?theirs');
    await said('open', `${origin}/net`);
    const [mine, theirs] = [await labelOf(`${origin}/net`), await labelOf(page)];
    // it only looks: at the tab, and at what is in it
    await said('tab', theirs);
    await said('snapshot', '-i');
    await said('tab', mine);

    await said('network', 'route', '**/api/x', '--body', '{"mocked":true}');
    await said('network', 'har', 'start');
    await said('set', 'headers', '{"X-Asked":"yes"}');
    assert.match(await said('eval', asks), /mocked/);
    for (const target of [person.targetId, frame]) {
      const answer = JSON.parse(await inPage(target, asks)) as { path: string; headers: object };
      assert.deepEqual([answer.path, answer.headers], ['/api/x', {}], target);
    }
    // a frame that comes later is held by no one, and gets none of it either
    await inPage(
      person.targetId,
      "{ const at = document.createElement('iframe'); at.src = document.querySelector('#held').src + '-later'; document.body.append(at); }",
    );
    const later = await frameAt('/inner?theirs-later');
    assert.match(await inPage(later, asks), /"path":"\/api\/x"/);

    await said('set', 'offline', 'on');
    assert.equal(await said('eval', "fetch('/api/y').then(() => 'answered', () => 'cut')"), '"cut"\n');
    for (const target of [person.targetId, frame, later]) assert.match(await inPage(target, asks), /"\/api\/x"/);
    await said('set', 'offline', 'off');
    // not even what would change nothing there was sent to it, and its frames never wait for the driver
    const sent = rig.bridge.received.filter(({ tabId }) => tabId === person.tabId);
    assert.ok(sent.length > 0);
    assert.deepEqual(
      sent.filter(
        ({ method, params }) =>
          /^Fetch\.|^Emulation\.|setExtraHTTPHeaders|emulateNetworkConditions/.test(method) ||
          params.maxTotalBufferSize !== undefined ||
          params.waitForDebuggerOnStart === true,
      ),
      [],
    );

    await said('network', 'har', 'stop', 'mine.har');
    const entries = JSON.parse(readFileSync(join(folder, 'mine.har'), 'utf8')).log.entries;
    const urls = entries.map(({ request }: { request: { url: string } }) => request.url.slice(origin.length));
    assert.deepEqual(urls, ['/api/x', '/api/y']);
    assert.doesNotMatch(await said('network', 'requests'), /inner\?theirs/);
    assert.doesNotMatch(await said('console'), /theirs/);
  });

  it('is changed alone by a command run in it', async () => {
    const { said, labelOf } = agent('drv-there');
    const person = await rig.bridge.personTab(`${origin}/net?there`);
    await said('open', `${origin}/net?own`);
    await said('network', 'route', '**/api/x', '--body', '{"of":"mine"}');
    const [mine, theirs] = [await labelOf(`${origin}/net?own`), await labelOf(`${origin}/net?there`)];
    await said('tab', theirs);
    assert.match(await said('eval', asks), /api\/x/);
    await said('network', 'route', '**/api/x', '--body', '{"of":"theirs"}');
    assert.match(await inPage(person.targetId, asks), /"of":"theirs"/);
    await said('tab', mine);
    assert.match(await said('eval', asks), /of.*mine/);
    // and it holds there no longer than the agent is in it, nor comes back with it
    assert.match(await inPage(person.targetId, asks), /"path":"\/api\/x"/);
    await said('tab', theirs);
    assert.match(await said('eval', asks), /"path.*api\/x/);
    await said('network', 'route', '**/api/x', '--abort');
    assert.equal(await inPage(person.targetId, asks), 'TypeError');
    await said('network', 'unroute');
    assert.match(await inPage(person.targetId, asks), /"path":"\/api\/x"/);
  });

  /** How a page looks to its own scripts, and what its site is sent. Not whether it has the focus: the browser gives it
   * to a page that gets a click or a key, and has no way to take it back. */
  const look = `(async () => JSON.stringify([
    devicePixelRatio, innerWidth, innerHeight, navigator.userAgent, navigator.maxTouchPoints,
    matchMedia('(prefers-reduced-motion: reduce)').matches,
    await ${asks}, document.querySelectorAll('#tabrika-recording-cursor').length,
  ]))()`;

  for (const [how, leave] of [
    ['for another tab', ['tab']],
    ['for good', ['done']],
  ] as const) {
    it(`keeps nothing of what the agent set in it once the agent leaves it ${how}`, async () => {
      const { said, labelOf } = agent(`drv-left-${leave[0]}`);
      const page = `${origin}/net?left-${leave[0]}`;
      const person = await rig.bridge.personTab(page);
      await until(
        async () => ((await inPage(person.targetId, 'document.readyState')) === 'complete' ? true : undefined),
        'the page',
        5000,
      );
      const before = await inPage(person.targetId, look);
      await said('open', `${origin}/net?own-${leave[0]}`);
      const [mine, theirs] = [await labelOf(`${origin}/net?own-${leave[0]}`), await labelOf(page)];
      await said('tab', theirs);
      await said('set', 'device', 'iPhone 16');
      await said('set', 'media', 'reduced-motion');
      await said('set', 'headers', '{"X-Asked":"yes","Authorization":"Bearer t0ken"}');
      await said('network', 'route', '**/api/y', '--body', '{"of":"theirs"}');
      await said('trace', 'start');
      await said('record', 'start', `left-${leave[0]}.webm`, '--cursor');
      await said('mouse', 'move', '50', '50');
      await said('mouse', 'down');
      const during = await inPage(person.targetId, look);
      assert.match(during, /^\[3,980,.*iPhone.*,5,true,.*x-asked.*,1\]$/, during);
      const refused = await rig.cli(['tab', 'keep', 'live', theirs], `drv-left-${leave[0]}`, ALL, folder);
      assert.equal(refused.code, 1);
      assert.match(refused.stderr, /is the person's own/);

      const { code, stderr } = await rig.cli(
        leave[0] === 'tab' ? ['tab', mine] : ['done'],
        `drv-left-${leave[0]}`,
        ALL,
        folder,
      );
      assert.equal(code, 0, stderr);
      // the recording ended with the visit, and the agent is told where it went
      assert.match(stderr, new RegExp(`left-${leave[0]}\\.webm`));
      assert.equal(readFileSync(join(folder, `left-${leave[0]}.webm`)).readUInt32BE(0), 0x1a45dfa3);
      let seen = '';
      await until(
        async () => {
          seen = await inPage(person.targetId, look);
          return seen === before ? true : undefined;
        },
        'the page as it was',
        15_000,
      ).catch((error: Error) => assert.fail(`${error.message}: ${before} before, ${seen} now`));
      assert.match(await inPage(person.targetId, asks.replace('/api/x', '/api/y')), /"path":"\/api\/y"/);
      // nor with the next page it shows
      await inPage(person.targetId, 'location.reload(); 1');
      await until(
        async () => ((await inPage(person.targetId, look).catch(() => '')) === before ? true : undefined),
        'the page as it was',
        15_000,
      );
    });
  }

  it('has its dialogs answered by the person, whether the agent is in it, left it, or is gone', async () => {
    const { said, labelOf } = agent('drv-asked');
    const page = `${origin}/net?asked`;
    const person = await rig.bridge.personTab(page);
    await said('open', `${origin}/net?asker`);
    const [mine, theirs] = [await labelOf(`${origin}/net?asker`), await labelOf(page)];
    const { cdp } = rig.chrome;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: person.targetId, flatten: true });
    const session = String(sessionId);
    await cdp.send('Page.enable', {}, session);
    const seen: string[] = [];
    const stop = cdp.onEvent((event) => {
      if (event.sessionId === session && event.method.startsWith('Page.javascriptDialog')) {
        seen.push(event.method.replace('Page.javascriptDialog', ''));
      }
    });
    /** The page's alert opens, and what became of it a moment after. */
    const alerted = async (then?: () => Promise<void>) => {
      seen.length = 0;
      await inPage(
        person.targetId,
        "setTimeout(() => { alert('Kept'); window.after = (window.after ?? 0) + 1; }, 0); 1",
      );
      await until(() => seen.length > 0 || undefined, 'the alert to open', 3000);
      await then?.();
      await new Promise((done) => setTimeout(done, 700));
      return [...seen];
    };
    const answered = () => cdp.send('Page.handleJavaScriptDialog', { accept: true }, session);
    try {
      await said('tab', theirs);
      const there = await alerted(async () => {
        const held = await rig.cli(['get', 'title'], 'drv-asked', ALL, folder);
        assert.equal(held.code, 1);
        assert.match(held.stderr, /alert dialog/);
      });
      assert.deepEqual(there, ['Opening']);
      // the agent answers it only when it says so, in that tab
      await said('dialog', 'accept');
      assert.equal(await inPage(person.targetId, 'window.after'), '1');
      await said('tab', mine);
      assert.deepEqual(await alerted(), ['Opening']);
      await answered();
      // one that is open as the agent leaves stays open
      await said('tab', theirs);
      const left = await alerted(async () => {
        await said('tab', mine);
      });
      assert.deepEqual(left, ['Opening']);
      await answered();
      await said('done');
      assert.deepEqual(await alerted(), ['Opening']);
      await answered();
      assert.equal(await inPage(person.targetId, 'window.after'), '4');
    } finally {
      stop();
      await cdp.send('Target.detachFromTarget', { sessionId });
    }
  });
});
