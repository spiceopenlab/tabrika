// What signs the agent in to a site, and who may ask with it (src/driver/sign-in.ts, who-asks.ts, routes.ts), without a
// browser: a request goes signed only when a page of a site the agent signed in to makes it, or the agent itself, and
// the browser is never given a password. test/driver/e2e-sign-in.test.ts has the pages.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Look, setCommand } from '../../src/driver/emulation.ts';
import { Followed } from '../../src/driver/followed.ts';
import { Routes } from '../../src/driver/routes.ts';
import { SignIn, signsIn } from '../../src/driver/sign-in.ts';
import type { Session, Tab } from '../../src/driver/types.ts';
import { until } from '../helpers.ts';

type Listener = (method: string, params: Record<string, unknown>, from: string) => void;
type Params = Record<string, unknown>;

const MINE = 'https://a.example';
const OTHER = 'https://b.example';
const TOKEN = 'Bearer t0ken';

/** A tab whose page shows MINE, as the browser tells of it, and the requests its page makes. */
function page(at = `${MINE}/page`, origin = MINE) {
  const listeners = new Set<Listener>();
  const sent: [string, Params][] = [];
  const frame = { id: 'F1', loaderId: 'L1', url: at, securityOrigin: origin };
  const tab = {
    targetId: 'F1',
    sessionId: 'S1',
    own: true,
    where: async () => ({ url: at, title: '' }),
    on(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(method: string, params: Params = {}) {
      sent.push([method, params]);
      return method === 'Page.getFrameTree' ? { frameTree: { frame } } : {};
    },
  } as unknown as Tab;
  const tell = (method: string, params: Params, from = 'S1') => {
    for (const listener of [...listeners]) listener(method, params, from);
  };
  /** The page, or a frame of it, shows another document. */
  const shows = (url: string, of: string, loaderId: string, id = 'F1') =>
    tell('Page.frameNavigated', {
      frame: { id, loaderId, url, securityOrigin: of, ...(id === 'F1' ? {} : { parentId: 'F1' }) },
    });
  let last = 0;
  interface How {
    /** The document that asks, by its loader; none: the browser does not say. */
    by?: string;
    headers?: Record<string, string>;
    type?: string;
    method?: string;
    frame?: string;
    networkId?: string;
    /** It comes of a redirect of the request with this network id. */
    sentOn?: boolean;
    from?: string;
    /** The browser says who asked only after it held the request. */
    late?: boolean;
  }
  /** Has the browser hold a request, and gives the headers it went on with. */
  const asks = async (url: string, how: How = {}): Promise<Record<string, string>> => {
    const id = `r${++last}`;
    const networkId = how.networkId ?? id;
    const { by = 'L1', type = 'XHR', method = 'GET', headers = {} } = how;
    const says = () => tell('Network.requestWillBeSent', { requestId: networkId, loaderId: by }, how.from);
    if (how.late !== true) says();
    const request = { url, method, headers };
    const held = {
      requestId: id,
      networkId,
      resourceType: type,
      frameId: how.frame ?? 'F1',
      request,
      ...(how.sentOn === true ? { redirectedRequestId: 'before' } : {}),
    };
    tell('Fetch.requestPaused', held, how.from);
    if (how.late === true) setTimeout(says, 20);
    const told = await until(
      () => sent.find(([what, params]) => what === 'Fetch.continueRequest' && params.requestId === id)?.[1],
      'the request to go on',
    );
    const given = (told.headers ?? Object.entries(headers).map(([name, value]) => ({ name, value }))) as {
      name: string;
      value: string;
    }[];
    return Object.fromEntries(given.map(({ name, value }) => [name, value]));
  };
  /** The page goes somewhere, as a link of a page at `from` takes it there. */
  const goes = (url: string, from?: string, how: How = {}) =>
    asks(url, {
      type: 'Document',
      ...how,
      headers: { ...(from === undefined ? {} : { Referer: from }), ...how.headers },
    });
  return { tab, sent, tell, shows, asks, goes };
}

const signed = (headers: Record<string, string>): boolean => headers.Authorization !== undefined;

async function signedIn(how = new SignIn([['Authorization', TOKEN]])) {
  const at = page();
  const all = new Routes(new Followed());
  await all.signIn(at.tab, how);
  return { ...at, all };
}

describe('a sign-in', () => {
  it('goes with what a page of its site asks its site, and with nothing another page asks', async () => {
    const { asks, shows } = await signedIn();
    assert.deepEqual(await asks(`${MINE}/api`, { headers: { Accept: '*/*' } }), {
      Accept: '*/*',
      Authorization: TOKEN,
    });
    assert.equal(signed(await asks(`${MINE}/api`, { late: true })), true, 'who asked is said a moment later');
    assert.equal(signed(await asks(`${OTHER}/api`)), false, 'another site');

    // a page of another site: its fetch, its post, its picture, whatever it says or leaves out
    shows(`${OTHER}/`, OTHER, 'L2');
    for (const headers of [{}, { Origin: OTHER }, { Referer: `${MINE}/page` }] as Record<string, string>[]) {
      for (const [type, method] of [
        ['XHR', 'GET'],
        ['XHR', 'POST'],
        ['Image', 'GET'],
        ['Script', 'GET'],
      ] as const) {
        const got = await asks(`${MINE}/api`, { by: 'L2', headers, type, method });
        assert.equal(signed(got), false, `${type} ${method} ${JSON.stringify(headers)}`);
      }
    }
    // the page it was before is its own still, and one whose address is the site's but which the browser holds apart
    // (a sandbox) is not
    assert.equal(signed(await asks(`${MINE}/api`, { by: 'L1' })), true);
    shows(`${MINE}/boxed`, '://', 'L3');
    assert.equal(signed(await asks(`${MINE}/api`, { by: 'L3' })), false);
  });

  it('goes with nothing the browser does not say who asked for', async () => {
    const { asks, tell, sent } = await signedIn();
    assert.equal(signed(await asks(`${MINE}/api`, { by: 'L9' })), false, 'a document no one knows');
    assert.equal(signed(await asks(`${MINE}/api`, { headers: { Origin: 'null' } })), false);
    // what a page sends as it goes has no id in the network
    const request = { url: `${MINE}/late`, method: 'GET', headers: {} };
    tell('Fetch.requestPaused', { requestId: 'x', resourceType: 'Ping', frameId: 'F1', request });
    const told = await until(() => sent.find(([, params]) => params.requestId === 'x')?.[1], 'it to go on');
    assert.equal(told.headers, undefined);
    // the browser's own question before a page's request to another site
    const preflight = { 'Access-Control-Request-Method': 'PUT' };
    assert.equal(signed(await asks(`${MINE}/api`, { method: 'OPTIONS', headers: preflight })), false);
    // a frame of another site, or a worker, with a session of its own
    const all = await signedIn();
    assert.equal(signed(await all.asks(`${MINE}/api`, { from: 'S2' })), false);
  });

  it('goes where a page of its site takes the tab or a frame, and nowhere another page does', async () => {
    const { goes, shows } = await signedIn();
    assert.equal(signed(await goes(`${MINE}/next`, `${MINE}/page`)), true, 'a link');
    const posts = { method: 'POST', headers: { Origin: MINE } };
    assert.equal(signed(await goes(`${MINE}/next`, `${MINE}/page`, posts)), true, 'a form');
    assert.equal(signed(await goes(`${MINE}/framed`, `${MINE}/page`, { frame: 'F2' })), true, 'a frame');
    // a frame of another site that moves the page, or its form: it names itself, or no one
    assert.equal(signed(await goes(`${MINE}/next`, `${OTHER}/`)), false);
    assert.equal(signed(await goes(`${MINE}/next`)), false);
    assert.equal(signed(await goes(`${MINE}/next`, undefined, { method: 'POST', headers: { Origin: 'null' } })), false);
    assert.equal(
      signed(await goes(`${MINE}/next`, `${MINE}/page`, { method: 'POST', headers: { Origin: OTHER } })),
      false,
    );
    // a page of another site sends itself back in its history to where a page of the site had gone
    shows(`${OTHER}/`, OTHER, 'L2');
    assert.equal(signed(await goes(`${MINE}/next`, `${MINE}/page`)), false);
  });

  it('goes where the agent takes the tab itself, and stops there', async () => {
    const { tab, all, goes, shows } = await signedIn();
    shows(`${OTHER}/`, OTHER, 'L2');
    // an address the agent named
    let arrived = await all.going(tab, { to: `${MINE}/open?x=1#part` });
    assert.equal(signed(await goes(`${MINE}/other`)), false, 'the page goes elsewhere meanwhile');
    assert.equal(signed(await goes(`${MINE}/open?x=1`, undefined, { method: 'POST' })), false);
    assert.equal(signed(await goes(`${MINE}/open?x=1`, undefined, { frame: 'F2' })), false);
    assert.equal(signed(await goes(`${MINE}/open?x=1`)), true);
    arrived();
    assert.equal(signed(await goes(`${MINE}/open?x=1`)), false, 'once it is there');

    // the page it shows, loaded again, whoever took it there
    shows(`${MINE}/seen`, MINE, 'L3');
    arrived = await all.going(tab, 'again');
    assert.equal(signed(await goes(`${MINE}/seen`)), true);
    assert.equal(signed(await goes(`${MINE}/unseen`)), false);
    arrived();

    // back to a page that was signed, never to another
    shows(`${OTHER}/`, OTHER, 'L4');
    arrived = await all.going(tab, 'step');
    assert.equal(signed(await goes(`${MINE}/seen`)), true);
    assert.equal(signed(await goes(`${MINE}/never`)), false);
    arrived();
    assert.equal(signed(await goes(`${MINE}/seen`)), false);
  });

  it("goes with a link the agent opens in a new tab when the link's own page is of its site", async () => {
    const { tab, all, goes, shows } = await signedIn();
    shows('about:blank', '://', 'L2');
    let arrived = await all.going(tab, { to: `${MINE}/next` }, OTHER);
    assert.equal(signed(await goes(`${MINE}/next`)), false);
    arrived();
    arrived = await all.going(tab, { to: `${MINE}/next` }, MINE);
    assert.equal(signed(await goes(`${MINE}/next`)), true);
    arrived();
  });

  it("is one site's: another the agent goes on to is not sent it, nor may its page ask with it", async () => {
    const { tab, all, asks, goes, shows } = await signedIn();
    const arrived = await all.going(tab, { to: `${OTHER}/` });
    assert.equal(signed(await goes(`${OTHER}/`)), false);
    shows(`${OTHER}/`, OTHER, 'L2');
    arrived();
    assert.equal(signed(await asks(`${OTHER}/api`, { by: 'L2' })), false);
    assert.equal(signed(await asks(`${MINE}/api`, { by: 'L2' })), false);
    // set before any site is shown, it is for the first the agent opens, never one a page's link names
    const blank = page('about:blank', '://');
    const empty = new Routes(new Followed());
    await empty.signIn(blank.tab, new SignIn([['Authorization', TOKEN]]));
    (await empty.going(blank.tab, { to: `${OTHER}/` }, OTHER))();
    (await empty.going(blank.tab, { to: 'about:blank' }))();
    for (const [url, may] of [
      [`${MINE}/`, true],
      [`${OTHER}/`, false],
      [`${MINE}/again`, true],
    ] as const) {
      const there = await empty.going(blank.tab, { to: url });
      assert.equal(signed(await blank.goes(url)), may, url);
      there();
    }
  });

  it('is lost for good once a request is sent on to another site', async () => {
    const { asks } = await signedIn();
    const chainOf =
      (ask: typeof asks) =>
      async (...hops: string[]) => {
        const networkId = `n${hops.join()}`;
        const said: boolean[] = [];
        for (const url of hops) said.push(signed(await ask(url, { networkId, sentOn: said.length > 0 })));
        return said;
      };
    const chain = chainOf(asks);
    assert.deepEqual(await chain(`${MINE}/a`, `${MINE}/b`), [true, true]);
    assert.deepEqual(await chain(`${MINE}/a`, `${OTHER}/b`, `${MINE}/c`), [true, false, false]);
    assert.deepEqual(await chain(`${OTHER}/a`, `${MINE}/b`), [false, false]);
    // the same host over https is the same site, and never the other way round
    const plain = page('http://c.example/', 'http://c.example');
    await new Routes(new Followed()).signIn(plain.tab, new SignIn([['Authorization', TOKEN]]));
    const over = chainOf(plain.asks);
    assert.deepEqual(await over('http://c.example/a', 'https://c.example/a'), [true, true]);
    assert.deepEqual(await over('https://c.example/a', 'http://c.example/a'), [true, false]);
  });

  it('is for its own site alone', () => {
    const signIn = new SignIn([['Authorization', TOKEN]]);
    signIn.opened('http://a.example/page');
    for (const url of ['http://a.example/x', 'https://a.example/x']) assert.equal(signIn.isFor(url), true, url);
    const others = [
      'http://b.example/',
      'http://a.example:81/',
      'http://a.example.b.example/',
      'about:blank',
      '://',
      '',
    ];
    for (const url of others) assert.equal(signIn.isFor(url), false, url);
    const secure = new SignIn([['Authorization', TOKEN]]);
    secure.opened('https://a.example/');
    assert.equal(secure.isFor('http://a.example/'), false);
  });

  it("never gives the browser a password, which it would keep for the person's own tabs", async () => {
    const { asks, tell, sent } = await signedIn(SignIn.named('ana', 'pässword'));
    const basic = `Basic ${Buffer.from('ana:pässword').toString('base64')}`;
    assert.equal((await asks(`${MINE}/api`)).Authorization, basic);
    // a page that signs itself in keeps its own way
    assert.deepEqual(await asks(`${MINE}/api`, { headers: { authorization: 'Bearer page' } }), {
      authorization: 'Bearer page',
    });
    const answered = (url: string, source = 'Server') => {
      tell('Fetch.authRequired', { requestId: 'a', request: { url, headers: {} }, authChallenge: { source } });
      return sent.at(-1);
    };
    const told = (response: string) => [
      'Fetch.continueWithAuth',
      { requestId: 'a', authChallengeResponse: { response } },
    ];
    assert.deepEqual(answered(`${MINE}/api`), told('CancelAuth'));
    assert.deepEqual(answered(`${OTHER}/api`), told('Default'));
    assert.deepEqual(answered(`${MINE}/api`, 'Proxy'), told('Default'));
    assert.doesNotMatch(JSON.stringify(sent), /pässword|ProvideCredentials/);
  });

  it('is any header that signs in, and the others go as they are', async () => {
    for (const name of [
      'Authorization',
      'proxy-authorization',
      'Cookie',
      'X-Api-Key',
      'apikey',
      'X-Auth-Token',
      'x_session',
      'X-Authorization',
      'Authentication',
      'Ocp-Apim-Subscription-Key',
    ]) {
      assert.equal(signsIn(name), true, name);
    }
    for (const name of ['Accept', 'X-Asked', 'X-Author', 'X-Keyboard', 'Idempotency-Key', 'User-Agent', 'Cookies-Ok']) {
      assert.equal(signsIn(name), false, name);
    }
    const { tab, asks, sent } = page();
    const session = { tabs: { current: async () => tab } } as unknown as Session;
    const set = setCommand(new Look(), new Routes(new Followed()));
    const words = ['headers', JSON.stringify({ 'X-Api-Key': 'k3y', 'X-Asked': 'yes' })];
    await set.run({ name: 'set', words, flags: new Map(), cwd: '/' }, session);
    const extra = sent.filter(([method]) => method === 'Network.setExtraHTTPHeaders').map(([, params]) => params);
    assert.deepEqual(extra, [{ headers: { 'X-Asked': 'yes' } }]);
    assert.deepEqual(await asks(`${MINE}/api`), { 'X-Api-Key': 'k3y' });
    assert.deepEqual(await asks(`${OTHER}/api`), {});
  });

  it('stays as it was when the browser refuses the new one', async () => {
    const at = page();
    const send = at.tab.send;
    let refuses = false;
    Object.assign(at.tab, {
      send: async (...given: Parameters<Tab['send']>) => {
        if (refuses && given[0] === 'Fetch.enable') throw new Error('no');
        return send(...given);
      },
    });
    const all = new Routes(new Followed());
    await all.signIn(at.tab, new SignIn([['Authorization', 'one']]));
    refuses = true;
    await assert.rejects(all.signIn(at.tab, new SignIn([['Authorization', 'two']])), /^Error: no$/);
    refuses = false;
    assert.equal((await at.asks(`${MINE}/`)).Authorization, 'one');
    // and it ends with the headers that replace it
    await all.signIn(at.tab, undefined);
    assert.deepEqual(at.sent.at(-1), ['Fetch.disable', {}]);
  });
});
