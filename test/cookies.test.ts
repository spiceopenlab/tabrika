// Cookies and site data (0.16.0): what a pairing reads and changes of them on its sites, what each agent gets of a
// sign-in cookie's value (0.18.0), and the pairings made before them.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Site } from '../extension/src/protocol.ts';
import {
  deletions,
  heardCookies,
  type SiteDataScope,
  siteDataOpen,
  siteDataRefusal,
  storageEventHeard,
} from '../src/relay/cookies.ts';
import { Pairings } from '../src/relay/pairing.ts';
import { randomId, randomSecret } from '../src/relay/remote.ts';
import { VERSION } from '../src/version/version.ts';
import {
  AgentClient,
  answer,
  ask,
  CRM,
  type Ctx,
  connected,
  type FakeExtension,
  HOUR,
  opened,
  type TestRelay,
  tabOf,
  taken,
  until,
  withRelay,
} from './helpers.ts';

const DOCS: Site = { host: 'docs.example.com', write: false };
const SITES = [CRM, DOCS];
const LIST = 'its sites are crm.example.com, docs.example.com';
const FIRST_CHANGE =
  'the person has not allowed its first change on crm.example.com yet; it asks them when the page first changes it';

/** my-agent's rules over crm.example.com (Write) and docs.example.com (Read), crm's first change allowed or not, in a
 * pairing made before 0.18.0 or, with `signIns`, from it on. */
const scopeOf = (allowed: boolean, signIns = false): SiteDataScope => ({
  agent: 'my-agent',
  sites: SITES,
  signIns,
  writeAllowed: (site) => allowed && site === CRM.host,
});

/** A cookie as the browser lists it; its value names it. */
const cookie = (name: string, domain: string, extra: Record<string, unknown> = {}) => ({
  name,
  value: `${name}-value`,
  domain,
  path: '/',
  expires: -1,
  size: 20,
  httpOnly: false,
  secure: true,
  session: true,
  sameSite: 'Lax',
  priority: 'Medium',
  sourceScheme: 'Secure',
  sourcePort: 443,
  ...extra,
});
/** crm.example.com's own partition (a top-level site is a scheme and a registrable domain), and another site's. */
const PARTITION = { topLevelSite: 'https://example.com', hasCrossSiteAncestor: false };
const OTHER_PARTITION = { topLevelSite: 'https://other.example', hasCrossSiteAncestor: true };
/** The browser's cookies: crm's own sign-in cookie (HttpOnly), one of its subdomains (partitioned, in crm's own
 * partition), a parent domain's, crm's written in upper case, a sibling's, and crm's as another site embeds it. */
const FIXTURE = [
  cookie('host', 'crm.example.com', { httpOnly: true }),
  cookie('sub', '.crm.example.com', { partitionKey: PARTITION }),
  cookie('parent', '.example.com'),
  cookie('upper', 'CRM.example.com'),
  cookie('mail', 'mail.example.com'),
  cookie('embedded', '.crm.example.com', { partitionKey: OTHER_PARTITION }),
];
const SENT_TO_SITES = ['host', 'sub', 'parent', 'upper'];
const WITHHELD = { ...FIXTURE[0], value: '', valueWithheld: true };

type Listed = { cookies?: Record<string, unknown>[] };
const listed = (answer: unknown) => (answer as Listed).cookies ?? [];
const names = (answer: unknown) => listed(answer).map(({ name }) => name);

const sentWith = (brave: FakeExtension, method: string) =>
  brave.sent('command').filter((request) => request.method === method);
const store = (relay: TestRelay) => (relay.relay as unknown as { pairings: Pairings }).pairings;

/** my-agent asks for crm.example.com (Write) and docs.example.com (Read), and the person allows both. */
async function pairedOn(ctx: Ctx) {
  const link = await ask(ctx.relay, { agent: 'my-agent', sites: SITES });
  await opened(ctx.brave, link);
  answer(ctx.brave, link, { sites: SITES, forMs: HOUR });
  const body = await taken(ctx.relay, link);
  return { link, token: String(body.token) };
}

