// The read commands' own logic, with no browser: the page's text as `read` makes it from canned pages, its sections
// and outline, the wait's timing on a clock of the test's, the address patterns, where a screenshot goes, a capture
// Chrome is slow to draw (asked again beside it, on the test's clock), and the words of `get` and `is` on a page of the
// test's.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { defaultShot, isPath, screenshotCommand, shotWords } from '../../src/driver/capture.ts';
import { CdpError, CdpTimeout } from '../../src/driver/cdp.ts';
import { said } from '../../src/driver/commands.ts';
import type { Resolve } from '../../src/driver/element-call.ts';
import { fileError } from '../../src/driver/files.ts';
import { inspectCommands } from '../../src/driver/inspect.ts';
import { Failure } from '../../src/driver/output.ts';
import { filteredText, lines, outlineText, type PageNode, pageText } from '../../src/driver/page-text.ts';
import { routes } from '../../src/driver/routes.ts';
import type { Call, Method, Session, Tab } from '../../src/driver/types.ts';
import { type Clock, poll, timeoutOf, urlMatches } from '../../src/driver/waits.ts';

const h = (tag: string, ...children: PageNode[]): PageNode => [tag, ...children];

/** test/driver/fixtures/article.html, as the page gives it. */
const ARTICLE = h(
  'body',
  '\n    ',
  h('nav', h('a', 'Home'), ' ', h('a', 'Next')),
  h(
    'main',
    h(
      'article',
      h('h1', 'Field notes'),
      h(
        'p',
        'A short page with ',
        h('strong', 'strong'),
        ' words, ',
        h('em', 'light'),
        ' words and ',
        h('a', 'a link'),
        '.',
      ),
      h('h2', 'Lists'),
      h(
        'ul',
        h('li', 'Apples'),
        h('li', 'Pears\n            ', h('ul', h('li', 'Green'), h('li', 'Red')), '\n          '),
        h('li', h('a', 'The form')),
      ),
      h('ol', h('li', 'First'), h('li', 'Second')),
      h('h2', 'Table'),
      h(
        'table',
        h('thead', h('tr', h('th', 'Fruit'), h('th', 'Count'))),
        h('tbody', h('tr', h('td', 'Apples'), h('td', '3')), h('tr', h('td', 'Pears'), h('td', '5'))),
      ),
      h('h3', 'Quoted'),
      h('blockquote', 'Keep it short.'),
      h('pre', h('code', 'let x = 1;\nx += 2;')),
      h('p', 'Never shown'),
      h('p', 'Last line.'),
    ),
  ),
  h('footer', 'Made for tests'),
);

