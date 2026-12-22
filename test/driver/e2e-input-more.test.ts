// The rest of a person's input, end to end: `tabrika` run as an agent runs it, on its own driver and the rig's real
// Chrome. The goldens hold the text (e2e.test.ts); here is what the page heard: a button held from one command to the
// next, a key held with a click, a drag to a target out of the view, and what is refused where agent-browser says Done.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Rig, withChrome } from './rig.ts';

describe("a person's input on Tabrika's own driver", withChrome, () => {
  let rig: Rig;
  let origin: string;
  const said = async (agent: string, ...args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await rig.cli(args, agent);
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
    return stdout;
  };
  const refused = async (agent: string, ...args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await rig.cli(args, agent);
    assert.deepEqual([code, stdout], [1, ''], args.join(' '));
    return stderr;
  };
  const title = async (agent: string) => (await said(agent, 'get', 'title')).trim();

  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 300, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  it("drags what the browser drags, and what a page's own script does", async () => {
    const agent = 'drv-drag';
    await said(agent, 'open', `${origin}/drag`);
    assert.equal(await said(agent, 'drag', '#item', '#zone'), '✓ Done\n');
    assert.match(await title(agent), /^start over drop:carried end$/);
    await said(agent, 'open', `${origin}/drag`);
    await said(agent, 'drag', '#knob', '#slot', '--human');
    assert.match(await title(agent), /^down move up:true$/);
  });

  it('scrolls to a target out of the view with the drag under way', async () => {
    const agent = 'drv-far';
    await said(agent, 'open', `${origin}/drag`);
    await said(agent, 'drag', '#knob', '#far');
    assert.match(await title(agent), /^down move up:/);
    assert.equal(await said(agent, 'eval', 'scrollY > 1000'), 'true\n');
  });

  it('holds a button and a key from one command to the next', async () => {
    const agent = 'drv-held';
    await said(agent, 'open', `${origin}/drag`);
    await said(
      agent,
      'eval',
      "window.heard = []; for (const type of ['mousedown', 'mouseup', 'mousemove', 'click']) addEventListener(type, (event) => heard.push([type, event.buttons, event.shiftKey].join())); 1",
    );
    await said(agent, 'keydown', 'Shift');
    await said(agent, 'mouse', 'move', '450', '250');
    await said(agent, 'mouse', 'down');
    await said(agent, 'mouse', 'move', '460', '260');
    await said(agent, 'mouse', 'up');
    await said(agent, 'keyup', 'Shift');
    await said(agent, 'mouse', 'move', '470', '260');
    assert.deepEqual(JSON.parse(await said(agent, 'eval', 'heard')), [
      'mousemove,0,true',
      'mousedown,1,true',
      'mousemove,1,true',
      'mouseup,0,true',
      'click,0,true',
      'mousemove,0,false',
    ]);
  });

  it('types with real keys, and puts a text in with none', async () => {
    const agent = 'drv-type';
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'focus', 'input');
    await said(agent, 'eval', "window.keys = 0; addEventListener('keydown', () => { keys++; }); 1");
    await said(agent, 'keyboard', 'type', 'ab');
    await said(agent, 'keyboard', 'inserttext', 'cd');
    assert.equal(await said(agent, 'eval', "document.querySelector('input').value + keys"), '"abcd2"\n');
  });

  it('refuses a drag or a tap that cannot happen, where agent-browser says Done', async () => {
    const agent = 'drv-no';
    await said(agent, 'open', `${origin}/controls`);
    assert.match(await refused(agent, 'tap', '#off'), /^✗ .*disabled/);
    assert.match(await refused(agent, 'drag', '#menu', '#hidden'), /^✗ /);
    await said(agent, 'open', `${origin}/files`);
    assert.match(await refused(agent, 'upload', '#one', '/dev/null', '/dev/null'), /^✗ not_multiple: 2 files given/);
  });

  it('outlines an element for a moment, and leaves its style as it was', async () => {
    const agent = 'drv-mark';
    await said(agent, 'open', `${origin}/form`);
    await said(agent, 'highlight', 'button');
    assert.equal(await said(agent, 'eval', "document.querySelector('button').getAnimations().length"), '1\n');
    assert.equal(await said(agent, 'eval', "document.querySelector('button').hasAttribute('style')"), 'false\n');
  });

  it("checks a page by Tabrika's own rules, and says they are its own", async () => {
    const agent = 'drv-a11y';
    await said(agent, 'open', `${origin}/form`);
    const checked = await said(agent, 'a11y');
    assert.match(checked, /^url: .*\/form\nTabrika's own checks, not axe-core: \d+ {2}violations: 2 /);
    assert.match(checked, /^\[moderate\] landmark-one-main: /m);
    assert.match(checked, /^\[moderate\] region: All page content should be contained by landmarks \(3 nodes\)$/m);
    await said(
      agent,
      'eval',
      'document.body.innerHTML = \'<main><h1>A</h1><h3>B</h3><img src=x><p style="color:#aaa">Faint</p><p style="color:#000">Clear</p><button></button><input></main>\'; document.documentElement.lang = \'\'; 1',
    );
    const broken = [...(await said(agent, 'a11y')).matchAll(/^\[\w+\] ([\w-]+):/gm)].map(([, id]) => id).sort();
    assert.deepEqual(broken, ['button-name', 'color-contrast', 'heading-order', 'html-has-lang', 'image-alt', 'label']);
    assert.match(await said(agent, 'a11y', '--tags', 'wcag2aa'), /\[serious\] color-contrast: .*\(1 node\)/);
  });

  it("says the address a page's own router went to, and does not wait long for one that stays", async () => {
    const agent = 'drv-route';
    await said(agent, 'open', `${origin}/form`);
    const slow = "next = { router: { push: (to) => setTimeout(() => history.pushState(null, '', to), 200) } }; 1";
    await said(agent, 'eval', `window.${slow}`);
    assert.equal(await said(agent, 'pushstate', '/away'), `${origin}/away\n`);
    await said(agent, 'eval', 'window.next = { router: { push() {} } }; 1');
    const from = performance.now();
    assert.equal(await said(agent, 'pushstate', '/never'), `${origin}/away\n`);
    assert.ok(performance.now() - from < 5000, 'the wait is by the clock, not by the timers of the page');
  });

  it('takes a new tab to a page of the web alone, wherever the link leads', async () => {
    const agent = 'drv-link';
    await said(agent, 'open', `${origin}/hostile`);
    const kinds = { '#file': 'file', '#settings': 'chrome' };
    for (const [target, kind] of Object.entries(kinds)) {
      assert.equal(
        await refused(agent, 'click', target, '--new-tab'),
        `✗ Element '${target}' links to a ${kind}: address. --new-tab only opens http and https ones.\n`,
      );
    }
    assert.equal((await said(agent, 'tab')).trim().split('\n').length, 1, 'no tab was opened for them');
    assert.equal(await said(agent, 'click', '#page', '--new-tab'), `${origin}/next\n`);
  });

  it("says a page's checks and boxes as the page cannot forge them", async () => {
    const agent = 'drv-forge';
    await said(agent, 'open', `${origin}/hostile`);
    const { stdout } = await rig.cli(['a11y'], agent);
    assert.match(stdout, /image-alt/, 'the checks run where the page has replaced nothing');
    const box = (await said(agent, 'get', 'box', 'h1')).split('\n');
    assert.deepEqual([box.length, box.at(-1)], [5, ''], 'four lines, none of the page');
  });

  it("gives a page's timings", async () => {
    const agent = 'drv-vitals';
    const vitals = await said(agent, 'vitals', `${origin}/form`);
    assert.match(
      vitals,
      /^url: .*\/form\nttfb: [\d.]+ms {2}fcp: [\d.]+ms {2}lcp: [\d.]+ms {2}cls: 0 {2}inp: -\nlcp: element: \w+\n$/,
    );
  });
});
