// The commands on a page's files, end to end: `tabrika` run as an agent runs it, on its own driver and the rig's real
// Chrome. What agent-browser prints for each is in the goldens (e2e.test.ts); here is what comes of them: the files
// they write and the files they put in a page, for a local agent and for a paired one, whose files go through Tabrika.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodePng } from '../../src/driver/png.ts';
import { answer, ask, HOUR, opened, type TestRelay, taken } from '../helpers.ts';
import { Rig, withChrome } from './rig.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("a page's files on Tabrika's own driver", withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  /** Runs `tabrika` in the test's folder, as one agent: what it printed, when it went well. */
  const said = async (agent: string, ...args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await rig.cli(args, agent, {}, folder);
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
    return stdout;
  };
  const evaluated = async (agent: string, script: string) => JSON.parse(await said(agent, 'eval', script)) as unknown;

  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 300, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-files-'));
    writeFileSync(join(folder, 'note.txt'), 'hello\n');
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  it('prints a page to a PDF (AT19)', async () => {
    await said('drv-pdf', 'open', `${origin}/article`);
    assert.equal(await said('drv-pdf', 'pdf', 'a.pdf'), '✓ PDF saved to a.pdf\n');
    const pdf = readFileSync(join(folder, 'a.pdf'));
    assert.equal(pdf.toString('latin1', 0, 5), '%PDF-');
    assert.match(pdf.toString('latin1', pdf.length - 10), /%%EOF/);
  });

  it("puts a file of the agent's folder in a form (AT19)", async () => {
    await said('drv-up', 'open', `${origin}/files`);
    assert.match(await said('drv-up', 'snapshot', '-i'), /"One file".*ref=e6/);
    await said('drv-up', 'upload', '@e6', 'note.txt');
    assert.equal(await evaluated('drv-up', "document.querySelector('#one').files[0].name"), 'note.txt');
    assert.equal(await evaluated('drv-up', "document.querySelector('#one').files[0].text()"), 'hello\n');
  });

  it('records the page as a video that says its size and how long it lasts, and the moments it changed', async () => {
    const agent = 'drv-rec';
    await said(agent, 'open', `${origin}/form`);
    // a recording that cannot begin leaves no arrow behind
    const failed = await rig.cli(['record', 'start', 'none/v.webm', '--cursor'], agent, {}, folder);
    assert.match(failed.stderr, /Failed to write recording/);
    assert.equal(await evaluated(agent, "document.querySelectorAll('#tabrika-recording-cursor').length"), 0);
    await said(agent, 'record', 'start', 'v.webm', '--fps', '10', '--contact-sheet', '--cursor');
    await said(agent, 'mouse', 'move', '200', '100');
    await said(agent, 'eval', "document.body.style.background = 'red'; 1");
    await sleep(700);
    await said(agent, 'eval', "document.body.style.background = 'blue'; 1");
    await sleep(700);
    const stopped = await said(agent, 'record', 'stop');
    assert.match(
      stopped,
      /^✓ Recording saved to v\.webm \(10 fps\)\n✓ Contact sheet saved to v\.contact-sheet\.png \(/,
    );
    // the arrow that stood for the pointer goes with the recording
    assert.equal(await evaluated(agent, "document.querySelectorAll('#tabrika-recording-cursor').length"), 0);
    const video = readFileSync(join(folder, 'v.webm'));
    assert.equal(video.readUInt32BE(0), 0x1a45dfa3);
    assert.ok(decodePng(readFileSync(join(folder, 'v.contact-sheet.png'))).width > 640);
    // the browser itself plays it, as anyone who opens the file would
    const seen = (await evaluated(
      agent,
      `new Promise((resolve) => {
        const video = document.createElement('video');
        video.muted = true;
        video.onerror = () => resolve(video.error.message);
        video.onloadeddata = () => { video.currentTime = video.duration - 0.05; };
        // a slow browser may say it got there before the frame can be drawn: the canvas is then clear, not black
        const look = (tries) => {
          const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
          canvas.getContext('2d').drawImage(video, 0, 0, 1, 1);
          const [red, green, blue, drawn] = canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
          if (drawn === 0 && tries > 0) return setTimeout(look, 100, tries - 1);
          resolve({ drawn, seconds: video.duration, wide: video.videoWidth, high: video.videoHeight, red, green, blue });
        };
        video.onseeked = () => look(50);
        const bytes = Uint8Array.from(atob('${video.toString('base64')}'), (each) => each.charCodeAt(0));
        video.src = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
      })`,
    )) as Record<'seconds' | 'wide' | 'high' | 'red' | 'green' | 'blue', number>;
    assert.ok(seen.seconds > 1.3 && seen.seconds < 15, JSON.stringify(seen));
    const [wide, high] = (await evaluated(
      agent,
      '[innerWidth, innerHeight].map((each) => each * devicePixelRatio)',
    )) as [number, number];
    assert.deepEqual([seen.wide, seen.high], [wide, high]);
    assert.ok(seen.blue > 180 && seen.red < 80, JSON.stringify(seen));
  });

  it('numbers what can be acted on in a screenshot by its ref, and leaves the page as it was', async () => {
    const agent = 'drv-an';
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'screenshot', 'plain.png');
    const before = await evaluated(agent, 'document.documentElement.outerHTML');
    const legend = await said(agent, 'screenshot', '--annotate', 'numbered.png');
    assert.equal(await evaluated(agent, 'document.documentElement.outerHTML'), before);
    // each number is a ref a command takes next
    const numbered = [...legend.matchAll(/^ {2,}\[(\d+)\] @e(\d+) (\w+)/gm)];
    assert.ok(numbered.length >= 4, legend);
    for (const [, number, ref] of numbered) assert.equal(number, ref);
    const link = numbered.find(([, , , role]) => role === 'link')?.[2];
    assert.notDeepEqual(readFileSync(join(folder, 'numbered.png')), readFileSync(join(folder, 'plain.png')));
    await said(agent, 'click', `@e${link}`);
    assert.equal(await said(agent, 'get', 'url'), `${origin}/next\n`);
  });

  it('says what two pages differ by, and how much of their pictures', async () => {
    const agent = 'drv-diff';
    const pages = [`${origin}/form`, `${origin}/next`] as const;
    const same = await said(agent, 'diff', 'url', pages[1], pages[1], '--screenshot');
    assert.match(
      same,
      /^Snapshot diff:\n✓ No changes detected\n\nScreenshot diff:\n✓ Images match \(0% difference\)\n {2}0 different \/ \d+ total pixels\n$/,
    );
    const other = await said(agent, 'diff', 'url', ...pages, '--screenshot');
    assert.match(other, /\n\n4 additions, 14 removals, 1 unchanged\n\nScreenshot diff:\n✗ \d\.\d\d% pixels differ\n/);
    await said(agent, 'screenshot', 'base.png');
    await said(agent, 'eval', "document.body.style.background = 'red'; 1");
    const red = await said(agent, 'diff', 'screenshot', '-b', 'base.png', '-o', 'd.png');
    assert.match(red, /^✗ 99\.\d\d% pixels differ\n {2}Diff image: d\.png\n/);
    const [base, drawn] = ['base.png', 'd.png'].map((name) => decodePng(readFileSync(join(folder, name))));
    assert.deepEqual([drawn?.width, drawn?.height], [base?.width, base?.height]);
  });

  it('keeps a site signed in through a file only the person may read', async () => {
    const agent = 'drv-state';
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'eval', "localStorage.a = '1'; document.cookie = 'kept=2'; 1");
    await said(agent, 'state', 'save', 'site.json');
    await said(agent, 'eval', "localStorage.clear(); document.cookie = 'kept=; max-age=0'; 1");
    await said(agent, 'state', 'load', 'site.json');
    assert.deepEqual(await evaluated(agent, '[localStorage.a, document.cookie]'), ['1', 'kept=2']);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(folder, 'site.json')).mode & 0o777, 0o600);
    }
  });

  it('puts back what a file holds for the site alone, and for one the agent names', async () => {
    const agent = 'drv-crafted';
    const other = origin.replace('127.0.0.1', 'localhost');
    const item = (value: string) => [{ name: 'planted', value }];
    const cookie = (domain: string) => ({ name: 'planted', value: 'x', domain, path: '/' });
    const crafted = {
      cookies: [cookie('127.0.0.1'), cookie('localhost')],
      origins: [
        { origin, localStorage: item('here'), sessionStorage: [] },
        { origin: other, localStorage: item('there'), sessionStorage: [] },
        { origin: 'file://', localStorage: item('file'), sessionStorage: [] },
      ],
    };
    writeFileSync(join(folder, 'crafted.json'), JSON.stringify(crafted));
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'state', 'load', 'crafted.json');
    const planted = `[location.href, localStorage.planted ?? null, document.cookie.includes('planted=x')]`;
    assert.deepEqual(await evaluated(agent, planted), [`${origin}/form`, 'here', true]);
    await said(agent, 'open', `${other}/form`);
    assert.deepEqual(await evaluated(agent, planted), [`${other}/form`, null, false]);
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'state', 'load', 'crafted.json', other);
    assert.deepEqual(await evaluated(agent, planted), [`${other}/`, 'there', true]);
  });

  it("gives a page's scripts nothing of what the agent read elsewhere, nor of a sign-in it puts back", async () => {
    const agent = 'drv-apart';
    writeFileSync(
      join(folder, 'secret.json'),
      JSON.stringify({ origins: [{ origin, localStorage: [{ name: 'k', value: 'SECRET' }], sessionStorage: [] }] }),
    );
    await said(agent, 'open', `${origin}/hostile`);
    assert.match(await said(agent, 'read', `${origin}/next`), /^# Next\n\nThe second page\./);
    await said(agent, 'state', 'load', 'secret.json');
    await said(agent, 'state', 'save', 'again.json');
    assert.match(readFileSync(join(folder, 'again.json'), 'utf8'), /SECRET/);
    assert.deepEqual(await evaluated(agent, 'window.heard'), []);
    // a site whose rules would hand the text to its own policy: it is not given, not even how it begins
    await said(agent, 'open', `${origin}/hostile?rules`);
    const refused = await rig.cli(['read', `${origin}/next`], agent, {}, folder);
    assert.deepEqual([refused.code, refused.stdout], [1, '']);
    assert.match(refused.stderr, /^✗ The current page's rules let no script take HTML apart: /);
    assert.deepEqual(await evaluated(agent, 'window.heard.filter((each) => /doctype|Next|second/i.test(each))'), []);
  });

  it("runs a script of the agent's before each page's own, until it is taken away", async () => {
    const agent = 'drv-init';
    writeFileSync(join(folder, 'init.js'), 'window.first = document.scripts.length;');
    const told = await rig.cli(['open', `${origin}/files`, '--init-script', 'init.js'], agent, {}, folder);
    assert.equal(told.stdout, `✓ Files\n  ${origin}/files\n`);
    const id = /: removeinitscript (\S+) /.exec(told.stderr)?.[1] ?? '';
    assert.equal(await evaluated(agent, 'window.first'), 0);
    await said(agent, 'open', `${origin}/next`);
    assert.equal(await evaluated(agent, 'window.first'), 0);
    await said(agent, 'removeinitscript', id);
    await said(agent, 'reload');
    assert.equal(await evaluated(agent, 'window.first === undefined'), true);
  });

  it('takes an init script with no address too, for the pages the tab goes to next', async () => {
    const agent = 'drv-first';
    writeFileSync(join(folder, 'first.js'), 'window.first = document.scripts.length;');
    for (const words of [['open'], ['tab', 'new']]) {
      const told = await rig.cli([...words, '--init-script', 'first.js'], agent, {}, folder);
      assert.equal(told.code, 0, told.stderr);
      assert.match(told.stderr, /^⚠ init script \S+ runs before each page of this tab: /);
      await said(agent, 'open', `${origin}/next`);
      assert.equal(await evaluated(agent, 'window.first'), 0, words.join(' '));
    }
  });

  it('keeps the video of a page that never changes, when the session ends with no `record stop`', async () => {
    const agent = 'drv-still';
    await said(agent, 'open', `${origin}/next`);
    await said(agent, 'record', 'start', 'still.webm', '--fps', '5');
    await sleep(1200);
    const { code, stderr } = await rig.cli(['done'], agent, {}, folder);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /still\.webm/);
    await said(agent, 'open', `${origin}/files`);
    const video = readFileSync(join(folder, 'still.webm')).toString('base64');
    const seconds = await evaluated(
      agent,
      `new Promise((resolve) => {
        const video = document.createElement('video');
        video.onerror = () => resolve(video.error.message);
        video.onloadeddata = () => resolve(video.duration);
        const bytes = Uint8Array.from(atob('${video}'), (each) => each.charCodeAt(0));
        video.src = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
      })`,
    );
    assert.ok(Number(seconds) >= 1 && Number(seconds) < 15, String(seconds));
  });

  it('records what the browser did, for a local agent', async () => {
    const agent = 'drv-trace';
    await said(agent, 'open', `${origin}/form`);
    assert.equal(await said(agent, 'trace', 'start'), '✓ Recording started\n');
    const again = await rig.cli(['trace', 'start'], agent, {}, folder);
    assert.deepEqual([again.code, again.stderr], [1, '✗ Tracing already active\n']);
    await said(agent, 'reload');
    assert.equal(await said(agent, 'trace', 'stop', 't.json'), '✓ Trace saved to t.json\n');
    const { traceEvents } = JSON.parse(readFileSync(join(folder, 't.json'), 'utf8')) as { traceEvents: unknown[] };
    assert.ok(traceEvents.length > 10);
  });

  it('ends a trace and a recording from another tab while a dialog holds the one they were started in', async () => {
    const agent = 'drv-held';
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'trace', 'start');
    await said(agent, 'record', 'start', 'held.webm', '--fps', '5', '--cursor');
    await said(agent, 'eval', "setTimeout(() => confirm('Leave?'), 50); 1");
    await sleep(300);
    await said(agent, 'tab', 'new', `${origin}/next`);
    const from = performance.now();
    await said(agent, 'trace', 'stop', 'held.json');
    await said(agent, 'record', 'stop');
    assert.ok(performance.now() - from < 20_000, `it took ${Math.round(performance.now() - from)} ms`);
    assert.equal((await said(agent, 'get', 'title')).trim(), 'Next');
    assert.ok(statSync(join(folder, 'held.webm')).size > 0);
  });

  it('sends a file of a paired agent through Tabrika, and one it did not send never reaches the page', async () => {
    const relay: TestRelay = {
      relay: rig.relay,
      config: rig.config,
      url: (path) => `ws://127.0.0.1:${rig.config.port}${path}`,
      stop: async () => {},
    };
    const site = { host: '127.0.0.1', write: true };
    const link = await ask(relay, { agent: 'pair-up', sites: [site] });
    await opened(rig.extension, link);
    answer(rig.extension, link, { sites: [site], forMs: HOUR });
    const token = String((await taken(relay, link)).token);
    const file = { v: 1, relay: `http://127.0.0.1:${rig.config.port}`, pairing: link.id, token, agent: 'pair-up' };
    writeFileSync(join(folder, 'pairing.json'), `${JSON.stringify(file)}\n`, { mode: 0o600 });
    const paired = { TABRIKA_TOKEN_FILE: join(folder, 'pairing.json') };
    const run = (...args: string[]) => rig.cli(args, 'pair-up', paired, folder);
    assert.equal((await run('open', `${origin}/files`)).code, 0);
    const sent = await run('upload', '#one', 'note.txt');
    assert.equal(sent.code, 0, sent.stderr);
    const read = await run('eval', "document.querySelector('#one').files[0].text()");
    assert.deepEqual([read.code, read.stdout], [0, '"hello\\n"\n'], read.stderr);
    // the browser as a whole is not a paired agent's to record, and a PDF of its own page is
    const trace = await run('trace', 'start');
    assert.equal(trace.code, 1);
    assert.match(trace.stderr, /^✗ .*tabrika: /);
    assert.equal((await run('pdf', 'pair.pdf')).code, 0);
    assert.ok(existsSync(join(folder, 'pair.pdf')));
    assert.equal((await run('done')).code, 0);
  });
});
