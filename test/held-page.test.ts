// A page another extension keeps putting its frame into: how long a command there takes to end, and what it says. The
// CLI's retries (src/cli/resume.ts) run here against the extension's own background and its frame remover
// (extension/page/frames.ts), on a clock the test moves, with a page that takes the debugger off each time the frame is
// back. What the driver prints is what agent-browser 0.45.0 was seen to print there.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { type Context, createContext, runInContext } from 'node:vm';
import { DROPS_BEFORE_GIVING_UP } from '../extension/src/drops.ts';
import { type Result, runResuming } from '../src/cli/resume.ts';
import { FakeEvent } from './fake-chrome.ts';
import { AGENT_TAB, ID, pass, settled, startWorker, type Worker } from './fake-worker.ts';

const TAB = AGENT_TAB.id;
/** The other extension, by its id, and one whose frame came once. */
const OTHER = 'abcdefghijklmnopabcdefghijklmnop';
const ONCE = 'ponmlkjihgfedcbaponmlkjihgfedcba';
/** The frame remover, as the browser runs it in the page. */
const REMOVER = stripTypeScriptTypes(readFileSync(new URL('../extension/page/frames.ts', import.meta.url), 'utf8'));
/** The longest a command may take to end there. */
const LIMIT_MS = 5_000;
/** How often the frame was seen to come back. */
const SEEN_MS = 160;
/** What the browser takes to attach its debugger, a program to start and ask, and the driver to connect again. */
const ATTACH_MS = 20;
const START_MS = 200;
const RECONNECT_MS = 300;
const FRAME = { id: 'MAIN', loaderId: 'L', url: AGENT_TAB.url, securityOrigin: new URL(AGENT_TAB.url).origin };
const NAMED = new RegExp(`tabrika: another extension \\(${OTHER}\\) keeps putting its frame into this page`);
/** What it says next, before the page is given up, and once it is. */
const AGAIN = /Check the page, then try once more in a few seconds.*tell the person which extension it is/;
const LEFT = /leaves the page to it.*close this tab/;

/** How far the clock moves at a time. */
const STEP_MS = 20;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The agent's tab: its page, the frame that comes back, and the debugger, which the browser takes off at each. */
class HeldPage {
  /** What each method takes to answer. */
  readonly takes: Record<string, number> = { 'Runtime.evaluate': 2, 'Page.captureScreenshot': 200 };
  /** Times the browser took the debugger off. */
  drops = 0;
  /** Times the CLI ran the driver. */
  runs = 0;
  worker: Worker | undefined;
  readonly port = { sent: [] as Record<string, unknown>[], onMessage: new FakeEvent(), onDisconnect: new FakeEvent() };
  private on = false;
  private loads = 0;
  private world: Context = {};
  /** The frames of other extensions in the page, and what tells the frame remover of a new one. */
  private frames = new Set<object>();
  private tell: (frame: object) => void = () => {};
  /** The attaches the browser refuses, once the page dropped that often, and whose frame it finds there each time. */
  private refusal: { after: number; times: number; by: string | undefined } = { after: 0, times: 0, by: undefined };
  private readonly running = new Set<(error: Error) => void>();
  private asked = 0;

  readonly answers = {
    'runtime.connectNative': () => ({
      ...this.port,
      postMessage: (message: Record<string, unknown>) => this.port.sent.push(message),
    }),
    'debugger.getTargets': async () => [
      { id: 'MAIN', tabId: TAB, type: 'page', attached: this.on, url: AGENT_TAB.url, title: '' },
    ],
    'debugger.attach': async () => {
      await sleep(ATTACH_MS);
      if (this.refusal.times > 0 && this.drops >= this.refusal.after) {
        this.refusal.times -= 1;
        if (this.refusal.by !== undefined) this.put(this.refusal.by);
        throw new Error('Cannot access a chrome-extension:// URL of different extension');
      }
      this.on = true;
    },
    'debugger.detach': async () => this.leave(),
    'debugger.sendCommand': (_target: unknown, method: string) =>
      new Promise((done, failed) => {
        if (!this.on) throw new Error(`Debugger is not attached to the tab with id: ${TAB}.`);
        this.running.add(failed);
        const answer = method === 'Page.getFrameTree' ? { frameTree: { frame: FRAME } } : {};
        setTimeout(() => {
          this.running.delete(failed);
          done(answer);
        }, this.takes[method] ?? 1);
      }),
    'scripting.executeScript': async ({ func, args = [] }: { func?: unknown; args?: unknown[] }) => {
      // a function goes to the page as its text, and what it gives comes back as a copy
      const source = func === undefined ? REMOVER : `(${String(func)})(...${JSON.stringify(args)})`;
      const result: unknown = JSON.parse(JSON.stringify(runInContext(source, this.world) ?? null));
      return [{ documentId: `DOC-${this.loads}`, result }];
    },
  };

