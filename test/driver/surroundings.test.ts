// What the pages log and ask for, without a browser (src/driver/events.ts, network.ts, routes.ts, har.ts): a logged
// value as text, the log's bounds and what a tab attached anew tells again, which requests a filter takes, which a
// route fits and what it answers, and a request as a HAR file has it. test/driver/e2e-events.test.ts has the pages.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loggedText, PageLog, pageText } from '../../src/driver/events.ts';
import { Followed } from '../../src/driver/followed.ts';
import { Recorder } from '../../src/driver/har.ts';
import { NetworkLog, statusIs } from '../../src/driver/network.ts';
import { answerTo, browserPattern, type Route, Routes, routes, typesOf } from '../../src/driver/routes.ts';
import type { Tab } from '../../src/driver/types.ts';

type Listener = (method: string, params: Record<string, unknown>, from: string) => void;

/** A tab that keeps what it is sent, and tells its listeners what the test says: one of the agent's own, or of the
 * person's (`own` false). */
function fakeTab(answer: (method: string) => unknown = () => ({}), targetId = 'T1', own = true) {
  const listeners = new Set<Listener>();
  const sent: [string, Record<string, unknown>][] = [];
  const tab = {
    targetId,
    sessionId: 'S1',
    own,
    where: async () => ({ url: 'https://a.example/page', title: '' }),
    on(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method: string, params: Record<string, unknown> = {}) {
      sent.push([method, params]);
      return answer(method);
    },
  } as unknown as Tab;
  const tell = (method: string, params: Record<string, unknown>, from = 'S1') => {
    for (const listener of listeners) listener(method, params, from);
  };
  return { tab, sent, tell };
}

const text = (value: string) => ({ type: 'string', value });

