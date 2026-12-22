// The commands on what a page offers, with no browser: its tools for agents (src/driver/webmcp.ts), the clipboard
// (clipboard.ts), its scripts (init-scripts.ts), and the lines of the accessibility checks (a11y.ts) and of the page's
// timings (page-calls.ts). An address read without a tab and a site's sign-in in a file are in read-url.test.ts and
// state.test.ts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { auditLines } from '../../src/driver/a11y.ts';
import type { Checked } from '../../src/driver/audit.ts';
import { BASIC_COMMANDS } from '../../src/driver/basics.ts';
import { CLIPBOARD } from '../../src/driver/clipboard.ts';
import { REMOVE_INIT_SCRIPT } from '../../src/driver/init-scripts.ts';
import { MEASURES } from '../../src/driver/measure.ts';
import { oneLine, PageError } from '../../src/driver/output.ts';
import { PAGE_CALLS, vitalsLines } from '../../src/driver/page-calls.ts';
import { endingOf, WEBMCP } from '../../src/driver/webmcp.ts';
import { asks, callOf, OWN_WORLD, sessionOf } from './fake-tab.ts';

let folder: string;
before(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-tools-'));
});
after(() => rmSync(folder, { recursive: true, force: true }));

describe('webmcp', () => {
  const tools = [
    { name: 'wait', description: 'Never ends', frameId: 'F1' },
    { name: 'add', description: 'Adds\u001b[31m an item\nto the list', frameId: 'F1' },
  ];
  /** A page with two tools: `add` answers before the browser says the call's id, `wait` never does. */
  const page = () =>
    sessionOf((method, params, emit) => {
      if (method === 'WebMCP.enable') emit('WebMCP.toolsAdded', { tools });
      if (method === 'Page.getFrameTree')
        return { frameTree: { frame: { id: 'F1', securityOrigin: 'http://a.test' } } };
      if (method !== 'WebMCP.invokeTool') return {};
      if (params.toolName === 'wait') return { invocationId: 'I2' };
      const output = { z: 1, a: params.input };
      emit('WebMCP.toolResponded', { invocationId: 'I1', status: 'Completed', output });
      return { invocationId: 'I1' };
    });

  it("lists the page's tools by name, with nothing in their words that would act", async () => {
    const { stdout } = await WEBMCP.run(callOf(['list']), page().session);
    assert.equal(
      stdout,
      'add [F1]\n  Adds[31m an itemto the list\n  http://a.test\nwait [F1]\n  Never ends\n  http://a.test\n',
    );
    await assert.rejects(WEBMCP.run(callOf(['list', 'x']), page().session), /webmcp_tool_not_found: .* 'x'$/);
    await assert.rejects(WEBMCP.run(callOf(['list', 'add'], { '--frame': 'F9' }), page().session), /in frame 'F9'$/);
  });

  it('calls a tool, and hears an answer that comes before its id', async () => {
    const { session, sent } = page();
    const said = await WEBMCP.run(callOf(['invoke', 'add', '{"name":"tea"}']), session);
    assert.equal(said.stdout, 'I1: completed\n{\n  "a": {\n    "name": "tea"\n  },\n  "z": 1\n}\n');
    assert.deepEqual(sent.find(({ method }) => method === 'WebMCP.invokeTool')?.params, {
      frameId: 'F1',
      input: { name: 'tea' },
      toolName: 'add',
    });
    assert.equal((await WEBMCP.run(callOf(['result', 'I1']), session)).stdout, said.stdout);
  });

  it('calls off a tool that takes too long, and leaves one running that was asked to', async () => {
    const { session, sent } = page();
    const late = await WEBMCP.run(callOf(['invoke', 'wait'], { '--timeout': '10' }), session);
    assert.equal(late.stdout, 'I2: timed_out\nWebMCP invocation timed out\n');
    const { method, params, timeoutMs } = sent.at(-1) ?? {};
    assert.deepEqual([method, params], ['WebMCP.cancelInvocation', { invocationId: 'I2' }]);
    assert.ok(timeoutMs, 'its tab may be held by a dialog: nothing waits on it for good');
    const detached = await WEBMCP.run(callOf(['invoke', 'wait'], { '--detach': true }), session);
    assert.equal(detached.stdout, 'I2: pending\n');
    assert.equal((await WEBMCP.run(callOf(['cancel', 'I2']), session)).stdout, 'I2: canceled\n');
    await assert.rejects(WEBMCP.run(callOf(['result', 'I9']), session), /webmcp_invocation_not_found/);
  });

  it('ends its wait when the tool opens a dialog, and leaves the tool running for the answer', async () => {
    for (const early of [true, false]) {
      const { session, sent, tab } = sessionOf((method, _params, emit) => {
        if (method === 'WebMCP.enable') emit('WebMCP.toolsAdded', { tools });
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
        if (method !== 'WebMCP.invokeTool') return {};
        if (early) asks(tab, emit);
        else setTimeout(() => asks(tab, emit), 20);
        setTimeout(() => {
          Object.assign(tab, { dialog: undefined });
          emit('WebMCP.toolResponded', { invocationId: 'I3', status: 'Completed', output: 'yes' });
        }, 200);
        return { invocationId: 'I3' };
      });
      const held = await WEBMCP.run(callOf(['invoke', 'wait'], { '--timeout': '5000' }), session);
      assert.equal(held.stdout, 'I3: pending\n', String(early));
      assert.match(held.stderr, /waits for a dialog: answer it, then run `webmcp result I3`/);
      assert.equal((await WEBMCP.run(callOf(['result', 'I3']), session)).stdout, held.stdout, 'it still waits');
      await new Promise((done) => setTimeout(done, 250));
      assert.equal((await WEBMCP.run(callOf(['result', 'I3']), session)).stdout, 'I3: completed\n"yes"\n');
      assert.ok(!sent.some(({ method }) => method === 'WebMCP.cancelInvocation'));
    }
  });

  it("forgets a page's tools when the page goes", async () => {
    let told = tools;
    const { session, tab } = sessionOf((method, _params, emit) => {
      if (method === 'WebMCP.enable') emit('WebMCP.toolsAdded', { tools: told });
      if (method === 'Page.navigate') emit('Page.frameNavigated', { frame: { id: 'F1' } });
    });
    assert.match((await WEBMCP.run(callOf(['list']), session)).stdout, /^add /);
    told = [];
    await tab.send('Page.navigate');
    const none = 'No WebMCP tools registered on the current page\n';
    assert.equal((await WEBMCP.run(callOf(['list']), session)).stdout, none);
  });

  it('takes one JSON object, once', async () => {
    const { session } = page();
    const refusal = async (words: string[], flags: Record<string, string | true> = {}) =>
      (await WEBMCP.run(callOf(['invoke', 'add', ...words], flags, folder), session)).stderr.split('\n')[0];
    assert.equal(await refusal(['{']), 'Invalid JSON for WebMCP params');
    assert.equal(await refusal(['[1]']), 'webmcp_invalid_input: WebMCP params must be a JSON object');
    assert.match(String(await refusal(['@no.json'])), /^Unable to read WebMCP params file 'no\.json': No such file/);
    assert.equal(
      await refusal(['{}'], { '--params': '{}' }),
      'WebMCP params given twice; pass them once, as JSON after the tool name or with --params',
    );
    assert.equal(await refusal([], { '--params': '' }), 'Missing arguments for: webmcp invoke --params');
    assert.equal(await refusal([], { '--timeout': 'y' }), "--timeout expects a number in ms, got 'y'");
    writeFileSync(join(folder, 'in.json'), '{"a":1}');
    assert.equal(await refusal(['@in.json']), '');
  });

  it('reads how a call ended', () => {
    assert.deepEqual(endingOf({ status: 'Canceled' }), { status: 'canceled' });
    assert.deepEqual(endingOf({ status: 'Error', errorText: 'no' }), { status: 'failed', error: 'no' });
    assert.deepEqual(
      endingOf({ status: 'Error', errorText: '', exception: { description: 'Error: no luck\n    at x' } }),
      { status: 'failed', error: 'Error: no luck' },
    );
    assert.deepEqual(endingOf({ status: 'Completed', output: null }), { status: 'completed', output: null });
  });
});

