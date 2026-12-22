// No page an agent works in has the extension's own origin (extension/src/blank.ts). The extension's own background runs
// here in Node, by itself and on a real relay's socket, in a browser that gives each page the origin Chrome does (as
// read in Chrome 159): a blank page gets the origin of what sent the tab there, the debugger sends it as the extension,
// a reload keeps the origin, and `about:srcdoc` opens in no tab.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { afterEach, describe, it, mock } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { verdict } from '../src/relay/policy.ts';
import { VERSION } from '../src/version/version.ts';
import { AGENT_TAB, events, ID, pass, settled, startWorker, type Worker } from './fake-worker.ts';
import { AgentClient, startRelay, type TestRelay, until } from './helpers.ts';

const AGENT = 'research-bot';
const TAB = AGENT_TAB.id;
const SITE = 'https://crm.example.com/';
const EXTENSION = `chrome-extension://${ID}`;
const OPAQUE = '://';
const ERROR_PAGE = 'chrome-error://chromewebdata/';
/** What an agent runs to see where it is: the page answers with its origin. */
const WHERE = 'self.origin';

type Params = Record<string, unknown>;
interface Page {
  url: string;
  origin: string;
  loader: string;
}

/** The agent's tab in the browser, with one page at a time and one frame of another process (`KID`). */
class Tab {
  page: Page = { url: SITE, origin: new URL(SITE).origin, loader: 'L0' };
  kid = 'https://kid.example.com';
  attached = false;
  /** The browser does not say a page's origin. */
  silent = false;
  /** What the browser waits for before it says a page's origin, if anything. */
  hold: Promise<void> | undefined;
  /** The browser refuses to say a page's origin, and only the page is left to ask. */
  refuses = false;
  /** The page answers nothing: it shows a dialog, hangs, or its process is gone. */
  stuck = false;
  /** The page asks the person before it lets the tab go anywhere. */
  asks = false;
  /** The tab is in the agents' group, else it is one of the person's. */
  agents = true;
  /** What the debugger ran in the tab, in order: all but the reads of the page's origin. */
  readonly did: string[] = [];
  /** The scripts set for every page to come. */
  readonly scripts: string[] = [];
  /** The addresses the debugger sent the browser to. */
  readonly sent: string[] = [];
  /** The origin each script of an agent's ran at. */
  readonly ran: string[] = [];
  worker: Worker | undefined;
  private loads = 0;

  readonly answers = {
    'debugger.getTargets': async () => [
      { id: 'MAIN', tabId: TAB, type: 'page', attached: this.attached, url: this.page.url, title: '' },
    ],
    'debugger.attach': async () => {
      this.attached = true;
    },
    'debugger.detach': async () => {
      this.attached = false;
    },
    'debugger.sendCommand': async (target: { sessionId?: string }, method: string, params: Params = {}) => {
      if (!this.attached) throw new Error(`Debugger is not attached to the tab with id: ${TAB}.`);
      return this.run(target.sessionId, method, params);
    },
    'tabs.get': async () => this.info(),
    'tabs.query': async () => [this.info()],
    'runtime.getManifest': () => ({ version: VERSION }),
    'scripting.executeScript': async () => [{ documentId: this.page.loader }],
  };

  private info() {
    const group = this.agents ? {} : { groupId: -1 };
    return {
      ...AGENT_TAB,
      ...group,
      url: this.page.url === ERROR_PAGE ? 'about:srcdoc' : this.page.url,
      status: 'complete',
    };
  }

  private tell(method: string, params: Params): void {
    this.worker?.event('debugger.onEvent').fire({ tabId: TAB }, method, params);
  }

