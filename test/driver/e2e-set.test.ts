// `set`, `cookies` and `storage` end to end, on the rig's real Chrome behind the real relay, run as an agent runs
// `tabrika` (TABRIKA_DRIVER=own): the size and the name the page sees (AT19), in the tabs opened after it too and after
// the relay restarts; and `cookies clear`, which leaves the other sites' cookies in the person's browser. The text
// itself is held to agent-browser's goldens in e2e.test.ts, and signing in to a site is in e2e-sign-in.test.ts.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Rig, withChrome } from './rig.ts';

describe('what an agent sets for its pages', withChrome, () => {
  let rig: Rig;
  let origin: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  const agent =
    (name: string) =>
    async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli(args, name);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };

  it('gives the page the width asked for, and a phone its size and its name (AT19)', async () => {
    const said = agent('drv-set');
    await said('open', `${origin}/locate`);
    assert.equal(await said('set', 'viewport', '390', '844'), '✓ Done\n');
    assert.equal(await said('eval', 'innerWidth'), '390\n');
    assert.equal(await said('set', 'device', 'iPhone 16'), '✓ Done\n');
    await said('reload');
    assert.equal(await said('eval', 'innerWidth'), '393\n');
    assert.match(await said('eval', 'navigator.userAgent'), /iPhone/);
    // as the site is told, not the page alone
    await said('open', `${origin}/locate`);
    await said('set', 'media', 'dark');
    await said('set', 'headers', '{"X-Asked":"yes"}');

    // a tab opened after it has the same, as it loads
    await said('tab', 'new', `${origin}/api/x`);
    assert.match(await said('get', 'text', 'body'), /"x-asked":"yes"/);
    await said('open', `${origin}/locate`);
    const look = "[innerWidth, /iPhone/.test(navigator.userAgent), matchMedia('(prefers-color-scheme: dark)').matches]";
    assert.deepEqual(JSON.parse(await said('eval', look)), [393, true, true]);

    // and so has a tab the relay let go of as it started again
    await rig.restartRelay();
    assert.deepEqual(JSON.parse(await said('eval', look)), [393, true, true]);
    await said('open', `${origin}/api/x`);
    assert.match(await said('get', 'text', 'body'), /"x-asked":"yes"/);
  });

  it('cuts the network and gives it back, in a frame of another site too', async () => {
    const said = agent('drv-cut');
    await said('open', `${origin}/frames`);
    await said('wait', '--fn', "performance.getEntriesByType('resource').length >= 2");
    const asks = "fetch('/api/x').then(() => 'answered', () => 'cut')";
    // the frame is there already, in a process of its own with a network of its own
    await said('frame', '#far');
    assert.equal(await said('eval', asks), '"answered"\n');
    await said('set', 'offline', 'on');
    assert.equal(await said('eval', asks), '"cut"\n');
    await said('frame', 'main');
    assert.equal(await said('eval', asks), '"cut"\n');
    await said('set', 'offline', 'off');
    assert.equal(await said('eval', asks), '"answered"\n');
    await said('frame', '#far');
    assert.equal(await said('eval', asks), '"answered"\n');
  });

  it("clears the page's cookies, never the other sites' of the person's browser", async () => {
    const said = agent('drv-clear');
    const elsewhere = origin.replace('127.0.0.1', 'localhost');
    await said('open', `${elsewhere}/form`);
    await said('cookies', 'set', 'theirs', '1');
    await said('open', `${origin}/form`);
    await said('eval', "fetch('/api/cookie').then((answer) => answer.text())");
    await said('storage', 'local', 'set', 'kept', '1');
    assert.match(await said('cookies'), /plain=1/);
    assert.equal(await said('cookies', 'clear'), '✓ Cookies cleared\n');
    // the page's own sign-in cookie went with the others, though its value was never seen
    assert.equal(await said('cookies'), '');
    assert.equal(await said('storage', 'local'), 'kept: 1\n');
    await said('open', `${elsewhere}/form`);
    assert.equal(await said('cookies'), 'theirs=1\n');
  });

  it('counts no cookie of a site the page only embeds, and clears none', async () => {
    const said = agent('drv-embeds');
    const elsewhere = origin.replace('127.0.0.1', 'localhost');
    await said('open', `${elsewhere}/form`);
    await said('cookies', 'set', 'embedded', '1');
    await said('open', `${origin}/around?other=${encodeURIComponent('/inner')}`);
    await said('wait', '300');
    await said('cookies', 'set', 'mine', '1');
    assert.match(await said('cookies'), /^mine=1$/m);
    assert.doesNotMatch(await said('cookies'), /embedded/);
    await said('cookies', 'clear');
    assert.equal(await said('cookies'), '');
    await said('open', `${elsewhere}/form`);
    assert.match(await said('cookies'), /^embedded=1$/m);
  });
});
