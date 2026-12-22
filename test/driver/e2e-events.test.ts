// What the agent's pages log and ask for, end to end, on the rig's real Chrome behind the real relay, run as an agent
// runs `tabrika` (TABRIKA_DRIVER=own): the console and the errors of every tab, of a frame of another site and of a
// page left (AT19); the requests, their bodies, and the sign-in cookies the relay holds back from them; routes that
// hold in another tab and in a frame of another site; and a HAR file with what the pages were sent, its owner's alone.
// The text itself is held to agent-browser's goldens in e2e.test.ts.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Rig, withChrome } from './rig.ts';

describe('what the pages log and ask for, as an agent reads it', withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-events-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  /** An agent's commands: each must end well, and gives what it printed, or its JSON's `data`. */
  const agent = (name: string) => {
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli(args, name, {}, folder);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    const data = async (...args: string[]) => (JSON.parse(await said(...args, '--json')) as { data: unknown }).data;
    return { said, data };
  };

  it("keeps the console and the errors of each page, its frames of another site's included (AT19)", async () => {
    const { said } = agent('drv-log');
    await said('open', `${origin}/logs`);
    await said('eval', "console.log('hi')");
    await said('tab', 'new', `${origin}/frames`);
    await said('wait', '--fn', "performance.getEntriesByType('resource').length >= 2");
    await said('frame', '#far');
    await said('click', '#press');
    const log = await said('console');
    assert.match(log, /^\[log\] one 2 \{three: 3, list: Array\(2\)\} \[4, "five"\] null undefined true$/m);
    assert.match(log, /^\[log\] hi$/m);
    assert.match(log, /^\[log\] inner \?far$/m);
    assert.match(log, /^\[log\] pressed in \?far$/m);
    // the page's error comes a moment after the click that caused it
    await said('tab', 't1');
    await said('click', '#late');
    await said('wait', '100');
    assert.match(await said('errors'), /^✗ TypeError: clicked wrong\n {4}at /);
    await said('console', '--clear');
    assert.equal(await said('console'), '');
    assert.match(await said('errors'), /clicked wrong/);
  });

  it('lists the requests with their bodies, a redirect on its own, and no sign-in cookie (AT19)', async () => {
    const { said, data } = agent('drv-net');
    await said('open', `${origin}/net`);
    await said('eval', "fetch('/api/x?n=1').then((answer) => answer.text())");
    assert.match(
      await said('network', 'requests', '--filter', 'api'),
      /^\[\S+\] GET \S+\/api\/x\?n=1 \(Fetch\) 200\n$/,
    );
    await said('eval', "fetch('/api/moved').then((answer) => answer.text())");
    const { requests } = (await data('network', 'requests', '--type', 'fetch')) as {
      requests: { requestId: string; url: string; status: number }[];
    };
    assert.deepEqual(
      requests.map(({ url, status }) => [url.slice(origin.length), status]),
      [
        ['/api/x?n=1', 200],
        ['/api/moved', 302],
        ['/api/x', 200],
      ],
    );
    const one = (await data('network', 'request', String(requests[0]?.requestId))) as { responseBody: string };
    assert.equal(JSON.parse(one.responseBody).path, '/api/x');

    // the fixture sets a sign-in cookie: neither the answer that sets it nor a request that carries it shows it
    await said('eval', "fetch('/api/cookie').then(() => fetch('/api/x?after')).then((answer) => answer.text())");
    assert.doesNotMatch(JSON.stringify(await data('network', 'requests')), /s3cret/);
    assert.doesNotMatch(JSON.stringify(await data('cookies')), /s3cret/);
    const { cookies } = (await data('cookies')) as { cookies: { name: string; valueWithheld?: boolean }[] };
    assert.equal(cookies.find(({ name }) => name === 'session')?.valueWithheld, true);
  });

  it('routes the requests of each tab, and of a frame of another site, until unroute', async () => {
    const { said } = agent('drv-route');
    await said('open', `${origin}/net`);
    await said('network', 'route', '**/api/x*', '--body', '{"mocked":true}');
    await said('network', 'route', '/api/y', '--abort');
    const asked = (path: string) => `fetch('${path}').then((answer) => answer.text(), (error) => error.name)`;
    await said('tab', 'new', `${origin}/frames`);
    assert.equal(await said('eval', asked('/api/x')), '"{\\"mocked\\":true}"\n');
    assert.equal(await said('eval', asked('/api/y')), '"TypeError"\n');
    await said('wait', '--fn', "performance.getEntriesByType('resource').length >= 2");
    await said('frame', '#far');
    assert.equal(await said('eval', asked('/api/x')), '"{\\"mocked\\":true}"\n');
    await said('network', 'unroute');
    assert.match(await said('eval', asked('/api/x')), /\/api\/x/);
    await said('frame', 'main');
    assert.match(await said('eval', asked('/api/y')), /\/api\/y/);
  });

  it('writes a HAR file of what the pages asked for while it recorded, for its owner alone', async () => {
    const { said } = agent('drv-har');
    await said('open', `${origin}/net`);
    assert.equal(await said('network', 'har', 'start'), '✓ HAR recording started\n');
    await said('open', `${origin}/api/cookie`);
    await said('eval', "fetch('/api/x', { method: 'POST', body: 'sent' }).then((answer) => answer.text())");
    // a folder that is not there: the recording goes on for a path that can be written
    const lost = await rig.cli(['network', 'har', 'stop', 'nowhere/a.har'], 'drv-har', {}, folder);
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, /^✗ Failed to write HAR: No such file or directory/);
    // a file everyone may read, behind a link at that name: the recording takes the name, and leaves the file alone
    const [file, open] = [join(folder, 'pages.har'), join(folder, 'open.txt')];
    writeFileSync(open, 'before', { mode: 0o644 });
    if (process.platform === 'win32') writeFileSync(file, 'before');
    else symlinkSync(open, file);
    const saved = await said('network', 'har', 'stop', 'pages.har');
    assert.match(saved, /^✓ HAR saved to \/\S*\/pages\.har \(2 requests\)\n$/);
    if (process.platform !== 'win32') assert.equal(lstatSync(file).mode & 0o170777, 0o100600);
    assert.equal(readFileSync(open, 'utf8'), 'before');
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /s3cret/);
    const { log } = JSON.parse(text);
    assert.deepEqual(
      log.entries.map((entry: { request: { method: string; url: string }; response: { status: number } }) => [
        entry.request.method,
        entry.request.url.slice(origin.length),
        entry.response.status,
      ]),
      [
        ['GET', '/api/cookie', 200],
        ['POST', '/api/x', 200],
      ],
    );
    const [, post] = log.entries;
    assert.equal(post.request.postData.text, 'sent');
    assert.equal(JSON.parse(post.response.content.text).method, 'POST');
    const again = await rig.cli(['network', 'har', 'stop', 'again.har'], 'drv-har', {}, folder);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /^✗ no_har_recording: /);
    assert.equal(existsSync(join(folder, 'again.har')), false);
  });

  it('reads cookies from a file, and keeps their values out of its errors', async () => {
    const { said } = agent('drv-curl');
    await said('open', `${origin}/form`);
    writeFileSync(join(folder, 'copied.txt'), `curl '${origin}/' -H 'Cookie: one=1; two=2'`);
    await said('cookies', 'set', '--curl', 'copied.txt');
    assert.match(await said('cookies'), /^one=1$/m);
    assert.match(await said('cookies'), /^two=2$/m);
    const wrong = await rig.cli(['cookies', 'set', 'a b;c', 'hidden-value'], 'drv-curl', {}, folder);
    assert.equal(wrong.code, 1);
    assert.doesNotMatch(`${wrong.stdout}${wrong.stderr}`, /hidden-value/);
  });
});