describe('the cookies a pairing reads (AT15)', () => {
  it('reads the cookies of its sites by address, port and scheme counting for nothing, and refuses another site by name', () => {
    const scope = scopeOf(false);
    for (const urls of [
      ['https://crm.example.com/path'],
      ['http://crm.example.com:8080/'],
      ['https://app.crm.example.com/', 'wss://docs.example.com/socket'],
    ]) {
      assert.equal(siteDataRefusal(scope, 'Network.getCookies', { urls }), undefined, urls.join(' '));
    }
    assert.equal(
      siteDataRefusal(scope, 'Network.getCookies', { urls: ['https://mail.example.com/'] }),
      `tabrika: my-agent may not use Network.getCookies for mail.example.com: ${LIST}`,
    );
    for (const url of ['https://example.com/', 'https://notcrm.example.com/', 'file:///etc/hosts', 'crm.example.com']) {
      const urls = ['https://crm.example.com/', url];
      assert.match(String(siteDataRefusal(scope, 'Network.getCookies', { urls })), new RegExp(`: ${LIST}$`), url);
    }
    for (const method of ['Network.getCookies', 'Network.getAllCookies', 'Storage.getCookies']) {
      assert.equal(siteDataRefusal(scope, method, {}), undefined, method);
    }
  });

  it("lists the cookies the browser sends to its sites alone: its own, its subdomains', a parent domain's, never a host-only parent's or a sibling's", () => {
    assert.deepEqual(names(heardCookies({ cookies: FIXTURE }, scopeOf(false))), SENT_TO_SITES);
    const more = [
      cookie('bare-parent', 'example.com'),
      cookie('deep', 'app.crm.example.com'),
      cookie('read-site', '.docs.example.com'),
      cookie('sibling', '.notdocs.example.com'),
      cookie('other', '.other.example'),
    ];
    assert.deepEqual(names(heardCookies({ cookies: more }, scopeOf(false))), ['deep', 'read-site']);
    assert.deepEqual(heardCookies('not a list', scopeOf(false)), { cookies: [] });
  });

  it("lists a partitioned cookie only in one of its sites' partitions, and changes one only in its Write site's", () => {
    const partitioned = (name: string, partitionKey: unknown) => cookie(name, '.crm.example.com', { partitionKey });
    const cookies = [
      partitioned('own', PARTITION),
      partitioned('own-text', 'https://example.com'),
      partitioned('sub-top', { topLevelSite: 'https://app.crm.example.com', hasCrossSiteAncestor: false }),
      partitioned('read-site-top', { topLevelSite: 'https://docs.example.com', hasCrossSiteAncestor: true }),
      partitioned('embedded', OTHER_PARTITION),
      partitioned('unreadable', { topLevelSite: 7 }),
      partitioned('opaque', { topLevelSite: 'null' }),
    ];
    assert.deepEqual(names(heardCookies({ cookies }, scopeOf(true))), ['own', 'own-text', 'sub-top', 'read-site-top']);
    assert.deepEqual(
      deletions(scopeOf(true), { cookies }).map(({ name }) => name),
      ['own', 'own-text', 'sub-top'],
      "never one in another site's partition, a Read site's included",
    );
    const set = (partitionKey: unknown) =>
      siteDataRefusal(scopeOf(true), 'Network.setCookie', {
        name: 'a',
        value: '1',
        domain: '.crm.example.com',
        partitionKey,
      });
    assert.equal(set(PARTITION), undefined);
    for (const partitionKey of [OTHER_PARTITION, { topLevelSite: 'https://docs.example.com' }, 'not a site']) {
      assert.match(
        String(set(partitionKey)),
        /^tabrika: my-agent may not use Network\.setCookie with that partitionKey: /,
        JSON.stringify(partitionKey),
      );
    }
    const deleted = { name: 'a', domain: '.crm.example.com', partitionKey: OTHER_PARTITION };
    assert.match(String(siteDataRefusal(scopeOf(true), 'Network.deleteCookies', deleted)), /with that partitionKey/);
  });
});