  /** The tab goes to an address, sent there by a page of this origin. */
  private load(url: string, from: string): Page {
    const { href, protocol } = new URL(url);
    if (protocol === 'about:' && !/^about:(blank([?#]|$)|srcdoc$)/.test(href)) throw new Error('the browser ended');
    const loader = `L${++this.loads}`;
    const step = href === 'about:srcdoc';
    if (step) this.page = { url: ERROR_PAGE, origin: OPAQUE, loader };
    else this.page = { url: href, origin: /^https?:/.test(protocol) ? new URL(href).origin : from, loader };
    const { origin } = this.page;
    for (const source of this.scripts) this.runs(source, origin, { note: () => this.ran.push(origin) });
    this.tell('Page.frameStartedNavigating', { frameId: 'MAIN', url: href, loaderId: loader });
    if (step) this.tell('Network.loadingFailed', { requestId: loader, errorText: 'net::ERR_INVALID_URL' });
    this.tell('Page.frameNavigated', { frame: { id: 'MAIN', url: this.page.url, loaderId: loader } });
    this.tell('Page.loadEventFired', { timestamp: this.loads });
    return this.page;
  }

  /** The person sends the tab to one of Tabrika's own pages. */
  toOwnPage(): void {
    this.load(`${EXTENSION}/page/home.html`, EXTENSION);
  }

  /** What a script gives in a page of this origin; one that throws gives nothing. */
  private runs(source: string, origin: string, more: object): unknown {
    try {
      const domain = origin === OPAQUE ? '' : new URL(origin).hostname;
      const page = createContext({ self: { origin }, ...more });
      Object.defineProperty(page, 'document', { value: { domain } }); // as in a browser: never declared again
      return runInContext(source, page);
    } catch {
      return undefined;
    }
  }

  private originOf(frameId: unknown): string {
    if (this.silent) throw new Error("'Storage.getStorageKeyForFrame' wasn't found");
    return frameId === 'KID' ? this.kid : this.page.origin;
  }

  private async run(sessionId: string | undefined, method: string, params: Params): Promise<unknown> {
    const at = sessionId === undefined ? 'MAIN' : 'KID';
    if (method === 'Storage.getStorageKeyForFrame') await this.hold;
    else if (method !== 'Page.getFrameTree') this.did.push(method);
    if (this.stuck && /^(Page\.getFrameTree|Runtime\.)/.test(method)) return new Promise(() => {});
    switch (method) {
      case 'Page.addScriptToEvaluateOnNewDocument':
        this.scripts.push(String(params.source));
        return { identifier: String(this.scripts.length) };
      case 'Page.handleJavaScriptDialog':
        this.stuck = false;
        return {};
      case 'Page.navigate': {
        if (this.asks) return new Promise(() => {});
        this.stuck = false;
        this.sent.push(String(params.url));
        if (params.frameId === 'KID' || at === 'KID') {
          this.kid = EXTENSION;
          return { frameId: 'KID', loaderId: 'K1' };
        }
        const { loader } = this.load(String(params.url), EXTENSION);
        const failed = this.page.url === ERROR_PAGE ? { errorText: 'net::ERR_INVALID_URL' } : {};
        return { frameId: 'MAIN', loaderId: loader, ...failed };
      }
      case 'Page.reload':
        this.load(this.page.url, this.page.origin);
        return {};
      case 'Storage.getStorageKeyForFrame': {
        if (this.refuses) throw new Error("'Storage.getStorageKeyForFrame' wasn't found");
        const origin = this.originOf(params.frameId);
        if (origin === OPAQUE)
          throw new Error('Frame corresponds to an opaque origin and its storage key cannot be read');
        return { storageKey: `${origin}/` };
      }
      case 'Page.getFrameTree': {
        const [url = ''] = this.page.url.split('#');
        return {
          frameTree: { frame: { id: at, loaderId: this.page.loader, url, securityOrigin: this.originOf(at) } },
        };
      }
      case 'Runtime.evaluate': {
        const { origin } = at === 'KID' ? { origin: this.kid } : this.page;
        if (params.expression === WHERE) this.ran.push(origin);
        const location = { href: this.page.url, replace: (url: string) => void this.load(url, origin) };
        return { result: { value: this.runs(String(params.expression), origin, { location }) } };
      }
    }
    return {};
  }

  /** As a version before this one left a tab: on a blank page the debugger itself sent it to. */
  leftBlank(): void {
    this.page = { url: 'about:blank', origin: EXTENSION, loader: 'L-old' };
  }
}

/** The extension at work in the agent's tab. */
async function atWork(tab = new Tab()): Promise<{ tab: Tab; worker: Worker }> {
  const worker = await startWorker({}, tab.answers);
  tab.worker = worker;
  return { tab, worker };
}
const attach = (worker: Worker) => worker.request({ op: 'attach', tabId: TAB });
const command = (worker: Worker, method: string, params: Params = {}, sessionId?: string) =>
  worker.request({ op: 'command', tabId: TAB, method, params, ...(sessionId === undefined ? {} : { sessionId }) });
const errorOf = (answer: unknown): string => String((answer as { error?: unknown } | null)?.error ?? '');

describe('a tab sent to a blank page', () => {
  for (const url of ['about:blank', 'about:blank#top', 'about:blank?x', ' about:blank']) {
    it(`by "${url}" holds one with an opaque origin, where the agent works as in a new tab`, async () => {
      const { tab, worker } = await atWork();
      await attach(worker);
      const answer = await command(worker, 'Page.navigate', { url });
      assert.equal(tab.page.origin, OPAQUE);
      assert.equal(tab.page.url, url.trim());
      assert.deepEqual(answer, { frameId: 'MAIN', loaderId: tab.page.loader }, "the blank page's own load");
      const listed = (await worker.request({ op: 'listTargets' })) as { url: string }[];
      assert.deepEqual(
        listed.map((target) => target.url),
        [url.trim()],
        'the agent still finds its tab',
      );
      await command(worker, 'Page.reload');
      assert.deepEqual(await command(worker, 'Runtime.evaluate', { expression: WHERE }), { result: { value: OPAQUE } });
      assert.deepEqual(await command(worker, 'Page.setDocumentContent', { frameId: 'MAIN', html: 'hello' }), {});
      assert.deepEqual(tab.ran, [OPAQUE]);
    });
  }

  it('tells the relay of the blank page alone, its load first to last', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    await command(worker, 'Page.navigate', { url: 'about:blank' });
    const heard = events(worker, 'cdp') as { method: string; params: { loaderId?: string; frame?: Page } }[];
    assert.deepEqual(
      heard.map(({ method }) => method),
      ['Page.frameStartedNavigating', 'Page.frameNavigated', 'Page.loadEventFired'],
    );
    assert.equal(heard[0]?.params.loaderId, tab.page.loader);
    assert.equal(heard[1]?.params.frame?.url, 'about:blank');
    await command(worker, 'Page.navigate', { url: SITE });
    assert.equal(events(worker, 'cdp').length, 6, 'and of every page after it');
  });

  it('goes to no other about: page, which would end the browser', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    for (const url of ['about:other', 'ABOUT:BLANK', 'about:blank/', 'about:srcdoc', '\tabout:other'])
      assert.match(errorOf(await command(worker, 'Page.navigate', { url })), /about:blank only/, url);
    assert.deepEqual(tab.sent, []);
  });

  it('is the tab itself: a frame is sent to none by command, in its own session or by its id', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    const targetInfo = { targetId: 'KID', type: 'iframe', url: tab.kid };
    worker.event('debugger.onEvent').fire({ tabId: TAB }, 'Target.attachedToTarget', { sessionId: 'S1', targetInfo });
    const byId = await command(worker, 'Page.navigate', { url: 'about:blank', frameId: 'KID' });
    const inItself = await command(worker, 'Page.navigate', { url: 'about:blank' }, 'S1');
    for (const answer of [byId, inItself])
      assert.match(errorOf(answer), /a frame goes to a blank page from its own page/);
    assert.deepEqual([tab.sent, tab.kid], [[], 'https://kid.example.com']);
    // one an earlier version sent there: nothing runs in it
    tab.kid = EXTENSION;
    assert.match(errorOf(await command(worker, 'Runtime.evaluate', { expression: WHERE }, 'S1')), /own origin/);
    assert.deepEqual(tab.ran, []);
  });

  it('is sent there by no other command agents have', () => {
    for (const method of ['Page.navigateToHistoryEntry', 'Page.resetNavigationHistory', 'Target.openDevTools'])
      assert.equal(verdict(method), 'unknown', method);
  });
});

describe("a page with the extension's own origin", () => {
  afterEach(() => mock.timers.reset());

  it('is left before any command runs, as the extension comes on the tab', async () => {
    const tab = new Tab();
    tab.leftBlank();
    const { worker } = await atWork(tab);
    assert.equal(errorOf(await attach(worker)), '');
    assert.equal(tab.page.origin, OPAQUE);
    await command(worker, 'Runtime.evaluate', { expression: WHERE });
    assert.deepEqual(tab.ran, [OPAQUE]);
  });

  it('is left again each time the extension comes back to the relay', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    tab.leftBlank();
    mock.timers.enable({ apis: ['setTimeout'] });
    await worker.closeLink();
    await pass(1_000);
    mock.timers.reset();
    assert.equal(errorOf(await attach(worker)), '');
    await command(worker, 'Runtime.evaluate', { expression: WHERE });
    assert.deepEqual(tab.ran, [OPAQUE]);
  });

  it('runs nothing, whatever brought it there: the tab only goes on to another page', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    tab.leftBlank();
    for (const [method, params] of [
      ['Runtime.evaluate', { expression: WHERE }],
      ['Page.addScriptToEvaluateOnNewDocument', { source: '1' }],
      ['Page.setDocumentContent', { frameId: 'MAIN', html: '' }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 1, y: 1 }],
      ['Page.reload', {}],
    ] as const)
      assert.match(errorOf(await command(worker, method, params)), /own origin/, method);
    assert.equal(errorOf(await command(worker, 'Page.navigate', { url: SITE })), '');
    await command(worker, 'Runtime.evaluate', { expression: WHERE });
    assert.deepEqual(tab.ran, [new URL(SITE).origin]);
  });

  it('is what a page counts as while the browser does not say its origin', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    tab.silent = true;
    assert.match(errorOf(await command(worker, 'Runtime.evaluate', { expression: WHERE })), /did not say/);
    assert.deepEqual(tab.ran, []);
    const other = new Tab();
    other.silent = true;
    const { worker: next } = await atWork(other);
    assert.notEqual(errorOf(await attach(next)), '');
    assert.equal(other.attached, false, 'and the debugger leaves the tab');
  });

  it('is never moved when it is a page of the extension itself: the debugger leaves it', async () => {
    for (const agents of [true, false])
      for (const page of ['pair', 'home']) {
        const tab = new Tab();
        tab.agents = agents;
        tab.page = { url: `${EXTENSION}/page/${page}.html`, origin: EXTENSION, loader: 'L-own' };
        const { worker } = await atWork(tab);
        assert.match(errorOf(await attach(worker)), /own pages; open a new tab/);
        assert.deepEqual([tab.attached, tab.did], [false, []]);
      }
  });

  it("is never moved in the person's own tab: the agent is refused and the tab stays as it is", async () => {
    const tab = new Tab();
    tab.agents = false;
    tab.leftBlank();
    const { worker } = await atWork(tab);
    assert.match(errorOf(await attach(worker)), /own pages; open a new tab/);
    assert.deepEqual([tab.attached, tab.did, tab.page.loader], [false, [], 'L-old']);
  });

  it("is not what a blank tab of the person's holds: the agent works in it, and nothing moves it", async () => {
    const tab = new Tab();
    tab.agents = false;
    tab.page = { url: 'about:blank', origin: OPAQUE, loader: 'L-person' };
    const { worker } = await atWork(tab);
    assert.equal(errorOf(await attach(worker)), '');
    assert.deepEqual([tab.did, tab.page.loader], [[], 'L-person']);
    await command(worker, 'Runtime.evaluate', { expression: WHERE });
    assert.deepEqual(tab.ran, [OPAQUE]);
  });

  it("runs no script an agent set for every page to come, when the person opens Tabrika's own page there", async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    const strict = "'use strict'; (function () { if (this === undefined) note(); })()";
    const kept = ['note()', strict, 'note(); function self() {}', 'note(); function origin() {}'];
    for (const source of kept) await command(worker, 'Page.addScriptToEvaluateOnNewDocument', { source });
    tab.toOwnPage();
    assert.deepEqual(tab.ran, []);
    await command(worker, 'Page.navigate', { url: SITE });
    assert.deepEqual(
      tab.ran,
      kept.map(() => new URL(SITE).origin),
      'and each runs in every other page, a strict one still so',
    );
  });
});