  constructor() {
    this.goes();
  }

  /** The tab goes to another page: a world of its own, with no frame remover yet. */
  goes(): void {
    const frames = new Set<object>();
    class Element {
      src = '';
      remove(): void {
        frames.delete(this);
      }
      querySelectorAll(): object[] {
        return [];
      }
    }
    class HTMLIFrameElement extends Element {}
    this.loads += 1;
    this.frames = frames;
    this.tell = () => {};
    const observed = (tell: (records: object[]) => void): void => {
      this.tell = (frame) => tell([{ type: 'childList', addedNodes: [frame] }]);
    };
    this.world = createContext({
      chrome: { runtime: { id: ID }, dom: { openOrClosedShadowRoot: () => null } },
      document: { querySelectorAll: () => [...frames] },
      Date: { now: () => Date.now() },
      Element,
      HTMLElement: Element,
      HTMLIFrameElement,
      HTMLFrameElement: class extends Element {},
      MutationObserver: class {
        constructor(tell: (records: object[]) => void) {
          observed(tell);
        }
        observe(): void {}
      },
    });
  }

  /** As a version before this one left a page: a frame remover that keeps whose frames it took out, and not when. */
  leftByOlder(ids: string[]): void {
    this.goes();
    const older = `{ removed: new Set(${JSON.stringify(ids)}), sweep() {}, stop() {}, resume() {} }`;
    runInContext(`globalThis.tabrikaFrames = ${older}`, this.world);
  }

  private leave(): void {
    this.on = false;
    for (const failed of this.running) failed(new Error('Detached while handling command.'));
    this.running.clear();
  }

  /** The frame is back in the page every `everyMs`, until the page dropped `times` times. */
  puts(everyMs: number, times = Number.POSITIVE_INFINITY): void {
    const timer = setInterval(() => {
      if (this.drops >= times) clearInterval(timer);
      else this.put(OTHER);
    }, everyMs);
  }

  /** An extension puts its frame into the page: the browser takes the debugger off, and the frame remover hears of it. */
  put(id: string): void {
    const frame = runInContext('new HTMLIFrameElement()', this.world) as { src: string };
    frame.src = `chrome-extension://${id}/frame.html`;
    this.frames.add(frame);
    this.drop();
    this.tell(frame);
  }

  /** The browser refuses the next `times` attaches, once the page dropped `after` times. */
  refuses(times: number, by?: string, after = 0): void {
    this.refusal = { after, times, by };
  }

  drop(): void {
    if (!this.on) return;
    this.drops += 1;
    this.leave();
    this.worker?.event('debugger.onDetach').fire({ tabId: TAB }, 'target_closed');
  }

  /** The relay's request, and why it failed, if it did. */
  async ask(request: Record<string, unknown>): Promise<string | undefined> {
    this.asked += 1;
    const id = 1_000 + this.asked;
    this.port.onMessage.fire({ id, tabId: TAB, ...request });
    for (;;) {
      const answer = this.port.sent.find((message) => message.id === id);
      if (answer !== undefined) return 'error' in answer ? String(answer.error) : undefined;
      await sleep(5);
    }
  }

  /** One command of the agent's, as the CLI runs it: on a tab left to the other extension, the driver connects anew. */
  cli(argv: string[], method: string): Promise<Result> {
    const failed = (stderr: string): Result => ({ status: 1, stdout: '', stderr });
    return runResuming(argv, {
      run: async () => {
        this.runs += 1;
        await sleep(START_MS);
        const away = await this.ask({ op: 'attach' });
        if (away !== undefined) return failed(`✗ CDP connection failed: CDP error (Target.attachToTarget): ${away}\n`);
        const error = await this.ask({ op: 'command', method, params: {} });
        return error === undefined
          ? { status: 0, stdout: 'done\n', stderr: '' }
          : failed(`✗ CDP error (${method}): ${error}\n`);
      },
      relayUp: async () => true,
      reconnect: async () => {
        await sleep(RECONNECT_MS);
        await this.ask({ op: 'attach' });
      },
      sleep,
    });
  }

  /** What the extension told the relay of the tab, by name. */
  told(name: string): Record<string, unknown>[] {
    return this.port.sent.filter(({ event }) => event === name);
  }
}

/** Moves the clock until the work ends: what it gave, and how long it took. */
async function timed<T>(work: Promise<T>): Promise<{ gave: T; ms: number }> {
  const started = Date.now();
  let ended = false;
  void work.finally(() => (ended = true)).catch(() => {});
  for (await settled(); !ended; await pass(STEP_MS)) {
    if (Date.now() - started > 120_000) throw new Error('it never ended');
  }
  return { gave: await work, ms: Date.now() - started };
}

