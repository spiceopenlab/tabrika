// `find`, `frame` and the elements of a page's frames end to end, on the rig's real Chrome behind the real relay, run
// as an agent runs `tabrika` (TABRIKA_DRIVER=own): an element by what a person sees of it (AT19); refs, clicks, fills
// and pictures in a frame of the page's own site and in one of another site, which runs in a process of its own,
// when the frame is out of the view or covered too; and a ref of a frame that went to another page. The text itself is
// held to agent-browser's goldens in e2e.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Rig, withChrome } from './rig.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('elements by what a person sees, and in frames', withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-find-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  const agent = (name: string) => {
    const ran = (...args: string[]) => rig.cli(args, name, {}, folder);
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await ran(...args);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    /** Opens the page with frames, each loaded. */
    const frames = async () => {
      await said('open', `${origin}/frames`);
      const ready =
        "performance.getEntriesByType('resource').filter(({ name }) => name.includes('inner')).length === 2";
      await said('wait', '--fn', ready);
      await said('wait', '200');
    };
    return { ran, said, frames };
  };
  /** The ref of the n-th line of a snapshot that says this. */
  const refOf = (snapshot: string, line: RegExp, n = 0): string => {
    const found = snapshot.split('\n').filter((each) => line.test(each))[n];
    const ref = /\[ref=(e\d+)\]|ref=(e\d+)/.exec(found ?? '');
    assert.ok(ref !== null, `no ref ${n} for ${line} in\n${snapshot}`);
    return `@${ref[1] ?? ref[2]}`;
  };

  it('clicks what a text, a role and a name, or a label names, and gives the ref it found (AT19)', async () => {
    const { said, ran } = agent('drv-find');
    await said('open', `${origin}/locate`);
    // the first with this text is hidden: the click says so, and the page is left as it was
    assert.equal(await said('find', 'role', 'button', 'click', '--name', 'Send', '--exact'), '✓ Done\n');
    assert.equal(await said('get', 'title'), 'sent\n');
    const hidden = await ran('find', 'text', 'Send', 'click');
    assert.equal(hidden.code, 1);
    assert.match(hidden.stderr, /^✗ Element 'text=Send' is not visible/);
    assert.equal(await said('eval', "document.querySelectorAll('[data-agent-browser-located]').length"), '0\n');
    const found = JSON.parse(await said('find', 'role', 'textbox', 'fill', '--name', 'city', 'Lyon', '--json'));
    assert.match(found.data.filled, /^@e\d+$/);
    assert.equal(await said('get', 'value', found.data.filled), 'Lyon\n');
  });

  it("finds a text where a person reads it, not in the page's title or its scripts", async () => {
    const { said, ran } = agent('drv-read');
    await said('open', `${origin}/locate`);
    await said(
      'eval',
      `document.head.insertAdjacentHTML('beforeend', '<style>/* Pricing */</style><noscript>Pricing</noscript>');
       document.body.insertAdjacentHTML('afterbegin', '<template><i>Pricing</i></template><script type="x">Pricing</script>');
       document.body.insertAdjacentHTML('beforeend', '<a href="#p" onclick="document.title = &quot;priced&quot;">Pricing</a>');
       document.title = 'Pricing'; 1`,
    );
    assert.equal(await said('find', 'text', 'Pricing', 'click'), '✓ Done\n');
    assert.equal(await said('get', 'title'), 'priced\n');
    assert.equal(await said('find', 'text', 'Pricing', 'click', '--exact'), '✓ Done\n');
    // only the title says it: a person reads it nowhere in the page
    assert.match((await ran('find', 'text', 'priced', 'text')).stderr, /^✗ No element found by text 'priced'/);
  });

  it("acts on a frame's elements by ref and by selector, another site's frame too", async () => {
    const { said, ran, frames } = agent('drv-frames');
    await frames();
    const page = await said('snapshot', '-i');
    for (const n of [0, 1]) {
      const [field, button] = [refOf(page, /textbox "City"/, n), refOf(page, /button "Press"/, n)];
      assert.equal(await said('fill', field, `Town ${n}`), '✓ Done\n');
      assert.equal(await said('get', 'value', field), `Town ${n}\n`);
      assert.equal(await said('click', button), '✓ Done\n');
      assert.equal(await said('get', 'text', button), 'Pressed\n');
    }
    // the page around them is what the commands act in still
    assert.equal(await said('click', '#out'), '✓ Done\n');
    assert.equal(await said('get', 'title'), 'out\n');

    await said('frame', '#far');
    assert.equal(await said('get', 'value', '#city'), 'Town 1\n');
    assert.equal(await said('find', 'label', 'City', 'fill', 'Nice'), '✓ Done\n');
    assert.equal(await said('get', 'value', '#city'), 'Nice\n');
    const wrong = await ran('click', '#out');
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /^✗ Element not found in the selected frame: #out\./);
    // a snapshot of the frame alone, and a picture of an element in it
    const inside = await said('snapshot', '-i', '-s', 'label');
    assert.match(inside, /textbox "City"/);
    assert.doesNotMatch(inside, /Out|Press/);
    await said('screenshot', '#name', 'name.png');
    const png = readFileSync(join(folder, 'name.png'));
    assert.ok(png.readUInt32BE(16) > 100 && png.readUInt32BE(16) < 800, `${png.readUInt32BE(16)} wide`);
  });

  it('brings a frame out of the view into it, and says what covers it', async () => {
    const { said, ran, frames } = agent('drv-far');
    await said('set', 'viewport', '500', '150');
    await frames();
    const button = refOf(await said('snapshot', '-i'), /button "Press"/, 1);
    assert.equal(
      await said('eval', "document.querySelector('#far').getBoundingClientRect().top > innerHeight"),
      'true\n',
    );
    assert.equal(await said('click', button), '✓ Done\n');
    assert.equal(await said('get', 'text', button), 'Pressed\n');
    await said(
      'eval',
      "document.body.insertAdjacentHTML('beforeend', '<div id=veil style=\"position:fixed;inset:0;z-index:9\"></div>'); 1",
    );
    const covered = await ran('click', button);
    assert.equal(covered.code, 1);
    assert.match(covered.stderr, /covered by .*div#veil/);
  });

  it('leaves a ref of a frame alone once the frame shows another page', async () => {
    const { said, ran, frames } = agent('drv-gone');
    await frames();
    const page = await said('snapshot', '-i');
    const [near, out] = [refOf(page, /button "Press"/), refOf(page, /button "Out"/)];
    await said(
      'eval',
      "new Promise((done) => { const at = document.querySelector('#near'); at.onload = () => done(1); at.src = '/form'; })",
    );
    const gone = await ran('click', near);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /^✗ .*snapshot/);
    assert.equal(await said('click', out), '✓ Done\n');
    // a command meant for a chosen frame that went is not run in the page instead
    await said('frame', '#near');
    await said('eval', "setTimeout(() => parent.document.querySelector('#near').remove(), 0); 1");
    await sleep(200);
    const lost = await ran('click', 'button');
    assert.equal(lost.code, 1);
    assert.match(lost.stderr, /^✗ The selected frame is not in the page any more/);
    await said('frame', 'main');
    assert.equal(await said('get', 'text', 'h1'), 'Frames\n');
  });
});
