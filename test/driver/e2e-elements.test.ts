// `tabrika` on its own driver, as an agent runs it, on the rig's real Chrome behind the real relay: a snapshot's refs
// are the same each time on one page (AT9), a form is filled, checked, chosen and sent through them (AT10), and a ref
// that no snapshot gave, one from a page that went elsewhere, and a covered button are refused in agent-browser's
// words (AT11). The texts come from the goldens agent-browser 0.45 printed for the same pages (cases-elements.ts).
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { COMMANDS } from '../../src/driver/commands.ts';
import { readGolden } from './golden.ts';
import { Rig, withChrome } from './rig.ts';

/** What agent-browser printed for a command of a case, by its number in the case. */
function golden(name: string, n: number): { stdout: string; stderr: string } {
  const printed = readGolden(name)?.[n];
  assert.ok(printed !== undefined, `no golden for ${name}: run scripts/driver-golden.ts`);
  return printed;
}

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });

describe('the element commands of tabrika on its own driver', withChrome, () => {
  let rig: Rig;
  let origin: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  it('gives the same refs on the same page, every time (AT9)', async () => {
    const agent = 'el-snap';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    const expected = golden('form-i', 1).stdout;
    assert.match(expected, /- textbox "Email" \[ref=e5\]/);
    assert.match(expected, /- button "Send" \[ref=e3\]/);
    assert.deepEqual(await rig.cli(['snapshot', '-i'], agent), ok(expected));
    assert.deepEqual(await rig.cli(['snapshot', '-i'], agent), ok(expected));
  });

  it('fills, checks, chooses and sends a form through its refs (AT10)', async (t) => {
    const agent = 'el-form';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    assert.equal((await rig.cli(['snapshot', '-i'], agent)).code, 0);
    assert.deepEqual(await rig.cli(['fill', '@e5', 'ana@example.com'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['check', '@e2'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['select', '@e6', 'Pro', '--by', 'label'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['click', '@e3'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['get', 'title'], agent), ok('sent\n'));
    await t.test('and reads them back with get value and is checked', async (read) => {
      if (!Object.hasOwn(COMMANDS, 'get value') || !Object.hasOwn(COMMANDS, 'is')) {
        read.skip('get value and is checked are the read commands, not in the driver yet');
        return;
      }
      assert.deepEqual(await rig.cli(['get', 'value', '@e5'], agent), ok('ana@example.com\n'));
      assert.deepEqual(await rig.cli(['is', 'checked', '@e2'], agent), ok('true\n'));
    });
    assert.deepEqual(await rig.cli(['type', '@e5', 'xy'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['press', 'Backspace'], agent), ok('✓ Done\n'));
    assert.deepEqual(
      await rig.cli(['eval', 'document.querySelector("input").value'], agent),
      ok('"ana@example.comx"\n'),
    );
  });

  it('refuses a ref no snapshot gave, one from a page that went elsewhere, and a covered button (AT11)', async () => {
    const agent = 'el-refs';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    assert.deepEqual(await rig.cli(['click', '@e99'], agent), {
      code: 1,
      stdout: '',
      stderr: '✗ Unknown ref: e99\n',
    });
    assert.equal((await rig.cli(['snapshot', '-i'], agent)).code, 0);
    // the link takes the page to /next by itself
    assert.deepEqual(await rig.cli(['click', '@e4'], agent), ok('✓ Done\n'));
    const stale = await rig.cli(['click', '@e3'], agent);
    assert.equal(stale.code, 1);
    assert.match(stale.stderr, /^✗ Ref @e3 is from a document that is no longer loaded/);

    assert.equal((await rig.cli(['open', `${origin}/covered`], agent)).code, 0);
    const refs = await rig.cli(['snapshot', '-i'], agent);
    assert.match(refs.stdout, /^- button "Go" \[ref=e(\d+)\]\n$/);
    const go = /ref=(e\d+)/.exec(refs.stdout)?.[1] ?? '';
    const covered = await rig.cli(['click', `@${go}`], agent);
    assert.equal(covered.code, 1);
    assert.equal(covered.stderr, golden('covered', 2).stderr.replace('@e1', `@${go}`));
    assert.match(covered.stderr, /is covered by <div#veil> at its click point/);
    assert.deepEqual(await rig.cli(['get', 'title'], agent), ok('Covered\n'));
    // a cover's name, the page's own, is said on one line without the control characters it has
    assert.equal(
      (
        await rig.cli(
          [
            'eval',
            'const veil = document.getElementById("veil"); veil.style.position = "fixed"; veil.style.inset = "0"; veil.id = "ve\\u001b[2J\\nil"; 1',
          ],
          agent,
        )
      ).code,
      0,
    );
    const named = await rig.cli(['click', `@${go}`], agent);
    assert.match(named.stderr, /is covered by <div#ve\[2Jil> at its click point/);
    assert.equal(named.stderr.split('\n').length, 2, named.stderr);
  });

  it("clicks where the element is, whatever the page's scripts say of its box and of what is at a point", async () => {
    const agent = 'el-decoy';
    assert.equal((await rig.cli(['open', `${origin}/decoy`], agent)).code, 0);
    // the page's own world is told the real button stands where the decoy is
    const told = await rig.cli(
      [
        'eval',
        '[document.getElementById("real").getBoundingClientRect().left === document.getElementById("decoy").getBoundingClientRect().left, document.elementFromPoint(document.getElementById("decoy").getBoundingClientRect().left + 5, 15).id]',
      ],
      agent,
    );
    assert.deepEqual(told, ok('[\n  true,\n  "real"\n]\n'));
    assert.deepEqual(await rig.cli(['click', '#real'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['get', 'title'], agent), ok('real\n'));
    assert.deepEqual(await rig.cli(['hover', '#decoy'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['click', '#decoy'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['get', 'title'], agent), ok('decoy\n'));
  });

  it("says of a page what is in it, whatever its scripts put in the place of the browser's own", async () => {
    const agent = 'el-forge';
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli(args, agent);
      return `${code} ${stdout}${stderr}`;
    };
    const asked = [
      ['snapshot'],
      ['snapshot', '-i'],
      ['snapshot', '-s', '#tile'],
      ['read'],
      ['get', 'text', '#tile'],
      ['get', 'html', '#send'],
      ['get', 'attr', '#send', 'id'],
      ['get', 'value', '#email'],
      ['get', 'count', 'button'],
      ['get', 'count', 'xpath=//button'],
      ['is', 'visible', '#gone'],
      ['is', 'enabled', '#off'],
      ['is', 'checked', '#agree'],
      ['find', 'text', 'Tile', 'text'],
      ['find', 'first', 'button', 'text'],
      ['find', 'nth', '-1', 'button', 'text'],
      ['click', '#tile'],
      ['get', 'title'],
      ['find', 'text', 'Send', 'click'],
      ['get', 'title'],
      ['check', '#agree'],
      ['fill', '#email', 'bo@example.com'],
      ['is', 'checked', '#agree'],
      ['get', 'value', '#email'],
    ];
    const answers = async (page: string): Promise<string[]> => {
      assert.equal((await rig.cli(['open', page], agent)).code, 0);
      const all: string[] = [];
      // a ref's number goes on from one page to the next
      for (const args of asked) all.push(`${args.join(' ')}: ${(await said(...args)).replace(/ref=e\d+/g, 'ref')}`);
      return all;
    };
    const honest = await answers(`${origin}/forges?honest`);
    assert.match(honest[0] ?? '', /clickable \[cursor:pointer, onclick\]/);
    assert.deepEqual(honest.slice(-2), ['is checked #agree: 0 true\n', 'get value #email: 0 bo@example.com\n']);
    assert.deepEqual(await answers(`${origin}/forges`), honest);
  });

  it("reads the value a page's own script gives an element that has none", async () => {
    const agent = 'el-kinds';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    const script = `customElements.define('my-field', class extends HTMLElement { get value() { return 'made'; } });
      document.body.append(document.createElement('my-field'));
      document.querySelector('h1').value = 'given'; 1`;
    assert.equal((await rig.cli(['eval', script], agent)).code, 0);
    assert.deepEqual(await rig.cli(['get', 'value', 'my-field'], agent), ok('made\n'));
    assert.deepEqual(await rig.cli(['get', 'value', 'h1'], agent), ok('given\n'));
    assert.deepEqual(await rig.cli(['get', 'value', 'form'], agent), ok('\n'));
  });

  it('fills a field in a shadow root, an open one and a closed one', async () => {
    const agent = 'el-shadow';
    assert.equal((await rig.cli(['open', `${origin}/shadow`], agent)).code, 0);
    const refs = (await rig.cli(['snapshot', '-i'], agent)).stdout;
    const ref = (name: string) => new RegExp(`textbox "${name}" \\[ref=(e\\d+)\\]`).exec(refs)?.[1];
    const [open, closed] = [ref('open field'), ref('closed field')];
    assert.ok(open !== undefined && closed !== undefined, refs);
    assert.deepEqual(await rig.cli(['fill', `@${open}`, 'a'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['fill', `@${closed}`, 'b'], agent), ok('✓ Done\n'));
    assert.deepEqual(await rig.cli(['eval', '[openField.value, closedField.value].join(" ")'], agent), ok('"a b"\n'));
  });
});