/** A promise a test settles when it wants. */
function held(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {};
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
const NEVER = new Promise<void>(() => {});

describe('while the extension looks where a tab is', () => {
  afterEach(() => mock.timers.reset());

  /** The tab's frame of another process, whose session is S1. */
  const kidOf = (tab: Tab) => ({ sessionId: 'S1', targetInfo: { targetId: 'KID', type: 'iframe', url: tab.kid } });

  it('as it comes on it, no command runs there, in any session, however many wait', async () => {
    const { tab, worker } = await atWork();
    const { promise, release } = held();
    tab.hold = promise;
    tab.leftBlank();
    const attaching = attach(worker);
    const waiting = [
      command(worker, 'Runtime.evaluate', { expression: WHERE }),
      command(worker, 'Runtime.evaluate', { expression: WHERE }),
      command(worker, 'Runtime.evaluate', { expression: '1' }, 'S1'),
    ];
    await settled();
    assert.deepEqual([tab.attached, tab.did], [true, []], 'the debugger is on the tab, and only its origin was asked');
    release();
    assert.equal(errorOf(await attaching), '');
    for (const answer of await Promise.all(waiting)) assert.equal(errorOf(answer), '');
    assert.deepEqual(tab.ran, [OPAQUE, OPAQUE]);
  });

  it('as it comes back on it, no command runs there, one it was already asked for included', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    mock.timers.enable({ apis: ['setTimeout'] });
    worker.event('debugger.onEvent').fire({ tabId: TAB }, 'Target.attachedToTarget', kidOf(tab));
    const [before, after] = [held(), held()];
    tab.hold = before.promise;
    const early = ['S1', undefined].map((session) =>
      command(worker, 'Runtime.evaluate', { expression: WHERE }, session),
    );
    await settled();
    // the browser ends the debugging, and the tab lives on at a page an earlier version left
    tab.hold = after.promise;
    tab.leftBlank();
    tab.kid = EXTENSION;
    tab.attached = false;
    worker.event('debugger.onDetach').fire({ tabId: TAB }, 'target_closed');
    const late = command(worker, 'Runtime.evaluate', { expression: WHERE });
    await settled();
    await pass(1);
    assert.deepEqual([tab.attached, tab.did], [true, []], 'the debugger is back on the tab');
    tab.page.origin = OPAQUE; // what the browser says to the first ones, asked of the page before
    tab.kid = OPAQUE;
    before.release();
    await settled();
    assert.deepEqual(tab.did, [], 'nothing runs before the tab was looked at again');
    tab.page.origin = EXTENSION;
    after.release();
    await settled();
    for (let turn = 0; turn < 3; turn += 1) await pass(10); // the way off that page
    mock.timers.reset();
    const answers = await Promise.all([...early, late]);
    assert.match(errorOf(answers[0]), /the debugger left/, 'its session is gone');
    assert.deepEqual([...new Set(tab.ran)], [OPAQUE]);
    assert.equal(errorOf(answers[2]), '');
  });

  it('gives up in its limit when the browser never answers, and the tab can be attached later', async () => {
    const { tab, worker } = await atWork();
    mock.timers.enable({ apis: ['setTimeout'] });
    tab.hold = NEVER;
    const attaching = attach(worker);
    await settled();
    await pass(5_000);
    assert.match(errorOf(await attaching), /origin of the page took over 5 s/);
    assert.equal(tab.attached, false);
    tab.hold = undefined;
    // a page an earlier version left, which does not let the tab go
    tab.leftBlank();
    tab.asks = true;
    const again = attach(worker);
    await settled();
    await pass(5_000);
    assert.match(errorOf(await again), /leaving the page took over 5 s/);
    assert.deepEqual([tab.attached, tab.ran], [false, []]);
    tab.asks = false;
    mock.timers.reset();
    assert.equal(errorOf(await attach(worker)), '');
    assert.equal(tab.page.origin, OPAQUE);
  });

  const REFUSED =
    /Runtime\.evaluate did not run: .* browser did not say .*took over 5 s.*; go to a site, or open a new tab/;
  for (const [how, set] of Object.entries({
    'the browser never answers': (tab: Tab) => {
      tab.hold = NEVER;
    },
    'the browser refuses, and the page is stuck': (tab: Tab) => {
      tab.refuses = true;
    },
  }))
    it(`a command fails in its limit when ${how}, while the agent can answer a dialog, leave and close`, async () => {
      for (const way of ['Page.handleJavaScriptDialog', 'Page.navigate', 'closeTab']) {
        const { tab, worker } = await atWork();
        await attach(worker);
        mock.timers.enable({ apis: ['setTimeout'] });
        set(tab);
        tab.stuck = true;
        const evaluating = command(worker, 'Runtime.evaluate', { expression: WHERE });
        const leaving =
          way === 'closeTab'
            ? worker.request({ op: 'closeTab', tabId: TAB })
            : command(worker, way, way === 'Page.navigate' ? { url: SITE } : { accept: true });
        await settled();
        if (way === 'closeTab') {
          assert.equal(await leaving, null, 'at once');
          assert.deepEqual(worker.calls.filter(({ name }) => name === 'tabs.remove').at(-1)?.args, [TAB]);
        }
        await pass(5_000);
        assert.match(errorOf(await evaluating), REFUSED);
        assert.equal(errorOf(await leaving), '');
        assert.deepEqual(tab.did, way === 'closeTab' ? [] : [way], 'and only that ran');
        assert.deepEqual(tab.ran, []);
        mock.timers.reset();
      }
    });

  it('a late answer holds each command until it comes, and they run in the order they were asked', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    mock.timers.enable({ apis: ['setTimeout'] });
    const { promise, release } = held();
    tab.hold = promise;
    const all = [
      command(worker, 'Runtime.evaluate', { expression: WHERE }),
      command(worker, 'Page.handleJavaScriptDialog', { accept: true }),
      command(worker, 'Page.navigate', { url: SITE }),
    ];
    await pass(4_000);
    assert.deepEqual(tab.did, []);
    release();
    for (const answer of await Promise.all(all)) assert.equal(errorOf(answer), '');
    assert.deepEqual(tab.did, ['Runtime.evaluate', 'Page.handleJavaScriptDialog', 'Page.navigate']);
  });

  it('a dialog on the page, or a page that hangs, holds up nothing: the browser says where it is', async () => {
    const { tab, worker } = await atWork();
    await attach(worker);
    tab.stuck = true;
    assert.equal(errorOf(await command(worker, 'Page.handleJavaScriptDialog', { accept: true })), '');
    tab.stuck = true;
    assert.equal(errorOf(await command(worker, 'Page.navigate', { url: SITE })), '');
    assert.deepEqual(tab.did, ['Page.handleJavaScriptDialog', 'Page.navigate']);
  });
});

