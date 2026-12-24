// A tab of the person's own as the agent works in it and leaves it (src/driver/tabs.ts, leaving.ts), on a made-up browser
// connection: its dialogs are the person's to answer, and each thing the agent's commands set there is taken back
// before the tab is let go. test/driver/e2e-person.test.ts has the pages.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { BasicSession } from '../../src/driver/basics.ts';
import { dispatch } from '../../src/driver/commands.ts';
import { SETUP } from '../../src/driver/page-setup.ts';
import { AgentTabs, NOTHING_SAVED } from '../../src/driver/tabs.ts';
import type { Method, Wire } from '../../src/driver/types.ts';
import { webp } from './webp.ts';

type Params = Record<string, unknown>;
interface Sent {
  method: Method;
  params: Params;
  sessionId: string | undefined;
}

/** A browser with the agent's own tab M and the person's P, which answers what a page that is there answers. */
function browser(answer: (sent: Sent) => unknown = () => undefined) {
  const listeners = new Set<Parameters<Wire['onEvent']>[0]>();
  const sent: Sent[] = [];
  let scripts = 0;
  const tell = (method: string, params: Params, sessionId = 'on P') => {
    for (const listener of [...listeners]) listener({ method, params, sessionId });
  };
  const known = ({ method, params, sessionId }: Sent): unknown => {
    switch (method) {
      case 'Target.getTargets':
        return {
          targetInfos: ['M', 'P'].map((targetId) => ({
            targetId,
            type: 'page',
            url: `https://${targetId}.test/`,
            title: '',
          })),
        };
      case 'Target.attachToTarget':
        return { sessionId: `on ${params.targetId}` };
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: sessionId?.slice(3), loaderId: 'L', url: '', securityOrigin: '' } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 7 };
      case 'Runtime.evaluate':
        return { result: { type: 'object', value: { url: 'https://p.test/', title: '' } } };
      case 'Page.addScriptToEvaluateOnNewDocument':
        return { identifier: String(++scripts) };
      case 'Tracing.end':
        tell('Tracing.tracingComplete', { stream: 'S' });
        return {};
      case 'IO.read':
        return { data: '{"traceEvents":[{}]}', eof: true };
      default:
        return {};
    }
  };
  const wire: Wire = {
    async send(method, params = {}, sessionId) {
      const each = { method, params, sessionId };
      sent.push(each);
      return ((await answer(each)) ?? known(each)) as Record<string, unknown>;
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    next: (method, sessionId) =>
      new Promise((resolve) => {
        const off = wire.onEvent((event) => {
          if (event.method !== method || event.sessionId !== sessionId) return;
          off();
          resolve(event.params);
        });
      }),
  };
  const tabs = new AgentTabs(wire, {
    allTabs: true,
    setup: SETUP,
    saved: { ...NOTHING_SAVED, own: ['M'], labels: { M: 't1', P: 't2' }, next: 3 },
    save: () => {},
  });
  const session = { agent: 'drv-1', wire, tabs, end() {} } as unknown as BasicSession;
  const run = async (cwd: string, ...args: string[]) => {
    const output = await dispatch(args, { session, cwd, env: {} });
    return { ...output, stderr: `${output.stderr}${tabs.told()}` };
  };
  /** What P's page was sent, since `from`. */
  const toP = (from = 0) => sent.slice(from).filter(({ sessionId }) => sessionId === 'on P');
  return {
    sent,
    tell,
    tabs,
    run,
    toP,
    detached: () => sent.filter(({ method }) => method === 'Target.detachFromTarget'),
  };
}

const opens = (type: string) =>
  ['Page.javascriptDialogOpening', { type, message: 'Hello', defaultPrompt: '' }] as const;