describe("read's text", () => {
  it('prints headings by level, list items flat, rows as their cells, code fenced, links and emphasis plain', () => {
    assert.equal(
      pageText(ARTICLE),
      [
        'Home Next',
        '# Field notes',
        'A short page with strong words, light words and a link.',
        '## Lists',
        '- Apples',
        '- Pears',
        '- Green',
        '- Red',
        '- The form',
        '- First',
        '- Second',
        '## Table',
        'FruitCount',
        'Apples3',
        'Pears5',
        '### Quoted',
        'Keep it short.',
        '```\nlet x = 1;\nx += 2;\n```',
        'Never shown',
        'Last line.',
        'Made for tests',
      ].join('\n\n'),
    );
  });

  it('is quick, however a page spreads its spaces', () => {
    const began = performance.now();
    assert.equal(pageText(h('body', h('pre', `x${' '.repeat(300_000)}x \n`))).length, 300_010);
    assert.equal(pageText(h('body', h('p', `x${' '.repeat(300_000)}x`))), 'x x');
    const took = performance.now() - began;
    assert.ok(took < 1000, `${took} ms`);
  });

  it("keeps a paragraph's own line breaks, trims each line and collapses its spaces", () => {
    assert.equal(
      lines('\n   One sentence\n      over two lines,   with  spaces.\n  '),
      'One sentence\nover two lines, with spaces.',
    );
    assert.equal(
      pageText(h('body', h('p', 'Run ', h('code', 'make'), ' then', h('br'), 'stop.'))),
      'Run make then\nstop.',
    );
    // inline elements run together; the page's own whitespace between cells or controls becomes a line break
    assert.equal(pageText(h('body', h('p', h('label', 'A'), h('label', 'B'), ' ', h('button', 'X')))), 'AB X');
    assert.equal(
      pageText(h('body', h('table', h('tbody', h('tr', '\n ', h('td', 'Left'), '\n ', h('td', 'Right')))))),
      'Left\nRight',
    );
  });

  it('makes a paragraph of each block, a select among them, and of the text around a nested block', () => {
    const form = h(
      'body',
      h('h1', 'Sign up'),
      h(
        'form',
        '\n  ',
        h('label', 'Email ', h('input')),
        '\n  ',
        h('label', h('input'), ' I agree'),
        '\n  ',
        h('label', 'Plan\n    ', h('select', '\n', h('option', 'Free'), '\n', h('option', 'Pro'), '\n')),
        '\n  ',
        h('button', 'Send'),
      ),
      h('div', 'Outer ', h('div', 'inner'), ' tail'),
      h('hr'),
      h('h6', 'Deepest'),
    );
    assert.equal(
      pageText(form),
      ['# Sign up', 'Email\nI agree\nPlan', 'Free\nPro', 'Send', 'Outer', 'inner', 'tail', '###### Deepest'].join(
        '\n\n',
      ),
    );
    assert.equal(pageText(h('body', '\n  ', h('div'), h('p', '   '))), '');
  });

  it('prints the sections a filter names: under a heading that holds it, or the own text of one that does', () => {
    // the heading Table holds it: its section and the one under it (Quoted), to the end
    assert.match(filteredText(ARTICLE, 'table'), /^## Table\n\nFruitCount[\s\S]*### Quoted[\s\S]*Made for tests$/);
    // two sections hold the word in their own text, each alone
    assert.equal(
      filteredText(ARTICLE, 'apples'),
      '## Lists\n\n- Apples\n\n- Pears\n\n- Green\n\n- Red\n\n- The form\n\n- First\n\n- Second\n\n## Table\n\nFruitCount\n\nApples3\n\nPears5',
    );
    assert.match(filteredText(ARTICLE, 'LISTS'), /^## Lists\n[\s\S]*- Second$/);
    assert.equal(filteredText(ARTICLE, 'home'), 'Home Next');
    assert.equal(filteredText(ARTICLE, 'zzz'), 'No matching page sections');
  });

  it('outlines the headings by level under the address, and says when there are none', () => {
    assert.equal(
      outlineText(ARTICLE, 'http://x/article'),
      '# Outline\n\nSource: http://x/article\n\n- Field notes\n  - Lists\n  - Table\n    - Quoted',
    );
    assert.equal(
      outlineText(ARTICLE, 'http://x/article', 'list'),
      '# Outline\n\nSource: http://x/article\n\n  - Lists',
    );
    assert.equal(outlineText(ARTICLE, 'http://x/article', 'zzz'), 'No matching headings');
    assert.equal(outlineText(h('body', h('p', 'Waiting')), 'http://x/late'), 'No headings found');
    assert.equal(outlineText(h('body', h('h4', 'Deep')), 'u'), '# Outline\n\nSource: u\n\n      - Deep');
  });
});

/** A clock the test moves: sleeps end when its time reaches them, in order. */
class TestClock implements Clock {
  private time = 0;
  private sleeps: { at: number; wake: () => void }[] = [];

  now(): number {
    return this.time;
  }

  sleep(ms: number, off?: AbortSignal): Promise<void> {
    return new Promise((wake) => {
      const sleep = { at: this.time + ms, wake };
      this.sleeps.push(sleep);
      off?.addEventListener('abort', () => {
        this.sleeps = this.sleeps.filter((each) => each !== sleep);
        wake();
      });
    });
  }

  /** Runs `work` to its end, moving time on to the next sleep each time nothing else is left to run. */
  async run<T>(work: Promise<T>): Promise<{ value?: T; error?: unknown; at: number }> {
    let ended: { value?: T; error?: unknown } | undefined;
    work.then(
      (value) => {
        ended = { value };
      },
      (error: unknown) => {
        ended = { error };
      },
    );
    for (let steps = 0; steps < 10_000; steps++) {
      await new Promise((settle) => setImmediate(settle));
      if (ended !== undefined) return { ...ended, at: this.time };
      const next = this.sleeps.sort((a, b) => a.at - b.at).shift();
      if (next === undefined) continue;
      this.time = Math.max(this.time, next.at);
      next.wake();
    }
    throw new Error('the work never ended');
  }
}

describe("wait's timing", () => {
  it('asks every 100 ms and ends as soon as the page answers', async () => {
    const clock = new TestClock();
    const asked: number[] = [];
    const ran = await clock.run(
      poll(
        async () => {
          asked.push(clock.now());
          return clock.now() >= 300 ? 'Loaded' : undefined;
        },
        2000,
        clock,
      ),
    );
    assert.deepEqual(ran, { value: 'Loaded', at: 300 });
    assert.deepEqual(asked, [0, 100, 200, 300]);
  });

  it("fails at its timeout with agent-browser's words", async () => {
    const clock = new TestClock();
    let asked = 0;
    const ran = await clock.run(
      poll(
        async () => {
          asked++;
          return undefined;
        },
        500,
        clock,
      ),
    );
    assert.equal(ran.at, 500);
    assert.ok(ran.error instanceof Failure);
    assert.equal((ran.error as Error).message, 'Wait timed out after 500ms');
    assert.equal(asked, 5);
  });

  it('fails at its timeout even while the page has not answered', async () => {
    const clock = new TestClock();
    const ran = await clock.run(poll(() => new Promise<undefined>(() => {}), 300, clock));
    assert.equal(ran.at, 300);
    assert.equal((ran.error as Error).message, 'Wait timed out after 300ms');
  });

  it('takes --timeout, else AGENT_BROWSER_DEFAULT_TIMEOUT, else 25 s', () => {
    assert.equal(timeoutOf('500', {}), 500);
    assert.equal(timeoutOf(undefined, { AGENT_BROWSER_DEFAULT_TIMEOUT: '7000' }), 7000);
    assert.equal(timeoutOf('soon', {}), 25_000);
    assert.equal(timeoutOf(undefined, {}), 25_000);
  });

  it('matches an address by a part of it, or by a glob of all of it', () => {
    const url = 'http://127.0.0.1:4000/late?x=1';
    assert.ok(urlMatches(url, 'late'));
    assert.ok(urlMatches(url, '**/late?x=1'));
    assert.ok(urlMatches(url, 'http://127.0.0.1:*/late*'));
    assert.ok(!urlMatches(url, '**/nope'));
    assert.ok(!urlMatches(url, 'http://*late?x=1'), 'one star stays within a part of the path');
    for (const [glob, address] of [
      ['**', ''],
      ['a*b*c', 'a-b-b-c'],
      ['**/x/*/y**', 'http://a.test/x/x/1/yes/no'],
      ['*.a+b(c)*', 'http:.a+b(c)'],
    ] as const) {
      assert.ok(urlMatches(address, glob), `${glob} ${address}`);
    }
    for (const [glob, address] of [
      ['a*b*c', 'a-b-b'],
      ['a*c', 'a/c'],
      ['*.a+b', 'x.aab'],
      ['a**c', 'a-c-d'],
    ] as const) {
      assert.ok(!urlMatches(address, glob), `${glob} ${address}`);
    }
  });

  it('is quick, however long an address the page takes and however many stars', () => {
    const address = `data:text/html,${'a'.repeat(1_000_000)}`;
    for (const match of [urlMatches, (url: string, pattern: string) => routes(pattern, url)]) {
      const began = performance.now();
      assert.equal(match(address, '**a**a**a**b'), false);
      assert.equal(match(address, '*a*a*a*b'), false);
      assert.equal(match(address, '**a**a**a**'), true);
      const took = performance.now() - began;
      assert.ok(took < 2000, `${took} ms`);
    }
  });
});

describe('where a screenshot goes', () => {
  it('takes one word as the file when it looks like one, else as the element; two words are both', () => {
    assert.deepEqual(shotWords(['shot.png']), { path: 'shot.png' });
    assert.deepEqual(shotWords(['out/shot']), { path: 'out/shot' });
    assert.deepEqual(shotWords(['#tall']), { target: '#tall' });
    assert.deepEqual(shotWords(['@e2']), { target: '@e2' });
    assert.deepEqual(shotWords(['xpath=//h1']), { target: 'xpath=//h1' });
    assert.deepEqual(shotWords(['shot.png', 'extra.png']), { target: 'shot.png', path: 'extra.png' });
    assert.deepEqual(shotWords([]), {});
    assert.ok(isPath('A.JPG'));
  });

  it('goes where agent-browser puts its own, named by the time, unless a folder is given', () => {
    assert.equal(
      defaultShot('png', undefined, 1700000000000, '/home/ana'),
      join('/home/ana', '.agent-browser', 'tmp', 'screenshots', 'screenshot-1700000000000.png'),
    );
    assert.equal(defaultShot('jpeg', 'shots', 5, '/home/ana'), join('shots', 'screenshot-5.jpg'));
  });

  it("says a file error in the system's words", () => {
    assert.equal(
      fileError(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })),
      'No such file or directory (os error 2)',
    );
    assert.equal(fileError(new Error('odd')), 'odd');
  });
});

