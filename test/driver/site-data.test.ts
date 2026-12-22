// `cookies`, `storage` and `set` without a browser (src/driver/site-data.ts, emulation.ts): the cookies a file holds,
// what the browser is asked to set and for which site, that `cookies clear` names each cookie of the page alone, that a
// value the relay kept back is said as such, and what `set` keeps for the tabs to come.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { parse } from '../../src/driver/args.ts';
import { Look, setCommand } from '../../src/driver/emulation.ts';
import { Followed } from '../../src/driver/followed.ts';
import { Failure } from '../../src/driver/output.ts';
import { Routes } from '../../src/driver/routes.ts';
import { COOKIES, cookiesIn, STORAGE } from '../../src/driver/site-data.ts';
import type { Command, Session, Tab } from '../../src/driver/types.ts';

const folder = mkdtempSync(join(tmpdir(), 'tabrika-data-'));
after(() => rmSync(folder, { recursive: true, force: true }));

/** A session on one page, which keeps what it is sent. */
function page(cookies: Record<string, unknown>[] = [], refuses?: string, own = true) {
  const sent: [string, Record<string, unknown>][] = [];
  const ran: string[] = [];
  const tab = {
    own,
    where: async () => ({ title: 'A', url: 'http://a.example/page' }),
    evaluate: async (script: string) => {
      ran.push(script);
      return null;
    },
    on: () => () => {},
    async send(method: string, params: Record<string, unknown> = {}) {
      if (method === refuses) throw new Failure('refused');
      sent.push([method, params]);
      return method === 'Network.getCookies' ? { cookies } : {};
    },
  };
  const session = { agent: 'a', tabs: { current: async () => tab } } as unknown as Session;
  const run = (command: Command, ...argv: string[]) =>
    command.run(parse(argv, command.flags, folder, command.dashWords), session);
  return { run, sent, ran, tab: tab as unknown as Tab };
}

describe('a secret in a command that is refused', () => {
  it('is not said back', async () => {
    const { run, sent } = page();
    const refusals = [
      [COOKIES, 'cookies', 'set', 'session', '-s3cret'],
      [COOKIES, 'cookies', 'set', 'session', '--s3cret'],
      [COOKIES, 'cookies', 'set', 'session', '--secret'],
      [COOKIES, 'cookies', 'set', 'session', '--secret=x'],
      [COOKIES, 'cookies', 'set', 'session', '-secret', 'words'],
      [COOKIES, 'cookies', 'set', 'session', 'some', 'secret', '--secret'],
      [COOKIES, 'cookies', 'session=secret'],
      [STORAGE, 'storage', 'local', 'set', 'session', 'some', 'secret'],
    ] as const;
    for (const [command, ...argv] of refusals) {
      const { status, stdout, stderr } = await run(command, ...argv);
      assert.notEqual(status, 0, argv.join(' '));
      assert.doesNotMatch(`${stdout}${stderr}`, /s[e3]cret/, argv.join(' '));
    }
    assert.deepEqual(sent, []);
    // a flag that is none, after a value, is said as agent-browser says it; and a value may start with a dash
    assert.match(
      (await run(COOKIES, 'cookies', 'set', 'a', 'b', '--bogus')).stderr,
      /^cookies set: unknown flag '--bogus'$/m,
    );
    assert.equal((await run(COOKIES, 'cookies', 'set', 'session', '--', '-s3cret')).status, 0);
    assert.match(JSON.stringify(sent), /"value":"-s3cret"/);
  });
});