describe('what a page logs', () => {
  it('is text as agent-browser writes each kind of value', () => {
    const said = (logged: Parameters<typeof loggedText>[0]) => loggedText(logged);
    assert.equal(said(text('a b')), 'a b');
    assert.equal(said({ type: 'number', value: 2, description: '2' }), '2');
    assert.equal(said({ type: 'object', subtype: 'null', value: null }), 'null');
    assert.equal(said({ type: 'undefined' }), 'undefined');
    assert.equal(said({ type: 'bigint', unserializableValue: '10n', description: '10n' }), '10n');
    assert.equal(
      said({ type: 'object', description: 'Error: no\n    at a', subtype: 'error', preview: {} }),
      'Error: no\n    at a',
    );
    const properties = [
      { name: 'three', type: 'number', value: '3' },
      { name: 'said', type: 'string', value: 'x "y"' },
    ];
    assert.equal(said({ type: 'object', preview: { properties } }), '{three: 3, said: "x \\"y\\""}');
    assert.equal(
      said({ type: 'object', preview: { properties, overflow: true } }),
      '{three: 3, said: "x \\"y\\"", ...}',
    );
    assert.equal(said({ type: 'object', subtype: 'array', preview: { properties } }), '[3, "x \\"y\\""]');
    assert.equal(said({ type: 'object', subtype: 'map', description: 'Map(1)', preview: { entries: [{}] } }), 'Map(1)');
  });

  it("keeps its own lines and tabs, without the characters that would act in an agent's terminal", () => {
    assert.equal(pageText('a\tb\r\nc\u001b[31md\u202ee\u2028f'), 'a\tb\nc[31mdef');
  });

  it('is kept across tabs, is told once when a tab is attached anew, and has an end', () => {
    const log = new PageLog();
    const first = fakeTab();
    log.follow(first.tab);
    first.tell('Runtime.consoleAPICalled', { type: 'log', timestamp: 10, args: [text('one')] });
    first.tell('Runtime.exceptionThrown', { timestamp: 11, exceptionDetails: { text: 'Uncaught', lineNumber: 3 } });
    // the same page in a session of its own again: the browser tells its past lines again, then what is new
    const again = fakeTab();
    log.follow(again.tab);
    again.tell('Runtime.consoleAPICalled', { type: 'log', timestamp: 10, args: [text('one')] });
    again.tell('Runtime.consoleAPICalled', { type: 'warning', timestamp: 12, args: [text('two')] });
    const other = fakeTab(undefined, 'T2');
    log.follow(other.tab);
    other.tell('Runtime.consoleAPICalled', { type: 'log', timestamp: 5, args: [text('elsewhere')] });
    assert.deepEqual(
      log.messages(first.tab).map((message) => `[${message.type}] ${message.text}`),
      ['[log] one', '[warning] two', '[log] elsewhere'],
    );
    assert.deepEqual(log.faults(first.tab), [{ text: 'Uncaught', url: null, line: 3, column: 0 }]);
    for (let n = 0; n < 1200; n++)
      other.tell('Runtime.consoleAPICalled', { timestamp: 20 + n, args: [text(String(n))] });
    const told = () => log.messages(first.tab);
    assert.equal(told().length, 1000);
    assert.equal(told().at(-1)?.text, '1199');
    other.tell('Runtime.consoleAPICalled', { timestamp: 9999, args: [text('x'.repeat(70_000))] });
    assert.match(String(told().at(-1)?.text.slice(65_536)), /^\.\.\.\[truncated 4464 bytes\]$/);
    log.clearMessages();
    assert.deepEqual([told().length, log.faults(first.tab).length], [0, 1]);
  });

  it("is told in a tab of the person's alone when it was logged there", () => {
    const log = new PageLog();
    const [mine, theirs] = [fakeTab(), fakeTab(undefined, 'P1', false)];
    for (const { tab } of [mine, theirs]) log.follow(tab);
    mine.tell('Runtime.consoleAPICalled', { timestamp: 1, args: [text('mine')] });
    theirs.tell('Runtime.consoleAPICalled', { timestamp: 2, args: [text('theirs')] });
    theirs.tell('Runtime.exceptionThrown', { timestamp: 3, exceptionDetails: { text: 'theirs' } });
    const said = (tab: Tab) => [...log.messages(tab), ...log.faults(tab)].map((each) => each.text);
    assert.deepEqual(said(mine.tab), ['mine']);
    assert.deepEqual(said(theirs.tab), ['mine', 'theirs', 'theirs']);
  });

  it('keeps no more than so many characters in all, however much the page logs', () => {
    const log = new PageLog();
    const page = fakeTab();
    log.follow(page.tab);
    for (let n = 0; n < 900; n++) {
      page.tell('Runtime.consoleAPICalled', { timestamp: n + 1, args: [text('x'.repeat(60_000))] });
    }
    const kept = log.messages(page.tab).reduce((sum, message) => sum + message.text.length, 0);
    assert.ok(kept > 1_000_000 && kept < 20_000_000, String(kept));
  });
});

