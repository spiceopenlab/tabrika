// Signing in to a site over HTTP (`set headers`, `set credentials`), end to end, on the rig's real Chrome behind the real
// relay, run as an agent runs `tabrika` (TABRIKA_DRIVER=own): the site gets it from the agent and from its own pages, and
// from no one else, whatever a page of another site does to have the site answer it as the agent; and nothing of it is
// left in the browser once the agent is gone. `127.0.0.1` and `localhost` are two sites on the same fixtures.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { until } from '../helpers.ts';
import { Rig, withChrome } from './rig.ts';

const TOKEN = 'Bearer t0ken';

describe('an agent that signs in to a site', withChrome, () => {
  let rig: Rig;
  let origin: string;
  let elsewhere: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
    elsewhere = origin.replace('127.0.0.1', 'localhost');
  });
  after(() => rig?.stop());

  const agent = (name: string) => {
    const said = async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli(args, name);
      assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
      return stdout;
    };
    /** What a site says it was sent, as the page or the frame in it shows the site's answer. */
    const sent = async (url: string, frame = false) => {
      await said('open', url);
      if (frame) {
        await said('wait', '300');
        await said('frame', '#held');
      }
      return JSON.parse(await said('get', 'text', 'body')) as { path: string; headers: Record<string, string> };
    };
    return { said, sent };
  };
  /** Whether each request for this path came signed, once there is one. */
  const signed = async (path: string, host = origin): Promise<boolean[]> => {
    const asked = () => rig.fixtures.asked.filter(({ url }) => `http://${url}` === `${host}${path}`);
    await until(() => asked().length > 0 || undefined, `${host}${path} to be asked for`, 5000);
    return asked().map((each) => each.signed);
  };

  /** Each way a page has to ask an address for something: a script that does it, by its name. */
  const ways: Record<string, (url: string) => string> = {
    fetch: (url) => `fetch('${url}', { mode: 'no-cors' }).catch(() => {}); 1`,
    post: (url) => `fetch('${url}', { mode: 'no-cors', method: 'POST', body: 'a=1' }).catch(() => {}); 1`,
    image: (url) => `new Image().src = '${url}'; 1`,
    script: (url) => `document.head.append(Object.assign(document.createElement('script'), { src: '${url}' })); 1`,
    frame: (url) => `document.body.append(Object.assign(document.createElement('iframe'), { src: '${url}' })); 1`,
    form: (url) =>
      `{ const form = document.createElement('form'); form.method = 'post'; form.action = '${url}';
         document.body.append(form); form.submit(); } 1`,
    link: (url) =>
      `{ const a = document.createElement('a'); a.href = '${url}'; document.body.append(a); a.click(); } 1`,
    bare: (url) =>
      `{ const a = document.createElement('a'); a.href = '${url}'; a.rel = 'noreferrer'; document.body.append(a); a.click(); } 1`,
    beacon: (url) => `navigator.sendBeacon('${url}', 'a=1'); location.href = '/next'; 1`,
  };

  it('sends its headers to the site it was told for, and to no other the page embeds or goes to', async () => {
    const { said, sent } = agent('drv-sign');
    const inFrame = (kind: string, path: string) => `${origin}/around?${kind}=${encodeURIComponent(path)}`;

    await said('open', `${origin}/locate`);
    await said('set', 'headers', JSON.stringify({ Authorization: TOKEN, 'X-Asked': 'yes' }));
    const both = { authorization: TOKEN, 'x-asked': 'yes' };
    assert.deepEqual((await sent(`${origin}/api/x`)).headers, both);
    await said('reload');
    assert.deepEqual(JSON.parse(await said('get', 'text', 'body')).headers, both);
    assert.deepEqual((await sent(inFrame('same', '/api/x'), true)).headers, both);
    // the other headers go everywhere, as agent-browser sends them all
    assert.deepEqual((await sent(inFrame('other', '/api/x'), true)).headers, { 'x-asked': 'yes' });
    const away = `${origin}/api/moved?to=${encodeURIComponent(`${elsewhere}/api/x`)}`;
    assert.deepEqual((await sent(away)).headers, { 'x-asked': 'yes' });
    // sent on to the other site and back, it comes as whoever it was there
    const round = `${elsewhere}/api/moved?to=${encodeURIComponent(`${origin}/api/x`)}`;
    const there = `${origin}/api/moved?to=${encodeURIComponent(round)}`;
    assert.deepEqual((await sent(there)).headers, { 'x-asked': 'yes' });
    // the agent goes on to the other site itself: that one is not sent it either
    assert.deepEqual((await sent(`${elsewhere}/api/x`)).headers, { 'x-asked': 'yes' });
    assert.deepEqual((await sent(`${origin}/api/x`)).headers, both);
    // set there again, it is that site's
    await said('open', `${elsewhere}/locate`);
    await said('set', 'headers', JSON.stringify({ Authorization: TOKEN }));
    assert.deepEqual((await sent(`${elsewhere}/api/x`)).headers, { authorization: TOKEN });
    assert.deepEqual((await sent(`${origin}/api/x`)).headers, {});
    await said('set', 'headers', '{}');
    assert.deepEqual((await sent(`${elsewhere}/api/x`)).headers, {});
  });

  it("signs what the site's own pages ask it, in each way a page has", async () => {
    const { said } = agent('drv-own');
    await said('open', `${origin}/locate`);
    await said('set', 'headers', JSON.stringify({ Authorization: TOKEN }));
    for (const [way, script] of Object.entries(ways)) {
      // a page that hides where it is from as it goes cannot be told from a stranger's
      const known = way !== 'bare';
      await said('open', `${origin}/locate`);
      const path = `/api/x?own-${way}`;
      await said('eval', script(`${origin}${path}`));
      assert.deepEqual(await signed(path), [known], way);
    }
    // the agent says it once more itself, and then it goes signed
    await said('open', `${origin}/locate`);
    await said('eval', ways.bare?.(`${origin}/api/x?again`) ?? '');
    assert.deepEqual(await signed('/api/x?again'), [false]);
    await said('wait', '300');
    await said('reload');
    assert.deepEqual(await signed('/api/x?again'), [false, true]);
    await said('open', `${origin}/api/x?later`);
    await said('back');
    // the browser may show the page it kept, or ask for it again
    assert.match(await said('get', 'text', 'body'), /"authorization":"Bearer t0ken"/);
    const [first, ...others] = await signed('/api/x?again');
    assert.deepEqual([first, others.every((each) => each)], [false, true]);
  });

  it('gives nothing to a page of another site that asks the signed-in one', async () => {
    const { said } = agent('drv-lured');
    const before = rig.fixtures.asked.length;
    for (const [kind, set, path] of [
      ['token', ['set', 'headers', JSON.stringify({ Authorization: TOKEN })], '/api/x'],
      ['password', ['set', 'credentials', 'ana', 'open'], '/api/private'],
    ] as const) {
      await said('open', `${origin}/api/x`);
      await said(...set);
      await said('open', `${origin}${path}?${kind}`);
      assert.deepEqual(await signed(`${path}?${kind}`), [true], kind);
      for (const [way, script] of Object.entries(ways)) {
        await said('open', `${elsewhere}/locate?${kind}-${way}`);
        const lure = `${path}?${kind}-${way}`;
        await said('eval', script(`${origin}${lure}`));
        const came = await signed(lure);
        assert.ok(came.length > 0 && came.every((each) => !each), `${kind} ${way}: ${came}`);
      }
      await said('set', 'headers', '{}');
    }
    const asked = rig.fixtures.asked.slice(before).filter(({ url }) => url.startsWith('localhost'));
    assert.ok(asked.length > 0 && asked.every((each) => !each.signed), 'the other site itself is sent nothing');
  });

  it('leaves its password nowhere in the browser', async () => {
    const { said, sent } = agent('drv-pass');
    await said('open', `${origin}/locate`);
    await said('set', 'credentials', 'ana', 'open');
    const basic = `Basic ${Buffer.from('ana:open').toString('base64')}`;
    assert.equal((await sent(`${origin}/api/private`)).headers.authorization, basic);
    // another site that asks too is asked by the browser itself, as if none were set: nothing is sent to it. The frame
    // comes once the page is loaded, as the page's load waits for whoever answers the browser
    await said('open', `${origin}/locate`);
    await said('eval', ways.frame?.(`${elsewhere}/api/private?embedded`) ?? '');
    assert.deepEqual(await signed('/api/private?embedded', elsewhere), [false]);
    // the cookies the browser holds for the site still go with its requests
    await said('open', `${origin}/api/cookie`);
    const { cookies } = (await sent(`${origin}/api/x?cookies`)) as unknown as { cookies: string[] };
    assert.deepEqual([...cookies].sort(), ['plain', 'session']);
    // a wrong password ends in the site's refusal, not in asking for ever
    await said('set', 'credentials', 'ana', 'shut');
    assert.equal((await sent(`${origin}/api/private`)).path, '/api/private');
    await said('set', 'credentials', 'ana', 'open');
    assert.equal((await sent(`${origin}/api/private?last`)).headers.authorization, basic);
    // the person's own tab is asked for one, while the agent is at work and after it went
    await rig.bridge.personTab(`${origin}/api/private?during`);
    assert.deepEqual(await signed('/api/private?during'), [false]);
    await said('done');
    await rig.bridge.personTab(`${origin}/api/private?after`);
    assert.deepEqual(await signed('/api/private?after'), [false]);
  });
});