describe("a tab of the person's own", () => {
  let folder: string;
  before(() => {
    folder = mkdtempSync(join(tmpdir(), 'tabrika-leaving-'));
    writeFileSync(join(folder, 'first.js'), 'window.first = true;');
  });
  after(() => rmSync(folder, { recursive: true, force: true }));

  it('has each of its dialogs answered by the person, or by a `dialog` command run in it, and by nothing else', async () => {
    for (const type of ['alert', 'beforeunload', 'confirm', 'prompt']) {
      const { run, tell, toP, sent } = browser();
      await run(folder, 'tab', 't2');
      tell(...opens(type));
      await new Promise((done) => setTimeout(done, 20));
      const answers = () => sent.filter(({ method }) => method === 'Page.handleJavaScriptDialog');
      assert.deepEqual(answers(), [], type);
      const { stdout, stderr, status } = await run(folder, 'snapshot');
      assert.match(`${stdout}${stderr}`, new RegExp(`${type} dialog`), type);
      assert.notEqual(status, 0, type);
      await run(folder, 'dialog', 'dismiss');
      assert.deepEqual(
        answers().map(({ params, sessionId }) => [params.accept, sessionId]),
        [[false, 'on P']],
        type,
      );
      tell('Page.javascriptDialogClosed', {});

      // the agent is elsewhere: it no longer hears of them
      await run(folder, 'tab', 't1');
      const from = sent.length;
      tell(...opens(type));
      await new Promise((done) => setTimeout(done, 20));
      assert.deepEqual(toP(from), [], type);
      assert.match((await run(folder, 'dialog', 'status')).stdout, /No dialog/, type);
      // in its own tab an alert and a page's "leave this page?" are answered at once, as agent-browser does
      tell(...opens(type), 'on M');
      const own = answers().filter(({ sessionId }) => sessionId === 'on M');
      assert.equal(own.length, type === 'alert' || type === 'beforeunload' ? 1 : 0, type);
    }
  });

  it('has all that was set in it taken back as the agent goes elsewhere, before it is let go', async () => {
    const set: Record<string, { args: string[][]; back: [string, Params][] }> = {
      'a size': {
        args: [['set', 'viewport', '300', '400']],
        back: [['Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: false }]],
      },
      'a phone': {
        args: [['set', 'device', 'iPhone 15']],
        back: [
          ['Emulation.setDeviceMetricsOverride', { width: 0, height: 0, deviceScaleFactor: 0, mobile: false }],
          ['Emulation.setTouchEmulationEnabled', { enabled: false }],
          ['Emulation.setUserAgentOverride', { userAgent: '' }],
        ],
      },
      'its colours': {
        args: [['set', 'media', 'dark', 'reduced-motion']],
        back: [['Emulation.setEmulatedMedia', { media: '', features: [] }]],
      },
      'the network': {
        args: [['set', 'offline', 'on']],
        back: [
          [
            'Network.emulateNetworkConditions',
            { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
          ],
        ],
      },
      headers: {
        args: [['set', 'headers', '{"X-Asked":"yes"}']],
        back: [['Network.setExtraHTTPHeaders', { headers: {} }]],
      },
      'a sign-in': { args: [['set', 'credentials', 'ana', 'open']], back: [['Fetch.disable', {}]] },
      'a route': { args: [['network', 'route', '**/x', '--abort']], back: [['Fetch.disable', {}]] },
      'a script': {
        args: [['open', '--init-script', 'first.js']],
        back: [['Page.removeScriptToEvaluateOnNewDocument', { identifier: '1' }]],
      },
      'a button and a key': {
        args: [
          ['mouse', 'move', '5', '5'],
          ['mouse', 'down'],
          ['keydown', 'Shift'],
        ],
        back: [
          [
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', x: -1, y: -1, button: 'left', buttons: 0, clickCount: 1 },
          ],
          ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift' }],
        ],
      },
      'nothing at all': { args: [['get', 'url']], back: [] },
    };
    for (const how of ['another tab', 'the end'])
      for (const [what, { args, back }] of Object.entries(set)) {
        const { run, sent, toP, tabs, detached } = browser();
        await run(folder, 'tab', 't2');
        for (const each of args) assert.equal((await run(folder, ...each)).status, 0, `${what}: ${each.join(' ')}`);
        const from = sent.length;
        if (how === 'the end') await tabs.end();
        else await run(folder, 'tab', 't1');
        const told = toP(from).map(({ method, params }) => [method, params]);
        const why = `${what}, ${how}`;
        for (const each of back)
          assert.deepEqual(
            told.filter(([method]) => method === each[0]),
            [each],
            why,
          );
        assert.equal(told.length, back.length, `${why}: ${JSON.stringify(told)}`);
        assert.deepEqual(
          detached().map(({ params }) => params),
          [{ sessionId: 'on P' }],
          why,
        );
        const letGo = sent.findIndex(({ method }) => method === 'Target.detachFromTarget');
        assert.ok(
          sent.slice(letGo).every(({ sessionId }) => sessionId !== 'on P'),
          why,
        );
      }
  });

  it('sets nothing anew when the agent comes back to it', async () => {
    const { run, sent, toP } = browser();
    await run(folder, 'tab', 't2');
    await run(folder, 'set', 'viewport', '300', '400');
    await run(folder, 'network', 'route', '**/x', '--abort');
    await run(folder, 'tab', 't1');
    const from = sent.length;
    await run(folder, 'tab', 't2');
    await run(folder, 'console');
    assert.deepEqual(
      toP(from).filter(({ method }) => /^(Emulation|Fetch)\./.test(method)),
      [],
    );
  });

  it('has its size back only once the pictures the browser still takes of it are done', async () => {
    let done: (() => void) | undefined;
    const { run, tabs, toP } = browser(({ method, sessionId }) =>
      method === 'Page.captureScreenshot' && sessionId === 'on P'
        ? new Promise((resolve) => {
            done = () => resolve({ data: '' });
          })
        : undefined,
    );
    await run(folder, 'tab', 't2');
    await run(folder, 'set', 'device', 'iPhone 16');
    // the command that asked for the picture gave up on it; the browser did not
    const tab = await tabs.current();
    await assert.rejects(tab.send('Page.captureScreenshot', {}, 20), /no answer in 0 s/);
    const sizes = () => toP().filter(({ method }) => method === 'Emulation.setDeviceMetricsOverride').length;
    const left = run(folder, 'tab', 't1');
    await new Promise((later) => setTimeout(later, 50));
    assert.equal(sizes(), 1);
    assert.ok(done !== undefined);
    done();
    await left;
    assert.equal(sizes(), 2);
  });

  it('keeps the size of its view, which the browser would not give back: its page alone is told another', async () => {
    const { run, sent } = browser();
    for (const [tab, kept] of [
      ['t2', true],
      ['t1', undefined],
    ] as const) {
      await run(folder, 'tab', tab);
      const from = sent.length;
      await run(folder, 'set', 'viewport', '300', '400');
      const sizes = sent.slice(from).filter(({ method }) => method === 'Emulation.setDeviceMetricsOverride');
      assert.deepEqual(
        sizes.map(({ params }) => [params.width, params.dontSetVisibleSize]),
        [[300, kept]],
        tab,
      );
    }
  });

  it('has its network followed before the headers of its requests are set, as none would go with them else', async () => {
    const { run, toP } = browser();
    await run(folder, 'tab', 't2');
    await run(folder, 'set', 'headers', '{"X-Asked":"yes"}');
    const methods = toP().map(({ method }) => method);
    const [followed, set] = ['Network.enable', 'Network.setExtraHTTPHeaders'].map((each) =>
      methods.indexOf(each as Method),
    );
    assert.ok(followed !== undefined && set !== undefined && followed >= 0 && followed < set, methods.join());
  });

  it('has the frames and workers with a session of their own told too', async () => {
    const { run, sent, tell } = browser();
    await run(folder, 'tab', 't2');
    const targetInfo = { targetId: 'F', type: 'iframe', url: 'https://f.test/' };
    tell('Target.attachedToTarget', { sessionId: 'in P', targetInfo, waitingForDebugger: false });
    await run(folder, 'set', 'offline', 'on');
    await run(folder, 'network', 'route', '**/x', '--abort');
    const from = sent.length;
    await run(folder, 'tab', 't1');
    const told = sent.slice(from).filter(({ sessionId }) => sessionId === 'in P');
    assert.deepEqual(told.map(({ method, params }) => [method, params.offline ?? null]).sort(), [
      ['Fetch.disable', null],
      ['Network.emulateNetworkConditions', false],
    ]);
  });

  it('ends a recording of it as the agent goes, and leaves one of another tab alone', async () => {
    const data = webp(64, 48, 1).toString('base64');
    for (const [recorded, other] of [
      ['t2', 't1'],
      ['t1', 't2'],
    ] as const) {
      const { run } = browser(({ method }) => (method === 'Page.captureScreenshot' ? { data } : undefined));
      await run(folder, 'tab', recorded);
      const began = await run(folder, 'record', 'start', `${recorded}.webm`);
      assert.equal(began.status, 0, began.stderr);
      const { stderr } = await run(folder, 'tab', other);
      const said = `✓ Recording saved to ${recorded}.webm (30 fps)\n`;
      assert.equal(stderr, recorded === 't2' ? said : '');
      const { status } = await run(folder, 'record', 'stop');
      assert.equal(status === 0, recorded === 't1');
    }
  });

  it('ends a trace that was started in it, and keeps it for a file', async () => {
    const { run } = browser();
    await run(folder, 'tab', 't2');
    assert.equal((await run(folder, 'trace', 'start')).status, 0);
    assert.match((await run(folder, 'tab', 't1')).stderr, /The trace ended with the tab .*trace stop <path>/);
    assert.match((await run(folder, 'trace', 'stop', 'left.json')).stdout, /Trace saved to left\.json/);
  });

  it('is not kept live or frozen, which would hold once the agent is gone', async () => {
    const { run, sent, toP, detached } = browser();
    await run(folder, 'tab', 't1');
    for (const keep of ['live', 'frozen']) {
      const { status, stderr, stdout } = await run(folder, 'tab', 'keep', keep, 't2');
      assert.notEqual(status, 0);
      assert.match(`${stdout}${stderr}`, /Tab \[t2\] is the person's own/);
    }
    assert.deepEqual(toP(), []);
    // the browser's own pace is what it has anyway: the tab is let go after it
    assert.equal((await run(folder, 'tab', 'keep', 'throttled', 't2')).status, 0);
    assert.equal(detached().length, 1);
    // the agent's own tabs are kept as before
    const from = sent.length;
    assert.equal((await run(folder, 'tab', 'keep', 'live', 't1')).status, 0);
    assert.ok(sent.slice(from).some(({ method }) => method === 'Emulation.setFocusEmulationEnabled'));
  });

  it('asks whether to leave its page, which is said at once', async () => {
    const { run, tell } = browser(({ method, sessionId }) =>
      (method === 'Page.navigate' || method === 'Page.reload') && sessionId === 'on P'
        ? new Promise(() => {})
        : undefined,
    );
    await run(folder, 'tab', 't2');
    for (const args of [['open', 'https://q.test/'], ['reload']]) {
      const going = run(folder, ...args);
      await new Promise((done) => setTimeout(done, 20));
      tell(...opens('beforeunload'));
      const { status, stdout, stderr } = await going;
      assert.notEqual(status, 0, args[0]);
      assert.match(`${stdout}${stderr}`, /beforeunload dialog/, args[0]);
      tell('Page.javascriptDialogClosed', {});
    }
  });
});