describe('what a page asks for', () => {
  const asks = (requestId: string, url: string, more: Record<string, unknown> = {}) => ({
    requestId,
    request: { url, method: 'GET', headers: {} },
    type: 'Fetch',
    wallTime: 1,
    ...more,
  });

  it('is listed with each redirect on its own, and the answer goes to the last one', () => {
    const log = new NetworkLog();
    const page = fakeTab();
    log.follow(page.tab);
    page.tell('Network.requestWillBeSent', asks('1', 'http://a/old'));
    page.tell('Network.requestWillBeSent', asks('1', 'http://a/new', { redirectResponse: { status: 302 } }));
    page.tell('Network.responseReceived', { requestId: '1', response: { status: 200, mimeType: 'text/plain' } });
    // another process counts its requests on its own: the same number there is another request
    page.tell('Network.requestWillBeSent', asks('1', 'http://b/frame'), 'S2');
    assert.deepEqual(
      log.list(page.tab).map(({ url, status, mimeType }) => [url, status, mimeType]),
      [
        ['http://a/old', 302, ''],
        ['http://a/new', 200, 'text/plain'],
        ['http://b/frame', undefined, ''],
      ],
    );
  });

  it("is told in a tab of the person's alone when it was asked for there", async () => {
    const log = new NetworkLog();
    const [mine, theirs] = [fakeTab(), fakeTab(undefined, 'P1', false)];
    for (const { tab } of [mine, theirs]) log.follow(tab);
    mine.tell('Network.requestWillBeSent', asks('1', 'http://a/mine'));
    theirs.tell('Network.requestWillBeSent', asks('2', 'http://a/theirs'));
    assert.deepEqual(
      log.list(mine.tab).map(({ url }) => url),
      ['http://a/mine'],
    );
    assert.equal(await log.one(mine.tab, '2'), undefined);
    assert.equal(log.list(theirs.tab).length, 2);
    assert.equal((await log.one(theirs.tab, '2'))?.asked.url, 'http://a/theirs');
  });

  it('is kept up to a size, each field and all of it, however much the page sends', () => {
    const log = new NetworkLog();
    const page = fakeTab();
    log.follow(page.tab);
    const long = 'y'.repeat(2_000_000);
    const headers = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`x-${n}`, long]));
    for (let n = 0; n < 300; n++) {
      const request = { url: `http://a/${long}`, method: long, headers, postData: long };
      page.tell('Network.requestWillBeSent', asks(String(n), '', { request }));
      page.tell('Network.responseReceived', {
        requestId: String(n),
        response: { status: 200, headers, mimeType: long },
      });
    }
    const all = log.list(page.tab);
    const [last] = all.slice(-1);
    assert.ok(all.length > 10 && all.length < 300, String(all.length));
    assert.equal(last?.requestId, '299');
    assert.ok(JSON.stringify(last).length < 500_000);
    assert.ok(JSON.stringify(all).length < 25_000_000);
  });

  it('is filtered by a status, a class of them, or a range', () => {
    const cases: [number | undefined, string, boolean][] = [
      [200, '200', true],
      [201, '200', false],
      [503, '5xx', true],
      [404, '400-499', true],
      [500, '400-499', false],
      [undefined, '200', false],
    ];
    for (const [status, wanted, is] of cases) assert.equal(statusIs(status, wanted), is, `${status} ${wanted}`);
  });
});

