// What the commands do in a frame that is not where its page is, end to end, on the rig's real Chrome behind the real
// relay, run as an agent runs `tabrika` (TABRIKA_DRIVER=own): a frame out of the view, scrolled itself, drawn larger or
// turned, in a shadow root, of another site, or in a frame of another site: a click, a drag, a picture of an element and
// the numbers of a picture must all be where the tab shows the element. test/driver/fixtures/around.html holds the page.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { decodePng } from '../../src/driver/png.ts';
import { Rig, withChrome } from './rig.ts';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

describe('a frame away from where its page is', withChrome, () => {
  let rig: Rig;
  let origin: string;
  let folder: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    folder = mkdtempSync(join(tmpdir(), 'tabrika-around-'));
  });
  after(async () => {
    await rig?.stop();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  });

  /** The page that holds another in a frame. */
  const around = (kind: 'same' | 'other', page: string, style = '', shadow = false) =>
    `/around?${kind}=${encodeURIComponent(page)}&style=${encodeURIComponent(style)}${shadow ? '&shadow' : ''}`;

  const agent = (name: string) => {
    const ran = (...args: string[]) => rig.cli(args, name, {}, folder);
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await ran(...args);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    const value = async (script: string) => JSON.parse(await said('eval', script)) as unknown;
    /** The ref of the line of a snapshot that says this, once the frame has loaded. */
    const refOf = async (line: RegExp): Promise<string> => {
      for (let tries = 0; ; tries++) {
        const snapshot = await said('snapshot', '-i');
        const found = snapshot.split('\n').find((each) => line.test(each));
        const ref = /ref=(e\d+)/.exec(found ?? '')?.[1];
        if (ref !== undefined) return `@${ref}`;
        assert.ok(tries < 30, `no ${line} in\n${snapshot}`);
        await new Promise((done) => setTimeout(done, 100));
      }
    };
    return { ran, said, value, refOf };
  };

  it('is clicked where the tab shows it, drawn larger, turned, or in a shadow root', async () => {
    const { said, refOf } = agent('drv-drawn');
    const styles: [string, string, boolean?][] = [
      ['as it is', ''],
      ['larger', 'transform: scale(1.6); transform-origin: 0 0'],
      ['smaller', 'zoom: 0.6'],
      ['a quarter turned', 'transform: rotate(90deg)'],
      ['turned and smaller', 'transform: rotate(-25deg) scale(0.8)'],
      ['in a shadow root', '', true],
    ];
    for (const kind of ['same', 'other'] as const) {
      for (const [what, style, shadow] of styles) {
        await said('open', `${origin}${around(kind, '/inner', style, shadow)}`);
        const button = await refOf(/button "Press"/);
        assert.equal(await said('click', button), '✓ Done\n', `${kind} ${what}`);
        assert.equal(await said('get', 'text', button), 'Pressed\n', `${kind} ${what}`);
      }
    }
  });

  it('is not clicked when it is drawn in perspective, and the error says so', async () => {
    const { ran, said, refOf } = agent('drv-far');
    await said('open', `${origin}${around('same', '/inner', 'transform: perspective(300px) rotateY(50deg)')}`);
    const button = await refOf(/button "Press"/);
    const { code, stderr } = await ran('click', button);
    assert.equal(code, 1);
    assert.match(stderr, /^✗ The page draws the frame around the element in perspective/);
    assert.equal(await said('get', 'text', button), 'Press\n');
  });

  it('is reached in a frame of another process that is in one of another process', async () => {
    const { said, refOf } = agent('drv-nested');
    // the page, a frame of another site in it, and in that one a frame of the page's own site: three processes' views
    await said('open', `${origin}${around('other', around('other', '/inner?deep', 'transform: scale(0.7)'))}`);
    const button = await refOf(/button "Press"/);
    assert.equal(await said('click', button), '✓ Done\n');
    assert.equal(await said('get', 'text', button), 'Pressed\n');
    const city = await refOf(/textbox "City"/);
    await said('fill', city, 'Lyon');
    assert.equal(await said('get', 'value', city), 'Lyon\n');
    assert.match(await said('console'), /^\[log\] pressed in \?deep$/m);
  });

  it('says what covers it, and nothing of the root that holds it', async () => {
    const { ran, said, refOf } = agent('drv-shadow');
    await said('open', `${origin}${around('other', '/inner', '', true)}`);
    const button = await refOf(/button "Press"/);
    await said(
      'eval',
      "document.body.insertAdjacentHTML('beforeend', '<div id=veil style=\"position:fixed;inset:0;z-index:9\"></div>'); 1",
    );
    assert.match((await ran('click', button)).stderr, /is covered by <div#veil>/);
  });

  it('is clicked and hovered in a frame of another site whose page is in the way of the pointer', async () => {
    const { ran, said, value, refOf } = agent('drv-way');
    await said('open', `${origin}${around('other', '/inner')}`);
    const button = await refOf(/button "Press"/);
    await said('frame', '#held');
    // it keeps the pointer's moves from everyone after it, and makes up moves of its own
    await value(`addEventListener('pointermove', (event) => { event.stopImmediatePropagation(); }, true);
      setInterval(() => { dispatchEvent(new PointerEvent('pointermove', { clientX: 1, clientY: 1 })); }, 5);
      document.body.insertAdjacentHTML('beforeend', '<div id=box><iframe srcdoc=in style="width:200px;height:60px"></iframe></div>');
      document.querySelector('#box').addEventListener('mouseenter', () => { document.title = 'over'; }); 1`);
    assert.equal(await said('hover', '#box'), '✓ Done\n');
    assert.equal(await said('get', 'title'), 'Around\n');
    assert.equal(await value('document.title'), 'over');
    assert.equal(await said('click', button), '✓ Done\n');
    assert.equal(await said('get', 'text', '#press'), 'Pressed\n');
    await said('frame', 'main');
    await value("document.body.insertAdjacentHTML('beforeend', '<div style=\"position:fixed;inset:0\"></div>'); 1");
    await said('frame', '#held');
    // hover takes what is over the element, as agent-browser's does; a click does not
    assert.equal((await ran('hover', '#name')).stderr, '');
  });

  it('has its picture whole and sharp on a screen like a phone', async () => {
    const { said, value } = agent('drv-sharp');
    await said('set', 'viewport', '393', '852', '3');
    await said('open', `${origin}/next`);
    await value(`document.body.insertAdjacentHTML('beforeend',
      '<div id=red style="position:absolute;left:20px;top:40px;width:100px;height:50px;background:rgb(200,10,30)"></div>'); 1`);
    await said('screenshot', '#red', 'red.png');
    const { width, height, pixels } = decodePng(readFileSync(join(folder, 'red.png')));
    assert.deepEqual([width, height], [300, 150]);
    for (const [x, y] of [
      [2, 2],
      [297, 147],
    ] as const) {
      const from = (y * width + x) * 4;
      assert.deepEqual([...pixels.subarray(from, from + 3)], [200, 10, 30], `${x},${y}`);
    }
  });

  it('counts and reads in the frame that was chosen', async () => {
    const { said, refOf } = agent('drv-count');
    await said('open', `${origin}${around('other', '/inner')}`);
    await refOf(/button "Press"/);
    assert.equal(await said('get', 'count', 'button'), '0\n');
    await said('frame', '#held');
    assert.equal(await said('get', 'count', 'button'), '1\n');
    assert.equal(await said('get', 'count', '#below'), '0\n');
    await said('frame', 'main');
    assert.equal(await said('get', 'count', '#below'), '1\n');
  });

  for (const kind of ['same', 'other'] as const) {
    const site = kind === 'same' ? "the page's own site" : 'another site';

    it(`has its elements' pictures and numbers where they are, scrolled, in a frame of ${site}`, async () => {
      const { said, value, refOf } = agent(`drv-shot-${kind}`);
      await said('open', `${origin}${around(kind, '/drag', 'width: 300px')}`);
      await refOf(/button "Knob"/);
      await said('scrollintoview', '#held');
      await said('frame', '#held');
      await value("document.querySelector('#knob').style.background = 'rgb(10, 200, 30)'; scrollTo(0, 150); scrollY");
      const inFrame = (await value("document.querySelector('#knob').getBoundingClientRect().toJSON()")) as Box;
      await said('frame', 'main');
      const frame = (await value("document.querySelector('#held').getBoundingClientRect().toJSON()")) as Box;

      const answer = JSON.parse(await said('screenshot', '--annotate', 'all.png', '--json')).data as {
        annotations: { name: string; box: Box }[];
      };
      const boxOf = (name: string) => answer.annotations.find((each) => each.name === name)?.box;
      // its border is 3, its padding 4 and 6
      const expected = { x: frame.x + 9 + inFrame.x, y: frame.y + 7 + inFrame.y, width: 100, height: 100 };
      const near = (box: Box | undefined) =>
        Object.entries(expected).every(([side, at]) => Math.abs((box?.[side as keyof Box] ?? -1000) - at) <= 1);
      assert.ok(near(boxOf('Knob')), `${JSON.stringify(boxOf('Knob'))}, not ${JSON.stringify(expected)}`);
      // what the frame scrolled away, or is too narrow to show, is not in the picture and has no number
      assert.deepEqual([boxOf('Item'), boxOf('Zone'), boxOf('Far')], [undefined, undefined, undefined]);

      await said('screenshot', await refOf(/button "Knob"/), 'knob.png');
      const { width, height, pixels } = decodePng(readFileSync(join(folder, 'knob.png')));
      assert.deepEqual([width, height], [100, 100]);
      const pixel = (x: number, y: number) => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
      for (const [x, y] of [
        [1, 1],
        [98, 1],
        [1, 98],
        [98, 98],
      ] as const) {
        const [red = 0, green = 0, blue = 0] = pixel(x, y);
        assert.ok(red < 60 && green > 150 && blue < 80, `${pixel(x, y)} at ${x},${y}`);
      }
    });

    it(`has a picture of an element as it is drawn, however busy its page is, in a frame of ${site}`, async () => {
      const { said, value, refOf } = agent(`drv-busy-${kind}`);
      await said('open', `${origin}${around(kind, '/drag', 'width: 300px')}`);
      const knob = await refOf(/button "Knob"/);
      await value("window.resized = 0; addEventListener('resize', () => { resized += 1; }); 1");
      await said('frame', '#held');
      // its page draws itself again only now and then
      await value(`document.querySelector('#knob').style.background = 'rgb(10, 200, 30)';
        setInterval(() => { const began = performance.now(); while (performance.now() - began < 120); }, 150);
        1`);
      await said('frame', 'main');
      assert.equal(await value('scrollY'), 0); // the frame is below the view: the first picture scrolls to it
      for (let n = 0; n < 6; n++) {
        await said('screenshot', knob, 'busy.png');
        const { width, height, pixels } = decodePng(readFileSync(join(folder, 'busy.png')));
        assert.deepEqual([width, height], [100, 100]);
        const middle = (50 * width + 5) * 4;
        assert.deepEqual([...pixels.subarray(middle, middle + 3)], [10, 200, 30], `picture ${n + 1}`);
      }
      assert.equal(await value('resized'), 0);
    });

    it(`is dragged in, to a target out of the view too, in a frame of ${site}`, async () => {
      const { said, value, refOf } = agent(`drv-drag-${kind}`);
      const open = async (style: string) => {
        await said('open', `${origin}${around(kind, '/drag', style)}`);
        return {
          knob: await refOf(/button "Knob"/),
          slot: await refOf(/button "Slot"/),
          far: await refOf(/button "Far"/),
        };
      };
      const heard = async () => {
        await said('frame', '#held');
        const title = (await value('document.title')) as string;
        await said('frame', 'main');
        return title;
      };
      const wide = await open('width: 620px');
      await said('drag', wide.knob, wide.slot);
      assert.equal(await heard(), 'down move up:true');
      // as tall as its page: it is the page around the frame that scrolls, with the drag under way
      const tall = await open('width: 620px; height: 3200px');
      await said('drag', tall.knob, tall.far);
      assert.match(await heard(), /^down move up:/);
      assert.equal(await value("document.querySelector('#held').getBoundingClientRect().top < -1500"), true);
    });
  }
});