/** One in each test: a worker still at work would reach the browser of the next one's. */
async function heldPage(): Promise<HeldPage> {
  const page = new HeldPage();
  page.worker = await startWorker({}, page.answers);
  assert.equal((await timed(page.ask({ op: 'attach' }))).gave, undefined);
  return page;
}

const GET_URL: [string[], string] = [['get', 'url'], 'Runtime.evaluate'];
const SCREENSHOT: [string[], string] = [['screenshot', 'a.png'], 'Page.captureScreenshot'];
const CLICK: [string[], string] = [['click', '#a'], 'Input.dispatchMouseEvent'];

describe('a page another extension keeps putting its frame into (AT11)', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-12-20T10:00:00.000Z') });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  // 0.26.0: the command ended after 35 s, all of it the CLI's own retries: the extension answered each at once
  it('ends a command within 5 seconds once it is given up, with the words that name the extension', async () => {
    const page = await heldPage();
    page.puts(SEEN_MS);
    await timed(sleep(6_000));
    assert.equal(page.drops, DROPS_BEFORE_GIVING_UP + 1);
    assert.deepEqual(
      page.told('detached').map(({ reason, extensions }) => [reason, extensions]),
      [['foreign_frames', [OTHER]]],
    );
    const refused = await timed(page.ask({ op: 'attach' }));
    assert.match(refused.gave ?? '', NAMED);
    assert.ok(refused.ms <= STEP_MS, `the extension took ${refused.ms} ms`);
    for (const [argv, method] of [GET_URL, SCREENSHOT]) {
      const { gave, ms } = await timed(page.cli(argv, method));
      assert.ok(ms <= LIMIT_MS, `${argv.join(' ')} took ${ms} ms`);
      assert.equal(gave.status, 1);
      assert.match(gave.stderr, NAMED);
      assert.match(gave.stderr, LEFT);
      assert.doesNotMatch(gave.stderr, AGAIN);
      assert.doesNotMatch(gave.stderr, /did not come back/);
    }
  });

  for (const [everyMs, takes] of [
    [100, 150],
    [SEEN_MS, 200],
    [400, 500],
    [600, 700],
  ] as const) {
    it(`ends one that needs ${takes} ms so while the frame comes back every ${everyMs} ms`, async () => {
      const page = await heldPage();
      page.takes['Page.captureScreenshot'] = takes;
      page.puts(everyMs);
      const { gave, ms } = await timed(page.cli(...SCREENSHOT));
      assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
      assert.equal(gave.status, 1);
      assert.match(gave.stderr, NAMED);
      assert.match(gave.stderr, AGAIN);
      assert.doesNotMatch(gave.stderr, LEFT);
    });
  }

  it('runs a command that fits between two drops, while the page is being taken back', async () => {
    const page = await heldPage();
    page.puts(SEEN_MS);
    const { gave, ms } = await timed(page.cli(...GET_URL));
    assert.equal(gave.status, 0, gave.stderr);
    assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
  });

  // the CLI runs neither again: the drop may have come after it reached the page
  for (const [argv, method] of [
    [['click', '#a'], 'Input.dispatchMouseEvent'],
    [['eval', 'send()'], 'Runtime.evaluate'],
  ] as const) {
    it(`names it after a dropped ${argv[0]} too, and says to check the page first`, async () => {
      const page = await heldPage();
      page.takes[method] = 200;
      page.puts(SEEN_MS);
      await timed(sleep(1_000));
      const { gave, ms } = await timed(page.cli([...argv], method));
      assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
      assert.equal(gave.status, 1);
      assert.match(gave.stderr, NAMED);
      assert.doesNotMatch(gave.stderr, LEFT);
      assert.match(gave.stderr, /dropped during the command and is back\. Check the page before trying again/);
      assert.equal(page.runs, 1);
    });
  }

  // a command begun after the last drop, and one begun before the first
  for (const times of [5, 6, 8, 10, Number.POSITIVE_INFINITY]) {
    for (const [argv, method] of [GET_URL, CLICK]) {
      it(`ends "${argv.join(' ')}" so while the browser refuses the debugger ${times} times`, async () => {
        const page = await heldPage();
        page.puts(SEEN_MS, 3);
        page.refuses(times, OTHER, 3);
        await timed(sleep(600));
        const { gave, ms } = await timed(page.cli(argv, method));
        assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
        assert.match(gave.stderr, NAMED);
        assert.match(gave.stderr, AGAIN);
        assert.doesNotMatch(gave.stderr, LEFT);
      });
    }

    it(`ends every command so where it refuses it ${times} times, and goes on trying`, async () => {
      const page = await heldPage();
      page.puts(SEEN_MS, 3);
      page.refuses(times, OTHER, 3);
      const { gave, ms } = await timed(page.cli(...SCREENSHOT));
      assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
      assert.match(gave.stderr, NAMED);
      // later ones too, whether it is still being tried or was given up after ten tries
      for (let later = 0; later < 3; later += 1) {
        await timed(sleep(9_000));
        const next = await timed(page.cli(...GET_URL));
        assert.ok(next.ms <= LIMIT_MS, `a later one took ${next.ms} ms`);
        if (next.gave.status !== 0) assert.match(next.gave.stderr, NAMED);
      }
      assert.equal(page.told('reattached').length, times < 10 ? 3 : 2);
      assert.equal(page.told('detached').length, times < 10 ? 0 : 1);
      if (times < 10) assert.equal((await timed(page.cli(...SCREENSHOT))).gave.status, 0);
    });
  }

  it('names it on a tab the browser refuses from the first attach, after a few tries', async () => {
    const page = await heldPage();
    await timed(page.ask({ op: 'detach' }));
    page.refuses(Number.POSITIVE_INFINITY, OTHER);
    const { gave, ms } = await timed(page.cli(...SCREENSHOT));
    assert.ok(ms <= LIMIT_MS, `it took ${ms} ms`);
    assert.match(gave.stderr, NAMED);
    assert.ok(page.runs > 1);
    page.refuses(1, OTHER);
    await timed(sleep(11_000));
    assert.equal((await timed(page.cli(...SCREENSHOT))).gave.status, 0, 'one refusal is no such page');
  });

  it('names only whose frames were taken out lately', async () => {
    const page = await heldPage();
    page.put(ONCE);
    await timed(sleep(11_000));
    page.puts(SEEN_MS);
    const held = await timed(page.cli(...SCREENSHOT));
    assert.match(held.gave.stderr, NAMED);
    await timed(sleep(6_000));
    assert.deepEqual(
      page.told('detached').map(({ extensions }) => extensions),
      [[OTHER]],
    );
  });

  it('names all of them where an older frame remover kept no time', async () => {
    const page = await heldPage();
    page.leftByOlder([OTHER, ONCE]);
    page.puts(SEEN_MS);
    const { gave } = await timed(page.cli(...SCREENSHOT));
    assert.match(gave.stderr, new RegExp(`another extension \\(${OTHER}, ${ONCE}\\) keeps putting`));
  });

  for (const times of [1, 2, 4]) {
    it(`runs a command on a page held briefly: ${times} drop${times === 1 ? '' : 's'}`, async () => {
      const page = await heldPage();
      page.puts(SEEN_MS, times);
      const { gave } = await timed(page.cli(...SCREENSHOT));
      assert.equal(gave.status, 0, gave.stderr);
      assert.equal(page.drops, times);
    });
  }

  it('keeps the retries where no such frame was found, and on a page the tab just came to', async () => {
    const page = await heldPage();
    for (let n = 1; n <= 12; n += 1) setTimeout(() => page.drop(), n * SEEN_MS);
    const { gave } = await timed(page.cli(...SCREENSHOT));
    assert.equal(gave.status, 0, gave.stderr);
    assert.deepEqual([page.drops, page.runs], [12, 3]);

    page.takes['Page.navigate'] = 200;
    setTimeout(() => page.put(OTHER), START_MS + 100);
    setTimeout(() => {
      page.goes(); // the command went through, and the next page takes its one drop
      page.put(OTHER);
    }, START_MS + 250);
    const next = await timed(page.cli(['open', 'https://crm.example.com/next'], 'Page.navigate'));
    assert.equal(next.gave.status, 0, next.gave.stderr);
    assert.equal(page.drops, 14);
  });

  it('still waits for a debugger that is slow to come back, and tries ten times before it says the tab is gone', async () => {
    const page = await heldPage();
    page.refuses(5); // attached again after 0, 250, 500, 1000, 2000 and 3000 ms
    page.drop();
    const { gave, ms } = await timed(page.cli(...SCREENSHOT));
    assert.equal(gave.status, 0, gave.stderr);
    assert.ok(ms > 6_750, `it took ${ms} ms`);
    assert.equal(page.told('reattached').length, 1);

    page.refuses(10);
    page.drop();
    const waited = await timed(page.ask({ op: 'command', method: 'Runtime.evaluate', params: {} }));
    assert.match(waited.gave ?? '', /not attached/);
    assert.ok(waited.ms > 25_750, `the extension gave up after ${waited.ms} ms`);
    assert.deepEqual(
      page.told('detached').map(({ reason }) => reason),
      ['target_closed'],
    );
  });
});