/** How one capture ends on a tab of `shotTab`: with its picture or its error after `after` ms, or with no answer. */
type Ending = { after: number; picture: string } | { after: number; error: Error } | undefined;

/** A tab whose n-th capture ends as `endings[n]` says, on the test's clock: one with no answer fails at the end of its
 * time, as cdp.ts fails it. An element's box is 300 x 3000. Each capture is noted with its time, its parameters and
 * its time to answer. */
function shotTab(clock: TestClock, endings: Ending[]) {
  const captures: { at: number; params: Record<string, unknown>; timeoutMs: number | undefined }[] = [];
  const page = fakeTab(() => ({ x: 0, y: 0, width: 300, height: 3000 })).tab;
  const tab = {
    ...page,
    async send(method: Method, params: Record<string, unknown> = {}, timeoutMs?: number) {
      if (method !== 'Page.captureScreenshot') return page.send(method, params);
      const ending = endings[captures.length];
      captures.push({ at: clock.now(), params, timeoutMs });
      const ends: Promise<Record<string, unknown>>[] = [];
      if (timeoutMs !== undefined) {
        ends.push(
          clock.sleep(timeoutMs).then(() => {
            throw new CdpTimeout(`${method} got no answer in ${timeoutMs / 1000} s`, -32000, method);
          }),
        );
      }
      if (ending !== undefined) {
        ends.push(
          clock.sleep(ending.after).then(() => {
            if ('error' in ending) throw ending.error;
            return { data: Buffer.from(ending.picture).toString('base64') };
          }),
        );
      }
      return Promise.race(ends);
    },
  } satisfies Tab;
  return { tab, captures };
}