describe('a route', () => {
  const route = (more: Partial<Route> = {}): Route => ({
    pattern: '**/api/*',
    abort: false,
    body: undefined,
    allowOrigin: undefined,
    types: undefined,
    ...more,
  });
  const held = (headers: Record<string, string> = {}, method = 'GET') => ({
    requestId: 'r1',
    request: { url: 'http://a/api/x', method, headers },
  });

  it('fits addresses by its pattern, alike for the driver and for the browser', () => {
    assert.equal(routes('**/api/*', 'http://a/api/x?n=1'), true);
    assert.equal(routes('http://a/x?n=1', 'http://a/x?n=12'), true);
    assert.equal(routes('*/x?n=1', 'http://a/xyn=1'), false);
    assert.equal(routes('*.png', 'http://a/b.png'), true);
    assert.equal(routes('*.png', 'http://a/b_png'), false);
    assert.equal(browserPattern('**/api/x?n=*'), '*/api/x\\?n=*');
    assert.equal(browserPattern('/api/x'), '*/api/x*');
    assert.deepEqual([...typesOf('Fetch, image')].sort(), ['fetch', 'image', 'xhr']);
  });

  it('answers, fails or lets through what it fits', () => {
    assert.deepEqual(answerTo(held(), undefined), ['Fetch.continueRequest', { requestId: 'r1' }]);
    assert.deepEqual(answerTo(held(), route({ abort: true })), [
      'Fetch.failRequest',
      { requestId: 'r1', errorReason: 'Failed' },
    ]);
    const [method, told] = answerTo(held(), route({ body: '{"a":1}' }));
    assert.equal(method, 'Fetch.fulfillRequest');
    assert.deepEqual(told, {
      requestId: 'r1',
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from('{"a":1}').toString('base64'),
    });
  });

  it('lets another site read its answer only when that site is the one named', () => {
    const names = (headers: Record<string, string>, allowOrigin: string, method = 'GET') => {
      const [, told] = answerTo(held(headers, method), route({ body: 'x', allowOrigin }));
      return (told.responseHeaders as { name: string; value: string }[]).map(({ name, value }) => `${name}: ${value}`);
    };
    const named = ['Access-Control-Allow-Origin: https://b.example', 'Access-Control-Allow-Credentials: true'];
    assert.deepEqual(names({ Origin: 'https://b.example' }, 'https://b.example'), named);
    assert.deepEqual(names({ Origin: 'https://c.example' }, 'https://b.example'), []);
    // `*` is every site, and never with the person's sign-in
    assert.deepEqual(names({ Origin: 'https://c.example' }, '*'), ['Access-Control-Allow-Origin: *']);
    const first = { Origin: 'https://b.example', 'Access-Control-Request-Method': 'PUT' };
    assert.deepEqual(names(first, 'https://b.example', 'OPTIONS'), [...named, 'Access-Control-Allow-Methods: PUT']);
  });

  it('holds for every page followed; one the browser refuses is not kept', async () => {
    const followed = new Followed();
    const all = new Routes(followed);
    const [one, two] = [fakeTab(), fakeTab(undefined, 'T2')];
    for (const each of [one, two]) {
      followed.add(each.tab);
      all.follow(each.tab);
    }
    await all.add(one.tab, route({ abort: true }));
    await all.add(one.tab, route({ body: 'late' }));
    const patterns = [{ urlPattern: '*/api/*' }, { urlPattern: '*/api/*' }];
    assert.deepEqual(one.sent.at(-1), ['Fetch.enable', { patterns }]);
    assert.deepEqual(two.sent.at(-1), ['Fetch.enable', { patterns }]);
    // the first route that fits answers
    two.tell('Fetch.requestPaused', held());
    assert.equal(two.sent.at(-1)?.[0], 'Fetch.failRequest');
    await all.drop(one.tab);
    assert.deepEqual(two.sent.at(-1), ['Fetch.disable', {}]);

    const refusing = fakeTab(() => {
      throw new Error('no');
    });
    followed.add(refusing.tab);
    await assert.rejects(all.add(refusing.tab, route()), /^Error: no$/);
    assert.deepEqual(all.list(refusing.tab), []);
  });

  it("never touches a tab of the person's from another, nor the agent's from there", async () => {
    const followed = new Followed();
    const all = new Routes(followed);
    const [mine, theirs] = [fakeTab(), fakeTab(undefined, 'P1', false)];
    followed.add(mine.tab);
    await all.add(mine.tab, route({ abort: true }));
    assert.deepEqual(theirs.sent, []);
    assert.deepEqual([all.list(theirs.tab), all.list(theirs.tab, true)], [[], []]);
    // a command run in the person's tab changes that tab, and that one alone
    const before = mine.sent.length;
    await all.add(theirs.tab, route({ body: '{}' }));
    assert.equal(theirs.sent.at(-1)?.[0], 'Fetch.enable');
    theirs.tell('Fetch.requestPaused', held());
    assert.equal(theirs.sent.at(-1)?.[0], 'Fetch.fulfillRequest');
    assert.equal(mine.sent.length, before);
    mine.tell('Fetch.requestPaused', held());
    assert.equal(mine.sent.at(-1)?.[0], 'Fetch.failRequest');
  });

  it('waits for no other tab, whose page a dialog may hold', async () => {
    const followed = new Followed();
    const all = new Routes(followed);
    const [one, stuck] = [fakeTab(), fakeTab(() => new Promise(() => {}), 'T2')];
    followed.add(stuck.tab);
    const added = all.add(one.tab, route({ abort: true })).then(() => 'answered');
    const waited = new Promise((done) => setTimeout(done, 1000, 'waits').unref());
    assert.equal(await Promise.race([added, waited]), 'answered');
    assert.equal(stuck.sent.at(-1)?.[0], 'Fetch.enable');
  });
});

