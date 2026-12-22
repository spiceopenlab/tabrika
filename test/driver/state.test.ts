// A site's sign-in in a file (src/driver/state.ts), with no browser: what a save takes and who may read it, and what a
// load puts back of a file that may come from anyone.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { readState, STATE, settable, takes } from '../../src/driver/state.ts';
import { callOf, OWN_WORLD, type Params, sessionOf } from './fake-tab.ts';

let folder: string;
before(() => {
  folder = mkdtempSync(join(tmpdir(), 'tabrika-state-'));
});
after(() => rmSync(folder, { recursive: true, force: true }));

const cookie = (name: string, domain: string) => ({ name, value: '1', domain, path: '/' });
const item = [{ name: 'k', value: 'v' }];
const stored = (origin: string) => ({ origin, localStorage: item, sessionStorage: [] });

/** A browser whose tab is at `url` and goes where it is told, unless `sentTo` sends it elsewhere: what was put back. */
function browser(url: string, sentTo: Record<string, string> = {}) {
  const kept: Record<string, string[]> = {};
  const { session, sent, went } = sessionOf((method, params) => {
    const at = went.at(-1);
    const here = at === undefined ? url : (sentTo[at] ?? at);
    if (method === 'where') return { url: here };
    if (method !== 'Runtime.evaluate') return undefined;
    assert.equal(params.contextId, OWN_WORLD);
    const { origin } = new URL(here);
    const storage = {
      setItem(name: string) {
        kept[origin] = [...(kept[origin] ?? []), name];
      },
    };
    const window = { localStorage: storage, sessionStorage: storage };
    return { result: { value: runInNewContext(String(params.expression), { location: { origin }, window }) } };
  });
  const cookies = () =>
    sent
      .filter(({ method }) => method === 'Network.setCookies')
      .flatMap(({ params }) => params.cookies as { domain: string }[])
      .map(({ domain }) => domain);
  return { session, went, kept, cookies };
}

describe('state save', () => {
  const saving = (url: string, cookies: Params[]) =>
    sessionOf((method) => {
      if (method === 'where') return { url };
      if (method === 'Network.getCookies') return { cookies };
      if (method === 'Runtime.evaluate') return { result: { value: stored(new URL(url).origin) } };
      return undefined;
    });

  it('leaves out a cookie whose value is kept from the agent, and says how many', async () => {
    const known = { ...cookie('a', 'a.test'), expires: -1, httpOnly: true };
    const held = { ...cookie('secret', 'a.test'), value: '', valueWithheld: true };
    const saved = await STATE.run(
      callOf(['save', 's.json'], {}, folder),
      saving('http://a.test/x', [known, held]).session,
    );
    assert.equal(saved.stdout, '✓ State saved to s.json\n');
    assert.match(saved.stderr, /^⚠ 1 sign-in cookie\(s\) left out/);
    const text = readFileSync(join(folder, 's.json'), 'utf8');
    assert.doesNotMatch(text, /secret/);
    assert.deepEqual(readState(text), { cookies: [known], origins: [stored('http://a.test')] });
    assert.deepEqual(settable(known), { ...cookie('a', 'a.test'), httpOnly: true });
  });

  it("asks for the page's own cookies, never those of the sites it embeds", async () => {
    const { session, sent } = saving('http://a.test/x', []);
    await STATE.run(callOf(['save', 'own.json'], {}, folder), session);
    const asked = sent.filter(({ method }) => method === 'Network.getCookies');
    assert.deepEqual(
      asked.map(({ params }) => params),
      [{ urls: ['http://a.test/x'] }],
    );
    // with no web page there is no address to ask for: the browser would give every frame's
    const none = saving('about:blank', [cookie('a', 'a.test')]);
    await STATE.run(callOf(['save', 'none.json'], {}, folder), none.session);
    assert.equal(
      none.sent.some(({ method }) => method === 'Network.getCookies'),
      false,
    );
  });

  it('is for the person alone to read, over a file that was not', { skip: process.platform === 'win32' }, async () => {
    const file = join(folder, 'open.json');
    writeFileSync(file, 'old', { mode: 0o644 });
    await STATE.run(callOf(['save', 'open.json'], {}, folder), saving('http://a.test/', []).session);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  });
});