describe('a capture Chrome is slow to draw', () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'tabrika-shots-'));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const shoot = (clock: TestClock, tab: Tab, ...words: string[]) =>
    clock.run(screenshotCommand(standIn, clock).run({ ...call('screenshot', ...words), cwd: folder }, session(tab)));
  const saved = (name: string) => readFileSync(join(folder, name), 'utf8');

  it('takes a quick answer as it is, and asks nothing more', async () => {
    const clock = new TestClock();
    const { tab, captures } = shotTab(clock, [{ after: 300, picture: 'the view' }]);
    const ran = await shoot(clock, tab, 'shot.png');
    // (the clock's time after it is not the answer's: it moves on while the file is written)
    assert.deepEqual(ran.value, {
      status: 0,
      stdout: '✓ Screenshot saved to shot.png\n',
      stderr: '',
      data: { path: 'shot.png' },
    });
    assert.deepEqual(captures, [{ at: 0, params: { format: 'png' }, timeoutMs: 30_000 }]);
    assert.equal(saved('shot.png'), 'the view');
  });

  it('asks again with a plain capture after 1 s, and keeps the first one’s picture', async () => {
    const clock = new TestClock();
    const { tab, captures } = shotTab(clock, [
      { after: 1040, picture: 'the first' },
      { after: 60, picture: 'the nudge' },
    ]);
    const ran = await shoot(clock, tab, 'shot.png');
    assert.equal(ran.value?.status, 0);
    assert.deepEqual(
      captures.map(({ at, params }) => ({ at, params })),
      [
        { at: 0, params: { format: 'png' } },
        { at: 1000, params: { format: 'png' } },
      ],
    );
    assert.equal(captures[1]?.timeoutMs, 29_000, 'the nudge ends with the first');
    assert.equal(saved('shot.png'), 'the first');
  });

  it("keeps an element's clip and size, and JPEG, when it asks again with the view", async () => {
    const clock = new TestClock();
    const { tab, captures } = shotTab(clock, [
      { after: 1200, picture: 'the element, 300 x 3000' },
      { after: 30, picture: 'the view' },
    ]);
    const ran = await clock.run(
      screenshotCommand(standIn, clock).run(
        {
          ...call('screenshot', '#known', 'el.jpg'),
          flags: new Map([['--screenshot-format', 'jpeg']]),
          cwd: folder,
        },
        session(tab),
      ),
    );
    assert.equal(ran.value?.status, 0, String(ran.error));
    assert.deepEqual(captures[0]?.params, {
      format: 'jpeg',
      clip: { x: 0, y: 0, width: 300, height: 3000, scale: 1 },
      captureBeyondViewport: true,
    });
    assert.deepEqual(captures[1]?.params, { format: 'png' });
    assert.equal(saved('el.jpg'), 'the element, 300 x 3000');
  });

  it('drops a nudge that fails', async () => {
    const clock = new TestClock();
    const unable = new CdpError('Unable to capture screenshot', -32000, 'Page.captureScreenshot');
    const { tab, captures } = shotTab(clock, [
      { after: 2000, picture: 'the first' },
      { after: 10, error: unable },
    ]);
    const ran = await shoot(clock, tab, 'shot.png');
    assert.deepEqual(ran.value, {
      status: 0,
      stdout: '✓ Screenshot saved to shot.png\n',
      stderr: '',
      data: { path: 'shot.png' },
    });
    assert.equal(captures.length, 2);
    assert.equal(saved('shot.png'), 'the first');
  });

  it('asks again at 1 s and 5 s only, and after 30 s in all says what to do', async () => {
    const clock = new TestClock();
    const { tab, captures } = shotTab(clock, []);
    const ran = await shoot(clock, tab, 'shot.png');
    assert.equal(ran.at, 30_000);
    const none = said(ran.error);
    assert.equal(none.status, 1);
    assert.equal(none.stdout, '');
    assert.match(none.stderr, /^✗ Chrome drew no picture of this tab in 30 s, though asked again twice\./);
    assert.match(none.stderr, /Run screenshot again, or read the page with snapshot or read\.\n$/);
    assert.deepEqual(
      captures.map(({ at, timeoutMs }) => [at, timeoutMs]),
      [
        [0, 30_000],
        [1000, 29_000],
        [5000, 25_000],
      ],
    );
    assert.throws(() => saved('shot.png'), /ENOENT/);
  });

  it("leaves nothing of its nudges to the next command: neither a late picture nor a nudge's end of time", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', note);
    try {
      const clock = new TestClock();
      const { tab, captures } = shotTab(clock, [
        { after: 6000, picture: 'the first' },
        // the nudge at 1 s answers after the first; the one at 5 s never answers, and ends at 30 s
        { after: 8000, picture: 'a late nudge' },
        undefined,
        { after: 100, picture: 'the next' },
      ]);
      assert.equal((await shoot(clock, tab, 'shot.png')).value?.status, 0);
      assert.equal(captures.length, 3);
      await clock.run(clock.sleep(30_000));
      assert.equal(saved('shot.png'), 'the first');

      assert.deepEqual((await shoot(clock, tab, 'next.png')).value, {
        status: 0,
        stdout: '✓ Screenshot saved to next.png\n',
        stderr: '',
        data: { path: 'next.png' },
      });
      assert.equal(captures.length, 4);
      assert.equal(saved('next.png'), 'the next');
      await new Promise((settle) => setImmediate(settle));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', note);
    }
  });
});