describe('a recording', () => {
  it('has each request with its answer, its body as it was asked for, and its times', async () => {
    const recorder = new Recorder(new Followed());
    const page = fakeTab((method) => (method === 'Network.getResponseBody' ? { body: '{"ok":true}' } : {}));
    recorder.follow(page.tab);
    page.tell('Network.requestWillBeSent', { requestId: '0', request: { url: 'http://a/before' } });
    await recorder.start(page.tab, 'text');
    const request = { url: 'http://a/x?n=1', method: 'POST', headers: { 'Content-Type': 'text/plain' }, postData: 'é' };
    page.tell('Network.requestWillBeSent', { requestId: '1', request, type: 'Fetch', wallTime: 1, timestamp: 5 });
    const response = {
      status: 200,
      statusText: 'OK',
      headers: { a: 'b' },
      mimeType: 'application/json',
      protocol: 'h2',
    };
    page.tell('Network.responseReceived', { requestId: '1', response, timestamp: 5.5 });
    page.tell('Network.dataReceived', { requestId: '1', dataLength: 11, encodedDataLength: 20 });
    page.tell('Network.loadingFinished', { requestId: '1', timestamp: 6 });
    page.tell('Network.requestWillBeSent', { requestId: '2', request: { url: 'http://a/pic' }, timestamp: 6 });
    page.tell('Network.responseReceived', { requestId: '2', response: { status: 200, mimeType: 'image/png' } });
    page.tell('Network.loadingFinished', { requestId: '2', timestamp: 7 });
    const { text: file, count } = await recorder.har('159.0');
    assert.equal(count, 2);
    const { log } = JSON.parse(file);
    assert.equal(log.version, '1.2');
    const [first, picture] = log.entries;
    assert.equal(first.startedDateTime, '1970-01-01T00:00:01.000Z');
    assert.equal(first.time, 1000);
    assert.equal(first.request.bodySize, 2);
    assert.deepEqual(first.request.queryString, [{ name: 'n', value: '1' }]);
    assert.deepEqual(first.request.postData, { mimeType: 'text/plain', text: 'é' });
    assert.deepEqual(first.response.content, { size: 11, mimeType: 'application/json', text: '{"ok":true}' });
    assert.equal(first.response.httpVersion, 'HTTP/2');
    assert.equal('text' in picture.response.content, false);
  });

  it("is of the agent's own tabs, or of the one tab of the person's it was started in", async () => {
    const recorder = new Recorder(new Followed());
    const [mine, theirs] = [fakeTab(), fakeTab(undefined, 'P1', false)];
    const ask = () => {
      mine.tell('Network.requestWillBeSent', { requestId: '1', request: { url: 'http://a/mine' } });
      theirs.tell('Network.requestWillBeSent', { requestId: '1', request: { url: 'http://a/theirs' } });
    };
    const urls = async () =>
      JSON.parse((await recorder.har('1')).text).log.entries.map(
        (entry: { request: { url: string } }) => entry.request.url,
      );
    recorder.follow(theirs.tab);
    await recorder.start(mine.tab, 'none');
    ask();
    assert.deepEqual(await urls(), ['http://a/mine']);
    await recorder.start(theirs.tab, 'none');
    ask();
    assert.deepEqual(await urls(), ['http://a/theirs']);
  });

  it('starts though another tab answers nothing, as a dialog holds its page', async () => {
    const followed = new Followed();
    const [one, stuck] = [fakeTab(), fakeTab(() => new Promise(() => {}), 'T2')];
    followed.add(stuck.tab);
    const started = new Recorder(followed).start(one.tab, 'none').then(() => 'started');
    const waited = new Promise((done) => setTimeout(done, 1000, 'waits').unref());
    assert.equal(await Promise.race([started, waited]), 'started');
  });

  it('holds no more than so much, however much the pages send', async () => {
    const recorder = new Recorder(new Followed());
    const page = fakeTab();
    await recorder.start(page.tab, 'none');
    const long = 'z'.repeat(3_000_000);
    for (let n = 0; n < 200; n++) {
      const request = { url: `http://a/${long}`, method: 'POST', headers: { a: long }, postData: long };
      page.tell('Network.requestWillBeSent', { requestId: String(n), request });
    }
    const { text: file, count } = await recorder.har('1');
    assert.ok(count > 10 && count < 200, String(count));
    assert.ok(file.length < 200_000_000, String(file.length));

    // many small requests, let in while there was room, whose answers come with much
    await recorder.start(page.tab, 'none');
    const headers = Object.fromEntries(Array.from({ length: 20 }, (_, n) => [`x-${n}`, 'z'.repeat(16_000)]));
    for (let n = 0; n < 2000; n++) {
      page.tell('Network.requestWillBeSent', { requestId: String(n), request: { url: 'http://a/' } });
    }
    for (let n = 0; n < 2000; n++) {
      page.tell('Network.responseReceived', { requestId: String(n), response: { status: 200, headers } });
    }
    const many = await recorder.har('1');
    assert.equal(many.count, 2000);
    assert.ok(many.text.length < 100_000_000, String(many.text.length));
  });
});