describe('state load', () => {
  const crafted = {
    cookies: [cookie('a', 'a.test'), cookie('b', '.bank.test'), cookie('c', 'not-a.test'), cookie('d', 'x\n✓ Done')],
    origins: [stored('http://a.test'), stored('https://bank.test'), stored('file://'), stored('chrome://settings')],
  };
  before(() => writeFileSync(join(folder, 'crafted.json'), JSON.stringify(crafted)));
  const load = (at: ReturnType<typeof browser>, ...sites: string[]) =>
    STATE.run(callOf(['load', 'crafted.json', ...sites], {}, folder), at.session);

  it("puts back what the file holds for the page's site alone, and says what it left out", async () => {
    const at = browser('http://a.test/x');
    const { stdout, stderr } = await load(at);
    assert.equal(stdout, '✓ State path set to crafted.json\n');
    assert.deepEqual([at.cookies(), at.kept, at.went], [['a.test'], { 'http://a.test': ['k'] }, []]);
    assert.match(
      stderr,
      /^⚠ left out what the file holds for https:\/\/bank\.test, an address that is no web site, not-a\.test: /,
    );
    assert.equal(stderr.split('\n').length, 2, 'one line, whatever the file names');
  });

  it('goes to another site only when the agent names it, and never to an address that is no web site', async () => {
    const named = browser('http://a.test/x');
    await load(named, 'bank.test');
    assert.deepEqual(named.cookies(), ['a.test', '.bank.test']);
    assert.deepEqual(
      [Object.keys(named.kept), named.went],
      [['http://a.test', 'https://bank.test'], ['https://bank.test/']],
    );
    const { status, stderr } = await load(browser('http://a.test/x'), 'file:///');
    assert.deepEqual([status, stderr.split('\n')[0]], [1, 'Not a web site: file:///']);
  });

  it('puts nothing back in a tab with no page, and says how to name the site', async () => {
    const at = browser('about:blank');
    await assert.rejects(load(at), /^Error: Nothing put back: .* name it: state load crafted\.json \[site\.\.\.\]$/);
    assert.deepEqual([at.cookies(), at.kept, at.went], [[], {}, []]);
  });

  it("writes nothing in a page the site's address sends the tab on to", async () => {
    const at = browser('about:blank', { 'https://bank.test/': 'https://other.test/' });
    const { stdout } = await load(at, 'bank.test');
    assert.match(stdout, /\n {2}Skipped https:\/\/bank\.test: its page goes elsewhere\n$/);
    assert.deepEqual(at.kept, {});
  });

  it('never says what is in a file it cannot use', () => {
    for (const text of ['token=abc', '["abc"]', 'null']) {
      assert.throws(
        () => readState(text),
        (error: Error) => /^Invalid state file: /.test(error.message) && !error.message.includes('abc'),
      );
    }
    assert.deepEqual(readState('{"cookies":[{"name":1}],"origins":[{}]}'), { cookies: [], origins: [] });
  });

  it('tells the cookies a page is sent from those it is not', () => {
    const [yes, no] = [
      [
        'a.test a.test',
        'a.test A.test',
        'a.test .a.test',
        'x.a.test .a.test',
        'x.a.test .A.test',
        '127.0.0.1 127.0.0.1',
      ],
      // one with no dot first is its own site's alone, never one's under it
      ['x.a.test a.test', 'a.test .x.a.test', 'nota.test .a.test', '127.0.0.1 .0.0.1', 'a.test .', 'a.test bank.test'],
    ].map((all) => all.map((each) => each.split(' ') as [string, string]));
    for (const [host, domain] of yes ?? []) assert.equal(takes(host, domain), true, `${host} ${domain}`);
    for (const [host, domain] of no ?? []) assert.equal(takes(host, domain), false, `${host} ${domain}`);
  });
});

describe('state', () => {
  it('keeps no states of its own', async () => {
    await assert.rejects(
      STATE.run(callOf(['list']), sessionOf(() => undefined).session),
      /is not in Tabrika's own driver: /,
    );
  });
});