describe('what a pairing changes (AT16)', () => {
  it('sets a cookie on its Write site or under it alone, never a parent, a sibling or a Read site, and nothing before its first change', () => {
    const set = (extra: Record<string, unknown>) =>
      siteDataRefusal(scopeOf(true), 'Network.setCookie', { name: 'pref', value: 'x', ...extra });
    for (const extra of [
      { domain: '.crm.example.com' },
      { domain: 'crm.example.com' },
      { domain: 'CRM.example.com' },
      { domain: 'app.crm.example.com' },
      { url: 'https://crm.example.com/' },
      { url: 'http://crm.example.com:8080/a', domain: '.crm.example.com' },
    ]) {
      assert.equal(set(extra), undefined, JSON.stringify(extra));
    }
    const elsewhere = new RegExp(`never a parent domain or another site; ${LIST}$`);
    assert.match(
      String(set({ domain: '.example.com' })),
      /^tabrika: my-agent may not use Network\.setCookie on \.example\.com: /,
    );
    assert.match(String(set({ domain: '.example.com' })), elsewhere);
    assert.match(String(set({ url: 'https://crm.example.com/', domain: '.example.com' })), elsewhere);
    assert.match(String(set({ domain: 'mail.example.com' })), elsewhere);
    assert.match(String(set({ domain: 'notcrm.example.com' })), elsewhere);
    assert.equal(
      set({ domain: 'docs.example.com' }),
      'tabrika: my-agent may not use Network.setCookie on docs.example.com: docs.example.com is Read',
    );
    assert.match(String(set({})), /may not use Network\.setCookie without a domain or url/);
    // A delete names its exact domain: a url alone would reach a parent domain's cookie of the same name too.
    const remove = (extra: Record<string, unknown>) =>
      siteDataRefusal(scopeOf(true), 'Network.deleteCookies', { name: 'pref', ...extra });
    assert.equal(
      remove({ url: 'https://crm.example.com/' }),
      "tabrika: my-agent may not use Network.deleteCookies without a domain: a url alone deletes the cookies of that name of a parent domain too; name the cookie's exact domain",
    );
    assert.equal(remove({ domain: '.crm.example.com' }), undefined);
    assert.equal(remove({ domain: 'crm.example.com', url: 'https://crm.example.com/a' }), undefined);
    assert.match(String(remove({ domain: '.example.com', url: 'https://crm.example.com/' })), elsewhere);
    assert.match(String(remove({ domain: 'crm.example.com', url: 'https://mail.example.com/' })), elsewhere);
    const many = {
      cookies: [
        { name: 'a', value: '1', domain: 'crm.example.com' },
        { name: 'b', value: '2' },
      ],
    };
    assert.match(String(siteDataRefusal(scopeOf(true), 'Network.setCookies', many)), /without a domain or url/);
    assert.match(String(siteDataRefusal(scopeOf(true), 'Storage.setCookies', {})), /without a list of cookies/);
    // Before the person allowed crm's first change, every change waits for it.
    const onCrm = { origin: 'https://crm.example.com', storageTypes: 'local_storage' };
    const storageId = { securityOrigin: 'https://crm.example.com', isLocalStorage: true };
    for (const [method, params] of [
      ['Network.setCookie', { name: 'a', value: '1', domain: '.crm.example.com' }],
      ['Network.setCookie', { name: 'a', value: '1', url: 'https://crm.example.com/' }],
      ['Network.setCookies', { cookies: [{ name: 'a', value: '1', domain: 'crm.example.com' }] }],
      ['Storage.setCookies', { cookies: [{ name: 'a', value: '1', domain: 'crm.example.com' }] }],
      ['Network.deleteCookies', { name: 'a', domain: 'crm.example.com' }],
      ['Network.clearBrowserCookies', {}],
      ['Storage.clearCookies', {}],
      ['Storage.clearDataForOrigin', onCrm],
      ['Storage.clearDataForStorageKey', { storageKey: 'https://crm.example.com/', storageTypes: 'local_storage' }],
      ['DOMStorage.setDOMStorageItem', { storageId, key: 'k', value: 'v' }],
      ['DOMStorage.removeDOMStorageItem', { storageId, key: 'k' }],
      ['DOMStorage.clear', { storageId }],
    ] as const) {
      const refused = String(siteDataRefusal(scopeOf(false), method, params));
      assert.ok(refused.endsWith(`: ${FIRST_CHANGE}`), `${method}: ${refused}`);
      assert.equal(siteDataRefusal(scopeOf(true), method, params), undefined, `${method}, once allowed`);
    }
    const readOnly: SiteDataScope = { agent: 'my-agent', sites: [DOCS], writeAllowed: () => true };
    assert.equal(
      siteDataRefusal(readOnly, 'Network.clearBrowserCookies', {}),
      'tabrika: my-agent may not use Network.clearBrowserCookies: its sites are Read (docs.example.com)',
    );
    // Another profile's cookies and data, never.
    for (const method of [
      'Storage.getCookies',
      'Storage.setCookies',
      'Storage.clearCookies',
      'Storage.clearDataForOrigin',
    ]) {
      assert.match(
        String(siteDataRefusal(scopeOf(true), method, { ...onCrm, cookies: [], browserContextId: 'B1' })),
        new RegExp(
          `^tabrika: my-agent may not use ${method.replace('.', '\\.')} with browserContextId in a pairing scoped to sites`,
        ),
        method,
      );
    }
  });

  it('clears the cookies it may change alone, each by its exact domain with its partition key', () => {
    assert.deepEqual(deletions(scopeOf(true), { cookies: FIXTURE }), [
      { name: 'host', domain: 'crm.example.com', path: '/' },
      { name: 'sub', domain: '.crm.example.com', path: '/', partitionKey: PARTITION },
      { name: 'upper', domain: 'CRM.example.com', path: '/' },
    ]);
    assert.deepEqual(deletions(scopeOf(false), { cookies: FIXTURE }), [], 'nothing before the first change');
  });

  it("clears its Write site's data without cookies, a partitioned key's top-level site held to the same rule, and no site's cache", () => {
    const scope = scopeOf(true);
    const clear = (origin: string, storageTypes = 'local_storage,indexeddb') =>
      siteDataRefusal(scope, 'Storage.clearDataForOrigin', { origin, storageTypes });
    assert.equal(clear('https://crm.example.com:8443'), undefined);
    for (const types of ['cookies,local_storage', 'all', ' Cookies ']) {
      assert.match(String(clear('https://crm.example.com:8443', types)), /with cookies in storageTypes: /, types);
    }
    assert.match(String(clear('https://docs.example.com')), /: docs\.example\.com is Read$/);
    assert.match(String(clear('https://example.com')), /never a parent domain or another site/);
    assert.match(String(clear('file:///Users')), /never a parent domain or another site/);
    const byKey = (storageKey: string) =>
      siteDataRefusal(scope, 'Storage.clearDataForStorageKey', { storageKey, storageTypes: 'local_storage' });
    assert.equal(byKey('https://crm.example.com/'), undefined);
    assert.equal(byKey('https://app.crm.example.com/^0https://crm.example.com'), undefined);
    assert.equal(byKey('https://crm.example.com/^31'), undefined, 'the ancestor bit names no site');
    assert.match(
      String(byKey('https://crm.example.com/^0https://other.example')),
      /on other\.example: .*never a parent/,
    );
    assert.match(String(byKey('https://crm.example.com/^112345^267890')), /names no site Tabrika can check/);
    assert.equal(
      siteDataRefusal(scope, 'Network.clearBrowserCache', {}),
      "tabrika: my-agent may not use Network.clearBrowserCache: it clears every site's cache; clear one of your sites with Storage.clearDataForOrigin",
    );
  });

  it('reads the local storage of its sites, changes it on its allowed Write site alone, and hears the events of its sites alone', () => {
    const scope = scopeOf(true);
    const items = (storageId: unknown) => siteDataRefusal(scope, 'DOMStorage.getDOMStorageItems', { storageId });
    assert.equal(items({ securityOrigin: 'https://docs.example.com', isLocalStorage: true }), undefined);
    assert.equal(items({ storageKey: 'https://crm.example.com/', isLocalStorage: true }), undefined);
    assert.equal(
      items({ securityOrigin: 'https://mail.example.com', isLocalStorage: true }),
      `tabrika: my-agent may not use DOMStorage.getDOMStorageItems on mail.example.com: ${LIST}`,
    );
    assert.match(String(items({ storageKey: 'https://crm.example.com/^0https://other.example' })), /on other\.example/);
    assert.match(String(items(undefined)), /on that storage/);
    const set = (securityOrigin: string) =>
      siteDataRefusal(scope, 'DOMStorage.setDOMStorageItem', {
        storageId: { securityOrigin, isLocalStorage: true },
        key: 'k',
        value: 'v',
      });
    assert.equal(set('https://crm.example.com'), undefined);
    assert.match(String(set('https://docs.example.com')), /docs\.example\.com is Read$/);
    for (const method of ['DOMStorage.enable', 'DOMStorage.disable']) {
      assert.equal(siteDataRefusal(scope, method, {}), undefined, method);
    }
    const event = (storageId: unknown) =>
      storageEventHeard(SITES, 'DOMStorage.domStorageItemAdded', { storageId, key: 'k', newValue: 'v' });
    assert.equal(event({ securityOrigin: 'https://crm.example.com', isLocalStorage: true }), true);
    assert.equal(event({ securityOrigin: 'https://ads.other.example', isLocalStorage: true }), false);
    assert.equal(event({ storageKey: 'https://crm.example.com/^0https://other.example', isLocalStorage: true }), false);
    assert.equal(event(undefined), false);
    assert.equal(storageEventHeard(SITES, 'Page.loadEventFired', {}), true);
  });
});

