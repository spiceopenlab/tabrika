// The read commands of Tabrika's own driver end to end, on the rig's real Chrome behind the real relay, run as an
// agent runs `tabrika` (TABRIKA_DRIVER=own): a wait that ends when the page writes its text and one that times out,
// each in time (AT12); screenshots of the view, the whole page and an element, saved from the caller's folder and
// as wide and high as the page (AT12); and `read` of a page with headings, lists, links and a table, its structure
// as agent-browser prints it. The cases' text itself is held to agent-browser's goldens in e2e.test.ts.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Rig, withChrome } from './rig.ts';

/** The code folder, where the host runs. */
const ROOT = join(import.meta.dirname, '..', '..');

/** A PNG's width and height, from its header. */
function pngSize(file: string): { width: number; height: number } {
  const bytes = readFileSync(file);
  assert.equal(bytes.subarray(1, 4).toString('latin1'), 'PNG', `${file} is a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe("the own driver's read commands, as an agent runs them", withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-shots-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  it('waits for text the page writes late, and gives up at its timeout (AT12)', async () => {
    const agent = 'drv-wait';
    assert.equal((await rig.cli(['open', `${origin}/late`], agent)).code, 0);
    let started = Date.now();
    const loaded = await rig.cli(['wait', '--text', 'Loaded'], agent);
    assert.deepEqual(loaded, { code: 0, stdout: 'Loaded\n', stderr: '' });
    assert.ok(Date.now() - started < 2000, `waited ${Date.now() - started} ms`);

    started = Date.now();
    const never = await rig.cli(['wait', '--text', 'Never', '--timeout', '500'], agent);
    assert.deepEqual(never, { code: 1, stdout: '', stderr: '✗ Wait timed out after 500ms\n' });
    const took = Date.now() - started;
    assert.ok(took >= 500 && took < 1500, `gave up after ${took} ms`);
    assert.equal((await rig.cli(['done'], agent)).code, 0);
  });

  it('saves the view, the whole page and an element from the caller’s folder, as big as each is (AT12)', async () => {
    const agent = 'drv-shot';
    const cli = (...args: string[]) => rig.cli(args, agent, {}, folder);
    assert.equal((await cli('open', `${origin}/tall`)).code, 0);
    const width = Number((await cli('eval', 'innerWidth')).stdout);
    assert.ok(width > 0);

    assert.deepEqual(await cli('screenshot', 'shot.png'), {
      code: 0,
      stdout: '✓ Screenshot saved to shot.png\n',
      stderr: '',
    });
    const view = pngSize(join(folder, 'shot.png'));
    assert.equal(view.width, width, 'as wide as the view');
    assert.ok(view.height < 3000, 'the view only');

    assert.equal((await cli('screenshot', '--full', 'f.png')).stdout, '✓ Screenshot saved to f.png\n');
    assert.ok(pngSize(join(folder, 'f.png')).height >= 3000, 'the whole page');

    // as wide as the element is just before: where the scrollbar takes room (Linux), Chrome lays the page out without
    // it for a while after a capture beyond the view, so the element is 15 px wider then, for agent-browser too
    const tall = Number((await cli('eval', "document.querySelector('#tall').getBoundingClientRect().width")).stdout);
    assert.ok(tall > 0 && tall <= width, `#tall is ${tall} px wide`);
    assert.equal((await cli('screenshot', '#tall', 'el.png')).stdout, '✓ Screenshot saved to el.png\n');
    assert.deepEqual(pngSize(join(folder, 'el.png')), { width: tall, height: 3000 });

    // with no path, a file named by the time in the folder for screenshots
    const shots = join(folder, 'shots');
    const saved = await cli('screenshot', '--screenshot-dir', shots);
    assert.equal(saved.code, 0, saved.stderr);
    const [name] = readdirSync(shots);
    assert.match(name ?? '', /^screenshot-\d+\.png$/);
    assert.equal(saved.stdout, `✓ Screenshot saved to ${join(shots, name ?? '')}\n`);

    const nowhere = await cli('screenshot', 'nodir/x.png');
    assert.deepEqual(nowhere, {
      code: 1,
      stdout: '',
      stderr: '✗ Failed to save screenshot to nodir/x.png: No such file or directory (os error 2)\n',
    });
    assert.ok(!existsSync(join(ROOT, 'shot.png')), 'nothing is saved in the host’s own folder');
    assert.equal((await cli('done')).code, 0);
  });

  it("takes each caller's own wait and screenshot settings, never the host's, and keeps its pictures to the person", async () => {
    const agent = 'drv-env';
    const timeout = (ms: string) => ({ AGENT_BROWSER_DEFAULT_TIMEOUT: ms });
    // the host starts with the first caller's environment
    assert.equal((await rig.cli(['open', `${origin}/late`], agent, timeout('300'))).code, 0);
    assert.deepEqual(await rig.cli(['wait', '--text', 'Never'], agent, timeout('300')), {
      code: 1,
      stdout: '',
      stderr: '✗ Wait timed out after 300ms\n',
    });
    assert.deepEqual(await rig.cli(['wait', '--text', 'Never'], agent, timeout('700')), {
      code: 1,
      stdout: '',
      stderr: '✗ Wait timed out after 700ms\n',
    });
    const shot = (dir: string) => rig.cli(['screenshot'], agent, { AGENT_BROWSER_SCREENSHOT_DIR: dir }, folder);
    const first = join(folder, 'first');
    assert.equal((await shot(first)).code, 0);
    const second = join(folder, 'second', 'shots');
    const saved = await shot(second);
    assert.equal(saved.code, 0, saved.stderr);
    const [name = ''] = readdirSync(second);
    assert.equal(saved.stdout, `✓ Screenshot saved to ${join(second, name)}\n`);
    assert.equal(readdirSync(first).length, 1, 'the first caller’s folder has only its own');
    if (process.platform !== 'win32') {
      for (const made of [join(folder, 'second'), second]) assert.equal(statSync(made).mode & 0o777, 0o700, made);
      assert.equal(statSync(join(second, name)).mode & 0o777, 0o600);
    }
    assert.equal((await rig.cli(['done'], agent)).code, 0);
  });

  it('reads a page as agent-browser prints it: headings, flat list items, plain links and rows', async () => {
    const agent = 'drv-read';
    assert.equal((await rig.cli(['open', `${origin}/article`], agent)).code, 0);
    const read = await rig.cli(['read'], agent);
    assert.equal(read.code, 0, read.stderr);
    const blocks = read.stdout.replace(/\n$/, '').split('\n\n');
    for (const heading of ['# Field notes', '## Lists', '## Table', '### Quoted']) assert.ok(blocks.includes(heading));
    for (const item of ['- Apples', '- Pears', '- Green', '- The form', '- Second']) assert.ok(blocks.includes(item));
    assert.ok(blocks.includes('A short page with strong words, light words and a link.'), 'links and emphasis plain');
    assert.ok(blocks.includes('FruitCount') && blocks.includes('Apples3'), 'a row as its cells');
    assert.ok(blocks.includes('```\nlet x = 1;\nx += 2;\n```'), 'preformatted text fenced');
    assert.ok(!read.stdout.includes('script text'), 'no script');

    const outline = await rig.cli(['read', '--outline'], agent);
    assert.equal(
      outline.stdout,
      `# Outline\n\nSource: ${origin}/article\n\n- Field notes\n  - Lists\n  - Table\n    - Quoted\n`,
    );
    const table = await rig.cli(['read', '--filter', 'table'], agent);
    assert.match(table.stdout, /^## Table\n\nFruitCount\n\nApples3\n\nPears5\n\n### Quoted\n/);
    const url = await rig.cli(['read', `${origin}/next`], agent);
    assert.deepEqual(url, { code: 0, stdout: '# Next\n\nThe second page.\n\nBack to the form\n', stderr: '' });
    assert.equal((await rig.cli(['get', 'url'], agent)).stdout, `${origin}/article\n`, 'the tab stays where it was');
    assert.equal((await rig.cli(['done'], agent)).code, 0);
  });
});