/** The extension on the relay's own socket, as its host puts it there; gives what takes it off again. */
async function onRelay(worker: Worker, { config }: TestRelay): Promise<() => void> {
  const socket = connect(config.socketPath);
  await new Promise((done) => socket.once('connect', done));
  const reader = new FrameReader();
  socket.on('data', (chunk: Buffer) => {
    for (const { id, ...request } of reader.push(chunk) as ({ id: number } & Params)[])
      void worker.request(request).then((result) => {
        const error = errorOf(result);
        socket.write(encodeFrame(error === '' ? { id, result } : { id, error }));
      });
  });
  const { sent } = worker;
  const tell = (message: Params) => 'event' in message && socket.write(encodeFrame(message));
  sent.forEach(tell);
  sent.push = (...messages) => {
    messages.forEach(tell);
    return Array.prototype.push.apply(sent, messages);
  };
  return () => socket.destroy();
}

describe('an agent on the relay', () => {
  afterEach(() => mock.timers.reset());

  it('finds its tab on a blank page with an opaque origin once the relay started again', async () => {
    const tab = new Tab();
    const worker = await startWorker({ local: { localAgents: { [AGENT]: { all: false } } } }, tab.answers);
    tab.worker = worker;
    /** On a relay just started, the agent sees where its tab is, and goes to `next`. */
    const works = async (next?: string): Promise<void> => {
      const relay = await startRelay();
      const leave = await onRelay(worker, relay);
      let agent: AgentClient | undefined;
      try {
        await until(() => relay.relay.browserNames().length === 1 || undefined, 'the extension on the relay');
        agent = await AgentClient.connect(relay.url(`/devtools/browser/${AGENT}`));
        const sessionId = await agent.attach('MAIN');
        await agent.run('Runtime.evaluate', { expression: WHERE }, sessionId);
        if (next !== undefined) await agent.run('Page.navigate', { url: next }, sessionId);
      } finally {
        agent?.close();
        leave();
        await relay.stop();
      }
    };
    await works('about:blank');
    mock.timers.enable({ apis: ['setTimeout'] });
    await worker.closeLink();
    await pass(1_000);
    mock.timers.reset();
    await works();
    assert.deepEqual(tab.ran, [new URL(SITE).origin, OPAQUE]);
  });
});