describe("a cookie's value (AT17)", () => {
  it('withholds the value of a sign-in cookie from an agent with the relay token and a pairing made before 0.18.0', () => {
    const paired = listed(heardCookies({ cookies: FIXTURE }, scopeOf(true)));
    assert.deepEqual(paired[0], WITHHELD);
    assert.deepEqual(paired.slice(1), [FIXTURE[1], FIXTURE[2], FIXTURE[3]]);
    const local = listed(heardCookies({ cookies: FIXTURE }));
    assert.deepEqual(local, [WITHHELD, ...FIXTURE.slice(1)], 'every site, the sign-in value withheld');
    const unsure = listed(heardCookies({ cookies: [{ name: 'n', value: 'v', domain: 'crm.example.com' }] }));
    assert.deepEqual(unsure[0], { name: 'n', value: '', domain: 'crm.example.com', valueWithheld: true });
  });

  it('gives a pairing made from 0.18.0 on the value of a sign-in cookie it may change, and no other', () => {
    const signIns = [
      cookie('host', 'crm.example.com', { httpOnly: true }),
      cookie('sub', '.app.crm.example.com', { httpOnly: true }),
      cookie('partitioned', 'crm.example.com', { httpOnly: true, partitionKey: PARTITION }),
      cookie('parent', '.example.com', { httpOnly: true }),
      cookie('read-site', 'docs.example.com', { httpOnly: true }),
    ];
    const values = (allowed: boolean, powers: boolean) =>
      listed(heardCookies({ cookies: signIns }, scopeOf(allowed, powers))).map(({ value }) => value);
    assert.deepEqual(values(true, true), ['host-value', 'sub-value', 'partitioned-value', '', '']);
    assert.deepEqual(values(false, true), ['', '', '', '', ''], 'before the first change');
    assert.deepEqual(values(true, false), ['', '', '', '', ''], 'a pairing made before 0.18.0');
    const [full, , , parent] = listed(heardCookies({ cookies: signIns }, scopeOf(true, true)));
    assert.deepEqual(full, signIns[0], 'as the browser lists it, with no mark');
    assert.equal(parent?.valueWithheld, true);
  });

  it('reads and changes the cookies of an IP address and a local name exactly', () => {
    const sites = ['192.168.1.10', '[fd00::1]', 'nas', 'localhost'].map((host) => ({ host, write: true }));
    const scope: SiteDataScope = { agent: 'my-agent', sites, signIns: true, writeAllowed: () => true };
    const domains = ['192.168.1.10', '192.168.1.11', '[fd00::1]', '[fd00::2]', 'nas', 'x.nas', 'localhost'];
    const cookies = domains.map((domain) => cookie('sid', domain, { httpOnly: true }));
    const kept = ['192.168.1.10', '[fd00::1]', 'nas', 'localhost'];
    assert.deepEqual(
      listed(heardCookies({ cookies }, scope)).map(({ domain, value }) => [domain, value]),
      kept.map((domain) => [domain, 'sid-value']),
    );
    const set = (url: string) => siteDataRefusal(scope, 'Network.setCookie', { name: 'a', value: 'b', url });
    assert.equal(set('http://192.168.1.10:8080/'), undefined);
    assert.equal(set('http://[fd00::1]/'), undefined);
    for (const url of ['http://192.168.1.11/', 'http://[fd00::2]/', 'http://x.nas/']) {
      assert.match(String(set(url)), /never a parent domain or another site/, url);
    }
  });
});