describe('cookies', () => {
  it('are read from a list, a cURL command, or a header with or without its name', () => {
    const two = [
      { name: 'a', value: '1' },
      { name: 'b', value: 'x=y' },
    ];
    for (const text of [
      '[{"name":"a","value":"1","domain":"c.example"},{"name":"b","value":"x=y"}]',
      'a=1; b=x=y',
      'Cookie: a=1; b=x=y\n',
      "curl 'https://c.example/' \\\n  -H 'accept: */*' \\\n  -H 'Cookie: a=1; b=x=y' --compressed",
      'curl https://c.example/ -b "a=1; b=x=y"',
    ]) {
      assert.deepEqual(cookiesIn(text), two, text);
    }
    for (const text of ['{"cookies":[]}', '[', 'no cookies here', 'curl https://c.example/']) {
      assert.deepEqual(cookiesIn(text), [], text);
    }
  });

  it("are set for the page's site, or for the one a flag names", async () => {
    const { run, sent } = page();
    await run(COOKIES, 'cookies', 'set', 'a', '1');
    await run(COOKIES, 'cookies', 'set', 'a', '1', '--domain', 'b.example', '--secure', '--http-only');
    await run(COOKIES, 'cookies', 'set', 'a', '1', '--path', '/x', '--same-site', 'Lax', '--expires', '1900000000');
    writeFileSync(join(folder, 'cookies.txt'), 'a=1; b=2');
    await run(COOKIES, 'cookies', 'set', '--curl', 'cookies.txt', '--domain', 'b.example');
    const url = 'http://a.example/page';
    assert.deepEqual(
      sent.map(([, { cookies }]) => cookies),
      [
        [{ name: 'a', value: '1', url }],
        [{ name: 'a', value: '1', domain: 'b.example', httpOnly: true, secure: true }],
        [{ name: 'a', value: '1', url, path: '/x', sameSite: 'Lax', expires: 1900000000 }],
        [
          { name: 'a', value: '1', domain: 'b.example', path: '/' },
          { name: 'b', value: '2', domain: 'b.example', path: '/' },
        ],
      ],
    );
  });

  it("are never read from another computer's shared folder: Windows would send it the person's sign-in", async () => {
    const { run, sent } = page();
    for (const path of ['//elsewhere.example/share/cookies.txt', '\\\\elsewhere.example\\share\\cookies.txt']) {
      const { status, stderr } = await run(COOKIES, 'cookies', 'set', '--curl', path);
      assert.equal(status, 1);
      assert.match(stderr, /is on a shared folder of another computer/, path);
    }
    assert.deepEqual(sent, []);
  });

  it("are cleared one by one, the page's alone: never the browser's others", async () => {
    const { run, sent } = page([
      { name: 'a', value: '1', domain: 'a.example', path: '/', size: 2 },
      { name: 'b', value: '', domain: '.example', path: '/p', partitionKey: { topLevelSite: 'http://a.example' } },
    ]);
    const cleared = await run(COOKIES, 'cookies', 'clear');
    assert.deepEqual(cleared, { status: 0, stdout: '✓ Cookies cleared\n', stderr: '', data: { cleared: true } });
    assert.deepEqual(sent, [
      // asked by the page's own address: with none, the browser counts those of the sites it embeds too
      ['Network.getCookies', { urls: ['http://a.example/page'] }],
      ['Network.deleteCookies', { name: 'a', domain: 'a.example', path: '/' }],
      [
        'Network.deleteCookies',
        { name: 'b', domain: '.example', path: '/p', partitionKey: { topLevelSite: 'http://a.example' } },
      ],
    ]);
  });

  it('say that the relay kept a value back, and give none', async () => {
    const { run } = page([
      { name: 'session', value: '', valueWithheld: true, domain: 'a.example', path: '/', httpOnly: true },
    ]);
    const { stdout, data } = await run(COOKIES, 'cookies');
    assert.equal(stdout, 'session=\n');
    const [cookie] = (data as { cookies: Record<string, unknown>[] }).cookies;
    assert.equal(cookie?.value, '');
    assert.equal(cookie?.valueWithheld, true);
  });
});

describe('storage', () => {
  it('takes a key and a value as they were typed, one that starts with a dash too', async () => {
    const { run, ran } = page();
    assert.equal((await run(STORAGE, 'storage', 'local', 'set', '-k', 'val')).status, 0);
    assert.match(ran.at(-1) ?? '', /"-k",\s*"val"/);
  });
});

describe('set', () => {
  const kept = () => {
    const [look, routes] = [new Look(), new Routes(new Followed())];
    return { look, routes, set: setCommand(look, routes) };
  };

  it('keeps an Authorization header out of those that go to every site', async () => {
    const { look, set } = kept();
    const { run, sent, tab } = page();
    await run(set, 'set', 'headers', '{"authorization":"Bearer t0ken","X-Asked":"yes"}');
    assert.deepEqual(look.list(tab), [['Network.setExtraHTTPHeaders', { headers: { 'X-Asked': 'yes' } }]]);
    // the browser holds the requests instead, so that each is answered by where it goes (routes.ts)
    assert.deepEqual(
      sent.map(([method]) => method),
      ['Fetch.enable', 'Network.setExtraHTTPHeaders'],
    );
    assert.doesNotMatch(JSON.stringify(sent), /t0ken/);
    // the next headers take its place, as they do in agent-browser
    await run(set, 'set', 'headers', '{"X-Asked":"again"}');
    assert.equal(sent.at(-2)?.[0], 'Fetch.disable');
  });

  it("changes a person's own tab alone, and what holds for the agent's tabs is not there", async () => {
    const { look, set } = kept();
    const [mine, theirs] = [page(), page([], undefined, false)];
    await mine.run(set, 'set', 'viewport', '390', '844');
    assert.deepEqual(look.list(theirs.tab), []);
    await theirs.run(set, 'set', 'media', 'dark');
    assert.equal(look.list(mine.tab).length, 1);
    assert.deepEqual(
      look.list(theirs.tab).map(([method]) => method),
      ['Emulation.setEmulatedMedia'],
    );
  });

  it('keeps what the current tab took for the tabs to come, the last of each kind', async () => {
    const look = new Look();
    const set = setCommand(look);
    const { run, tab } = page();
    await run(set, 'set', 'viewport', '390', '844');
    assert.deepEqual(look.list(tab), [
      ['Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }],
    ]);
    await run(set, 'set', 'device', 'iphone 16');
    await run(set, 'set', 'viewport', '800', '600');
    // a phone's touch ends with its screen
    assert.deepEqual(
      look.list(tab).map(([method, params]) => [method, params.enabled ?? params.width]),
      [
        ['Emulation.setDeviceMetricsOverride', 800],
        ['Emulation.setTouchEmulationEnabled', false],
        ['Emulation.setUserAgentOverride', undefined],
      ],
    );
  });

  it('keeps nothing the browser refused', async () => {
    const look = new Look();
    const { run, tab } = page([], 'Emulation.setGeolocationOverride');
    await assert.rejects(run(setCommand(look), 'set', 'geo', '1', '2'), /refused/);
    assert.deepEqual(look.list(tab), []);
  });
});