describe('clipboard', () => {
  it("asks apart from the page's scripts, with no gesture of the person's pretended, and says a refusal", async () => {
    const { session, sent } = sessionOf((method) => {
      // the page's own world, whose scripts may have replaced what is asked there
      assert.notEqual(method, 'evaluate');
      if (method !== 'Runtime.evaluate') return undefined;
      return { exceptionDetails: { exception: { description: 'NotAllowedError: \u001b[31mdenied\r.\n    at x' } } };
    });
    const refusal = /^Error: Evaluation error: NotAllowedError: \[31mdenied\.$/;
    await assert.rejects(CLIPBOARD.run(callOf([]), session), refusal);
    await assert.rejects(CLIPBOARD.run(callOf(['write', 'one', 'two']), session), refusal);
    const asked = sent.filter(({ method }) => method === 'Runtime.evaluate');
    assert.deepEqual(
      asked.map(({ params }) => [params.expression, params.contextId, params.userGesture === true]),
      [
        ['navigator.clipboard.readText()', OWN_WORLD, false],
        ['navigator.clipboard.writeText("one two")', OWN_WORLD, false],
      ],
    );
    assert.ok(asked[0]?.timeoutMs, 'the browser may ask the person, who may not be there');
  });

  it('gives its text with nothing in it that would act', async () => {
    const { session } = sessionOf((method) =>
      method === 'Runtime.evaluate' ? { result: { value: 'a\tb\r\n\u001b[2Jc' } } : undefined,
    );
    assert.equal((await CLIPBOARD.run(callOf(['read']), session)).stdout, 'a\tb\n[2Jc\n');
  });

  it("presses the keys of the browser's system, with the editing command they stand for", async () => {
    const pressed = async (mac: boolean, word: string) => {
      const { session, sent } = sessionOf((method) =>
        method === 'Runtime.evaluate' ? { result: { value: mac } } : undefined,
      );
      assert.equal((await CLIPBOARD.run(callOf([word]), session)).stdout, '✓ Done\n');
      return sent
        .filter(({ method }) => method.startsWith('Input.'))
        .map(({ params }) => [params.type, params.key, params.modifiers, params.commands]);
    };
    assert.deepEqual(await pressed(true, 'copy'), [
      ['rawKeyDown', 'Meta', 4, undefined],
      ['rawKeyDown', 'c', 4, ['copy']],
      ['keyUp', 'c', 4, undefined],
      ['keyUp', 'Meta', 0, undefined],
    ]);
    assert.deepEqual((await pressed(false, 'paste'))[1], ['rawKeyDown', 'v', 2, ['paste']]);
  });
});

describe("a script before each page's own", () => {
  it('is taken away by the id it was given, and no other script is: others put theirs in the tab too', async () => {
    writeFileSync(join(folder, 'init.js'), 'window.first = 1');
    const { session, sent } = sessionOf((method) =>
      method === 'Page.addScriptToEvaluateOnNewDocument' ? { identifier: '2' } : undefined,
    );
    const added = await BASIC_COMMANDS.open?.run(callOf([], { '--init-script': 'init.js' }, folder), session);
    assert.match(added?.stderr ?? '', /removeinitscript 2 /, 'with no address too');
    const remove = (id: string) => REMOVE_INIT_SCRIPT.run(callOf([id]), session);
    const unknown = /^Error: CDP error \(Page\.removeScriptToEvaluateOnNewDocument\): Script not found$/;
    await assert.rejects(remove('1'), unknown);
    assert.equal((await remove('2')).stdout, '✓ Done\n');
    await assert.rejects(remove('2'), unknown);
    const removed = sent.filter(({ method }) => method === 'Page.removeScriptToEvaluateOnNewDocument');
    assert.deepEqual(
      removed.map(({ params }) => params),
      [{ identifier: '2' }],
    );
  });

  it('runs in a new tab from its first page on, and one that cannot be read opens no tab', async () => {
    writeFileSync(join(folder, 'new.js'), 'window.first = 2');
    const steps: string[] = [];
    const { session } = sessionOf((method, params) => {
      if (method !== 'Page.addScriptToEvaluateOnNewDocument') return undefined;
      steps.push(`script ${params.source}`);
      return { identifier: '4' };
    });
    const { go, opened } = session.tabs;
    Object.assign(session.tabs, {
      opened: () => {
        steps.push('tab');
        return opened.call(session.tabs);
      },
      go: (url: string) => {
        steps.push(`go ${url}`);
        return go.call(session.tabs, url);
      },
    });
    const open = (path: string) =>
      BASIC_COMMANDS.tab?.run(callOf(['new', 'http://a.test/'], { '--init-script': path }, folder), session);
    assert.match((await open('new.js'))?.stderr ?? '', /removeinitscript 4 /);
    assert.deepEqual(steps, ['tab', 'script window.first = 2', 'go http://a.test/']);
    await assert.rejects(async () => open('none.js'), /^Error: Failed to read init script none\.js: /);
    assert.equal(steps.length, 3);
  });
});

describe('what a page says of itself', () => {
  const forged = 'x\u001b[2J\n✓ Done';

  it('writes no line of its own in an error', async () => {
    const { session } = sessionOf((method) => {
      if (method === 'evaluate') throw new PageError(`Error: \u001b[2J\r✓ Done\n    at x`);
    });
    await assert.rejects(
      async () => PAGE_CALLS.pushstate?.run(callOf(['/a']), session),
      (error: Error) => error.message === 'Evaluation error: Error: [2J✓ Done',
    );
  });

  it('writes none in the names of its checks and its styles either', async () => {
    const check: Checked = {
      id: forged,
      impact: forged as string as Checked['impact'],
      help: forged,
      tags: [],
      applied: true,
      violations: [{ target: forged, html: '' }],
      unsettled: [],
    };
    const lines = auditLines(forged, [check]);
    assert.equal(lines.length, 4);
    for (const line of lines) assert.equal(line, oneLine(line));
    // what a page's own script gives in place of the browser's: numbers that are none, a name with a line in it
    const read = async (what: string, value: unknown) => {
      const { session } = sessionOf((method) => {
        if (method === 'Runtime.evaluate') return { result: { objectId: 'O1' } };
        if (method === 'Runtime.callFunctionOn') return { result: { value } };
        return undefined;
      });
      return (await MEASURES[`get ${what}`]?.run(callOf([what, 'p']), session))?.stdout;
    };
    assert.equal(await read('box', { x: forged, y: 1, width: 2 }), 'x:      NaN\ny:      1\nwidth:  2\nheight: NaN\n');
    assert.equal(await read('styles', { [forged]: forged }), 'x[2J✓ Done: x[2J✓ Done\n');
  });
});

describe('what is measured of a page', () => {
  it('is said on one line a check, with the first elements it is about', () => {
    const check = (id: string, count: number, unsettled = 0): Checked => ({
      id,
      impact: 'serious',
      help: 'Help',
      tags: [],
      applied: true,
      violations: Array.from({ length: count }, (_, n) => ({ target: `#a${n}`, html: '' })),
      unsettled: Array.from({ length: unsettled }, (_, n) => ({ target: `#b${n}`, html: '' })),
    });
    assert.deepEqual(auditLines('http://a.test/', [check('one', 7), check('two', 0, 1), check('three', 0)]), [
      'url: http://a.test/',
      "Tabrika's own checks, not axe-core: 3  violations: 1  incomplete: 1  passes: 1",
      '[serious] one: Help (7 nodes)',
      ...[0, 1, 2, 3, 4].map((n) => `  - #a${n}`),
      '  - and 2 more',
      '[incomplete] two: Help (1 node)',
      '  - #b0',
    ]);
  });

  it("says the page's timings as agent-browser does, a dash for one it does not have", () => {
    const lcp = { startTime: 12, size: 10, element: 'form', url: null };
    const page = { url: 'http://a.test/', ttfb: 0.4321, fcp: 12, lcp, cls: { score: 0, entries: [] }, inp: null };
    assert.deepEqual(vitalsLines(page), [
      'url: http://a.test/',
      'ttfb: 0.4ms  fcp: 12ms  lcp: 12ms  cls: 0  inp: -',
      'lcp: element: form',
    ]);
  });
});