describe('the pairings made before 0.16.0 (AT18)', () => {
  it('opens cookies and site data to a pairing made on 0.16.0 or later alone; a record with no version is older', () => {
    for (const [version, open] of [
      [undefined, false],
      ['0.15.0', false],
      ['0.15.9', false],
      ['0.16.0', true],
      ['0.17.2', true],
      ['1.0.0', true],
      ['not a version', false],
    ] as const) {
      assert.equal(siteDataOpen(version), open, String(version));
    }
    const pairings = new Pairings(undefined, Date.now);
    assert.equal(pairings.ask('my-agent', HOUR, undefined, [CRM]).pairing.version, VERSION);
    const remote = pairings.remoteAsk(randomId(), randomSecret(), 'far-agent', HOUR, { host: 'm.example', seat: 's' });
    assert.equal(remote.version, VERSION);
  });
});

describe('cookies and site data through the relay', () => {
  it("reads its sites' cookies, a sign-in value of its Write site once the person allowed its first change, and changes that site's (AT15, AT16, AT17)", () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await pairedOn(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      ctx.brave.answers.set('Network.getAllCookies', { cookies: FIXTURE });
      ctx.brave.answers.set('Network.getCookies', { cookies: FIXTURE });
      ctx.brave.answers.set('Storage.getCookies', { cookies: FIXTURE });
      // Sent to the whole browser, it runs in its newest tab.
      const all = await mine.run('Network.getAllCookies');
      assert.deepEqual(names(all), SENT_TO_SITES);
      assert.deepEqual(listed(all)[0], WITHHELD);
      assert.equal(sentWith(ctx.brave, 'Network.getAllCookies')[0]?.tabId, tab.tabId);
      assert.deepEqual(names(await mine.run('Storage.getCookies', {}, sessionId)), SENT_TO_SITES);
      for (const urls of [undefined, ['https://crm.example.com/path'], ['http://crm.example.com:8080/']]) {
        const params = urls === undefined ? {} : { urls };
        assert.deepEqual(names(await mine.run('Network.getCookies', params, sessionId)), SENT_TO_SITES, String(urls));
      }
      const off = await mine.call('Network.getCookies', { urls: ['https://mail.example.com/'] }, sessionId);
      assert.equal(
        off.error?.message,
        `tabrika: my-agent may not use Network.getCookies for mail.example.com: ${LIST}`,
      );
      // Every change waits for the first change's Allow.
      const pref = { name: 'pref', value: 'x', domain: '.crm.example.com' };
      for (const [method, params] of [
        ['Network.setCookie', pref],
        ['Network.clearBrowserCookies', {}],
        ['Storage.clearDataForOrigin', { origin: 'https://crm.example.com', storageTypes: 'local_storage' }],
      ] as const) {
        const refused = await mine.call(method, params, sessionId);
        assert.ok(refused.error?.message.endsWith(FIRST_CHANGE), `${method}: ${refused.error?.message ?? 'ran'}`);
      }
      ctx.brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'crm.example.com', allow: true });
      await until(() => mine.events.find(({ method }) => method === 'Tabrika.firstWriteAllowed'), 'the Allow');
      assert.deepEqual(listed(await mine.run('Network.getCookies', {}, sessionId))[0], FIXTURE[0], 'its own sign-in');
      assert.deepEqual(await mine.run('Network.setCookie', pref, sessionId), {});
      for (const params of [
        { ...pref, domain: '.example.com' },
        { ...pref, domain: 'docs.example.com' },
        { name: 'pref', value: 'x', url: 'https://crm.example.com/', domain: '.example.com' },
      ]) {
        const refused = await mine.call('Network.setCookie', params, sessionId);
        assert.match(String(refused.error?.message), /^tabrika: my-agent may not use Network\.setCookie on /);
      }
      assert.deepEqual(
        sentWith(ctx.brave, 'Network.setCookie').map(({ params }) => params?.domain),
        ['.crm.example.com'],
      );
      // A clear deletes the cookies it may change, each with its partition key, and never runs the browser's own.
      const writable = deletions(scopeOf(true), { cookies: FIXTURE });
      assert.deepEqual(await mine.run('Network.clearBrowserCookies', {}, sessionId), {});
      assert.deepEqual(await mine.run('Storage.clearCookies'), {});
      assert.deepEqual(
        sentWith(ctx.brave, 'Network.deleteCookies').map(({ params }) => params),
        [...writable, ...writable],
      );
      assert.deepEqual(sentWith(ctx.brave, 'Network.clearBrowserCookies'), []);
      assert.deepEqual(sentWith(ctx.brave, 'Storage.clearCookies'), []);
      const origin = { origin: 'https://crm.example.com:8443', storageTypes: 'local_storage,indexeddb' };
      assert.deepEqual(await mine.run('Storage.clearDataForOrigin', origin, sessionId), {});
      // A delete by its exact domain, and local storage of its Write site.
      const exact = { name: 'pref', domain: '.crm.example.com', path: '/' };
      assert.deepEqual(await mine.run('Network.deleteCookies', exact, sessionId), {});
      assert.deepEqual(sentWith(ctx.brave, 'Network.deleteCookies').at(-1)?.params, exact);
      const storageId = { securityOrigin: 'https://crm.example.com', isLocalStorage: true };
      const item = { storageId, key: 'k', value: 'v' };
      assert.deepEqual(await mine.run('DOMStorage.setDOMStorageItem', item, sessionId), {});
      assert.deepEqual(await mine.run('DOMStorage.clear', { storageId }, sessionId), {});
      const before = ctx.brave.sent('command').length;
      for (const [method, params, said] of [
        [
          'Storage.clearDataForOrigin',
          { ...origin, storageTypes: 'cookies,local_storage' },
          /with cookies in storageTypes/,
        ],
        ['Storage.clearDataForOrigin', { ...origin, origin: 'https://docs.example.com' }, /docs\.example\.com is Read/],
        [
          'Storage.clearDataForStorageKey',
          { storageKey: 'https://crm.example.com/^0https://other.example', storageTypes: 'local_storage' },
          /on other\.example/,
        ],
        ['Network.clearBrowserCache', {}, /clear one of your sites with Storage\.clearDataForOrigin$/],
        ['Storage.getCookies', { browserContextId: 'B1' }, /with browserContextId/],
        ['Security.setIgnoreCertificateErrors', { ignore: true }, /is blocked: agents never turn off/],
        ['Network.deleteCookies', { name: 'pref', url: 'https://crm.example.com/' }, /without a domain: /],
        [
          'DOMStorage.setDOMStorageItem',
          { ...item, storageId: { ...storageId, securityOrigin: 'https://docs.example.com' } },
          /docs\.example\.com is Read$/,
        ],
        [
          'DOMStorage.clear',
          { storageId: { ...storageId, securityOrigin: 'https://mail.example.com' } },
          /never a parent domain or another site/,
        ],
        [
          'Network.setCookies',
          { cookies: [pref, { ...pref, domain: '.example.com' }] },
          /may not use Network\.setCookies on \.example\.com: /,
        ],
      ] as const) {
        const refused = await mine.call(method, params, sessionId);
        assert.match(String(refused.error?.message), said, method);
      }
      assert.equal(ctx.brave.sent('command').length, before, 'none of them reached the browser, nor a part of one');
      mine.close();
    }));

  it('hears the storage events of its sites alone, and runs a whole-browser command only once it has a tab, checked against that tab', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await pairedOn(ctx);
      const mine = await connected(ctx, token);
      const refused = await mine.call('Network.getAllCookies');
      assert.equal(
        refused.error?.message,
        'tabrika: Network.getAllCookies runs in a tab: attach to one of your tabs first',
      );
      await tabOf(ctx, mine);
      const { sessionId, tab } = await tabOf(ctx, mine);
      await mine.run('Network.getAllCookies');
      assert.equal(sentWith(ctx.brave, 'Network.getAllCookies')[0]?.tabId, tab.tabId, 'the tab it attached to last');
      await mine.run('DOMStorage.enable', {}, sessionId);
      const added = (securityOrigin: string, key: string) =>
        ctx.brave.event({
          tabId: tab.tabId,
          method: 'DOMStorage.domStorageItemAdded',
          params: { storageId: { securityOrigin, isLocalStorage: true }, key, newValue: 'v' },
        });
      added('https://ads.other.example', 'theirs');
      added('https://app.crm.example.com', 'mine');
      ctx.brave.event({ tabId: tab.tabId, method: 'Page.loadEventFired', params: {} });
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the events');
      assert.deepEqual(
        mine.events.filter(({ method }) => method.startsWith('DOMStorage.')).map(({ params }) => params.key),
        ['mine'],
      );
      // Sent to the whole browser, a command takes the rules of the tab it runs in: off its sites, only a way out.
      ctx.brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'crm.example.com', allow: true });
      await until(() => mine.events.find(({ method }) => method === 'Tabrika.firstWriteAllowed'), 'the Allow');
      const clear = { storageId: { securityOrigin: 'https://crm.example.com', isLocalStorage: true } };
      assert.deepEqual(await mine.run('DOMStorage.clear', clear), {});
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () =>
          (await mine.call('Runtime.evaluate', { expression: '1' }, sessionId)).error?.message.includes(
            'in a tab outside its sites (news.example.org)',
          ) || undefined,
        'the newest tab outside its sites',
      );
      assert.match(
        String((await mine.call('DOMStorage.clear', clear)).error?.message),
        /^tabrika: my-agent may not use DOMStorage\.clear in a tab outside its sites \(news\.example\.org\)/,
      );
      assert.equal(sentWith(ctx.brave, 'DOMStorage.clear').length, 1, 'only the one in a tab on its sites ran');
      mine.close();
    }));

  it('refuses cookies and site data to a pairing that names no sites, while sites are not required', () =>
    withRelay({ sitesRequired: false }, async (ctx) => {
      const link = await ask(ctx.relay, { agent: 'my-agent' });
      await opened(ctx.brave, link);
      answer(ctx.brave, link);
      const mine = await connected(ctx, String((await taken(ctx.relay, link)).token));
      const { targetId } = await mine.run('Target.createTarget', { url: 'https://news.example.org/' });
      const sessionId = await mine.attach(String(targetId));
      const before = ctx.brave.sent('command').length;
      for (const [method, params, session] of [
        ['Network.getAllCookies', {}, sessionId],
        ['Network.getAllCookies', {}, undefined],
        ['Network.setCookie', { name: 'a', value: 'b', domain: 'news.example.org' }, sessionId],
        ['DOMStorage.enable', {}, sessionId],
      ] as const) {
        const refused = await mine.call(method, params, session);
        assert.equal(
          refused.error?.message,
          `tabrika: ${method} is blocked: a pairing that names no sites never touches cookies or site data`,
        );
      }
      assert.equal(ctx.brave.sent('command').length, before, 'none of them reached the browser');
      mine.close();
    }));

  it("gives an agent with the relay token every site's cookies with the sign-in values withheld, and the browser's own clears (AT17)", () =>
    withRelay({}, async (ctx) => {
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent'));
      const { targetId } = await local.run('Target.createTarget', { url: 'https://news.example.org/' });
      const sessionId = await local.attach(String(targetId));
      ctx.brave.answers.set('Network.getAllCookies', { cookies: FIXTURE });
      assert.deepEqual(listed(await local.run('Network.getAllCookies', {}, sessionId)), [
        WITHHELD,
        ...FIXTURE.slice(1),
      ]);
      for (const method of ['Network.clearBrowserCookies', 'Network.clearBrowserCache']) {
        assert.deepEqual(await local.run(method, {}, sessionId), {}, method);
        assert.equal(sentWith(ctx.brave, method).length, 1, `${method} ran as the browser's own`);
      }
      for (const [method, params] of [
        ['Security.setIgnoreCertificateErrors', { ignore: true }],
        ['Browser.setPermission', { permission: { name: 'geolocation' }, setting: 'granted' }],
        ['Browser.grantPermissions', { permissions: ['geolocation'] }],
      ] as const) {
        const refused = await local.call(method, params);
        const why =
          method === 'Security.setIgnoreCertificateErrors'
            ? "agents never turn off the browser's certificate checks"
            : "an agent with the relay token never changes a site's permissions; a paired agent does, on its own sites";
        assert.equal(refused.error?.message, `tabrika: ${method} is blocked: ${why}`);
      }
      assert.deepEqual(ctx.brave.sent('sitePermission'), [], 'nothing asked of the extension');
      local.close();
    }));

  it('keeps a sign-in value from a pairing made before 0.18.0 and live at the update, its first change allowed (AT17, AT18)', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await pairedOn(ctx);
      const pairing = store(ctx.relay).live(link.id);
      if (pairing !== undefined) Object.assign(pairing, { version: '0.17.0', writeAllowed: ['crm.example.com'] });
      const mine = await connected(ctx, token);
      const { sessionId } = await tabOf(ctx, mine);
      ctx.brave.answers.set('Network.getCookies', { cookies: FIXTURE });
      assert.deepEqual(listed(await mine.run('Network.getCookies', {}, sessionId))[0], WITHHELD);
      const pref = { name: 'pref', value: 'x', domain: '.crm.example.com' };
      assert.deepEqual(await mine.run('Network.setCookie', pref, sessionId), {}, 'it changes them as before');
      mine.close();
    }));

  it('refuses cookies and site data to a pairing made before 0.16.0 and live at the update, as before, until it ends (AT18)', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await pairedOn(ctx);
      const pairing = store(ctx.relay).live(link.id);
      assert.equal(pairing?.version, VERSION, 'made on this version');
      for (const version of ['0.15.0', undefined]) {
        if (pairing !== undefined) {
          if (version === undefined) delete pairing.version;
          else pairing.version = version;
        }
        const mine = await connected(ctx, token);
        const { sessionId } = await tabOf(ctx, mine);
        const before = ctx.brave.sent('command').length;
        for (const [method, params] of [
          ['Network.getCookies', {}],
          ['Network.getAllCookies', {}],
          ['Storage.getCookies', {}],
          ['DOMStorage.enable', {}],
          ['Network.setCookie', { name: 'a', value: 'b', domain: 'crm.example.com' }],
        ] as const) {
          const refused = await mine.call(method, params, sessionId);
          assert.equal(
            refused.error?.message,
            `tabrika: ${method} is blocked: agents never touch cookies, site data or browser settings in a pairing made before Tabrika 0.16.0; ask the person for a new pairing`,
            `${String(version)}: ${method}`,
          );
        }
        assert.match(String((await mine.call('Network.getAllCookies')).error?.message), /made before Tabrika 0\.16\.0/);
        assert.equal(ctx.brave.sent('command').length, before, 'none of them reached the browser');
        mine.close();
      }
    }));
});