/** A tab whose page answers each function called on an element with `answer`, and notes each method sent. */
function fakeTab(answer: (fn: string, args: unknown[]) => unknown): { tab: Tab; sent: Method[] } {
  const sent: Method[] = [];
  const tab = {
    targetId: 'T',
    sessionId: 'S',
    label: 't1',
    dialog: undefined,
    async send(method: Method, params: Record<string, unknown> = {}) {
      sent.push(method);
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
      if (method !== 'Runtime.callFunctionOn') return {};
      const value = answer(
        String(params.functionDeclaration),
        (params.arguments as { value: unknown }[]).map(({ value }) => value),
      );
      return { result: value === undefined ? { type: 'undefined' } : { type: typeof value, value } };
    },
    on: () => () => {},
    evaluate: async () => 3,
    where: async () => ({ url: 'http://x/', title: 'X' }),
  } satisfies Tab;
  return { tab, sent };
}

const session = (tab: Tab): Session => ({
  agent: 'a',
  wire: undefined as unknown as Session['wire'],
  tabs: { current: async () => tab },
  end: () => {},
});

const call = (...words: string[]): Call => ({
  name: words[0] ?? '',
  words: words.slice(1),
  flags: new Map(),
  cwd: '/',
});

/** Finds `#known` only, as refs.ts finds an element, and fails on anything else. */
const standIn: Resolve = async (_tab, target) => {
  if (target !== '#known') throw new Failure(`Element not found: ${target}.`);
  return { objectId: 'O1', description: target };
};

describe('the words of get and is', () => {
  const commands = inspectCommands(standIn);
  const ran = (tab: Tab, key: string, ...words: string[]) => {
    const command = commands[key];
    assert.ok(command !== undefined, key);
    return command.run(call(...words), session(tab));
  };

  it("reads an element's value, says a missing attribute as done, and lets go of the element", async () => {
    const { tab, sent } = fakeTab((fn, args) =>
      fn.includes('getAttribute') ? (args[0] === 'href' ? '/next' : null) : 'ana',
    );
    assert.deepEqual(await ran(tab, 'get value', 'get', 'value', '#known'), { status: 0, stdout: 'ana\n', stderr: '' });
    assert.deepEqual(await ran(tab, 'get attr', 'get', 'attr', '#known', 'href'), {
      status: 0,
      stdout: '/next\n',
      stderr: '',
    });
    assert.deepEqual(await ran(tab, 'get attr', 'get', 'attr', '#known', 'title'), {
      status: 0,
      stdout: '✓ Done\n',
      stderr: '',
    });
    assert.deepEqual(sent, Array(3).fill(['Runtime.callFunctionOn', 'Runtime.releaseObject']).flat());
    assert.deepEqual(await ran(tab, 'get count', 'get', 'count', 'li'), { status: 0, stdout: '3\n', stderr: '' });
  });

  it("says what is missing in agent-browser's words", async () => {
    const { tab } = fakeTab(() => true);
    assert.deepEqual(await ran(tab, 'get attr', 'get', 'attr', '#known'), {
      status: 1,
      stdout: '',
      stderr: 'Missing arguments for: get attr\nUsage: agent-browser get attr <selector> <attribute>\n',
    });
    assert.deepEqual(await ran(tab, 'get text', 'get', 'text'), {
      status: 1,
      stdout: '',
      stderr: 'Missing arguments for: get text\nUsage: agent-browser get text <selector>\n',
    });
    assert.equal(
      (await ran(tab, 'is', 'is')).stderr,
      'Missing arguments for: is\nUsage: agent-browser is <visible|enabled|checked> <selector>\n',
    );
    assert.equal(
      (await ran(tab, 'is', 'is', 'bogus', 'h1')).stderr,
      'Unknown subcommand: bogus\nValid options: visible, enabled, checked\n',
    );
    assert.equal(
      (await ran(tab, 'is', 'is', 'visible')).stderr,
      'Missing arguments for: is visible\nUsage: agent-browser is visible <selector>\n',
    );
    assert.deepEqual(await ran(tab, 'is', 'is', 'checked', '#known'), { status: 0, stdout: 'true\n', stderr: '' });
    await assert.rejects(ran(tab, 'is', 'is', 'checked', '#nothing'), /Element not found: #nothing/);
  });
});
