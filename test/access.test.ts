// Who signed in to a hub (broker/src/access.ts): a token of each kind that must be refused, each alone, beside the one
// that holds. Every other claim of a refused token is right, so the test fails when its own rule is taken out.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { accessOf, signedIn, TeamKeys } from '../broker/src/access.ts';
import { AUDIENCE, FakeTeam, newKey } from './access-team.ts';

const START = Date.parse('2026-12-21T08:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** One key for the whole file: making one takes a while. */
const [KEY, OTHER_KEY] = [newKey('key-1'), newKey('key-2')];

function setup() {
  const clock = { now: START };
  const team = new FakeTeam('team-a', [KEY]);
  const keys = new TeamKeys(team.domain, team.fetch, () => clock.now);
  const access = { team: team.domain, audience: AUDIENCE };
  const check = (headers: Record<string, string>) => signedIn(new Headers(headers), access, keys, clock.now);
  /** What a request whose Access header holds this token gets: its email, or why not. */
  const said = async (token: string): Promise<string> => {
    const answer = await check({ 'cf-access-jwt-assertion': token });
    return 'why' in answer ? answer.why : answer.email;
  };
  /** The same for a token of the team's own first key, with these claims changed. */
  const claiming = (more: Record<string, unknown>, head: Record<string, unknown> = {}) =>
    said(team.token(team.claims(clock.now, more), { head }));
  return { clock, team, check, said, claiming };
}

describe('the email sign-in of a hub', () => {
  it('takes a token of the team, for this application, and gives its email and its end', async () => {
    const { team, check, claiming } = setup();
    const token = team.token(team.claims(START));
    const until = START + 24 * HOUR;
    assert.deepEqual(await check({ 'cf-access-jwt-assertion': token }), { email: 'ana@example.com', until });
    assert.deepEqual(await check({ cookie: `a=b; CF_Authorization=${token}; c=d` }), {
      email: 'ana@example.com',
      until,
    });
    assert.equal(await claiming({ email: ' Ana@Example.com ' }), 'ana@example.com');
    assert.equal(await claiming({ aud: AUDIENCE }), 'ana@example.com', 'one audience, not in a list');
    assert.equal(await claiming({ aud: ['another', AUDIENCE] }), 'ana@example.com');
    assert.equal(await claiming({ nbf: undefined, iat: undefined }), 'ana@example.com');
  });

  it('refuses a token nobody signed, or signed as something else', async () => {
    const { team, said, claiming } = setup();
    const claims = team.claims(START);
    const [head, body, signature = ''] = team.token(claims).split('.');
    assert.equal(await said(`${head}.${body}`), 'not a signed token');
    assert.equal(await said(`${head}.${body}.`), 'not a signed token');
    assert.equal(await said(team.unsigned(claims)), 'not a signed token');
    assert.equal(await said(team.unsigned(claims, signature)), 'another kind of signature');
    assert.equal(await said(team.confused(claims)), 'another kind of signature');
    for (const alg of ['rs256', 'RS512', 'PS256', 'ES256', undefined]) {
      assert.equal(await claiming({}, { alg }), 'another kind of signature', String(alg));
    }
    assert.equal(await claiming({ custom: 'x'.repeat(9_000) }), 'not a signed token', 'longer than any of Access');
    assert.equal(await said(''), 'not a signed token');
    assert.equal(await said('a.b.c'), 'not read');
  });

  it('refuses a token signed by another key, or changed after it was signed', async () => {
    const { team, said } = setup();
    const claims = team.claims(START);
    const forged = team.token(claims, { key: { ...OTHER_KEY, kid: KEY.kid } });
    assert.equal(await said(forged), 'not signed by it');
    const [head, , signature] = team.token(claims).split('.');
    const changed = Buffer.from(JSON.stringify({ ...claims, email: 'mallory@example.com' })).toString('base64url');
    assert.equal(await said(`${head}.${changed}.${signature}`), 'not signed by it');
    assert.equal(await said(team.token(claims, { head: { kid: undefined } })), 'no key named');
    assert.equal(await said(team.token(claims, { head: { crit: ['exp'] } })), 'no key named');
  });

  it('never reads a key a token brings with it', async () => {
    const { team, said } = setup();
    const jwk = OTHER_KEY.open.export({ format: 'jwk' });
    const own = team.token(team.claims(START), {
      key: OTHER_KEY,
      head: { jwk, jku: 'https://evil.example/keys', x5u: 'https://evil.example/cert' },
    });
    assert.equal(await said(own), 'a key this team does not have');
    assert.deepEqual(
      [...new Set(team.asked.map(({ url }) => url))],
      ['https://team-a.cloudflareaccess.com/cdn-cgi/access/certs'],
    );
  });

  it('refuses a token of another team or another application', async () => {
    const { claiming } = setup();
    for (const iss of [
      'https://team-b.cloudflareaccess.com',
      'https://team-a.cloudflareaccess.com/',
      'https://team-a.cloudflareaccess.com.evil.example',
      'http://team-a.cloudflareaccess.com',
      'team-a.cloudflareaccess.com',
      undefined,
    ]) {
      assert.equal(await claiming({ iss }), 'another team', String(iss));
    }
    for (const aud of [`${AUDIENCE}0`, [AUDIENCE.slice(1)], [], [[AUDIENCE]], { 0: AUDIENCE }, undefined]) {
      assert.equal(await claiming({ aud }), 'another application', JSON.stringify(aud));
    }
  });

  it('refuses a token past its end, one with none, and one that starts over a minute from now', async () => {
    const { claiming } = setup();
    const now = START / 1000;
    for (const exp of [now, now - 1, '9999999999', undefined]) assert.equal(await claiming({ exp }), 'over', `${exp}`);
    assert.equal(await claiming({ exp: now + 1 }), 'ana@example.com');
    for (const name of ['nbf', 'iat']) {
      assert.equal(await claiming({ [name]: now + 61 }), 'not begun', name);
      assert.equal(await claiming({ [name]: String(now) }), 'not begun', name);
      assert.equal(await claiming({ [name]: now + 60 }), 'ana@example.com', name);
    }
  });

  it('refuses a token with no email, or with more than one', async () => {
    const { claiming } = setup();
    for (const email of [
      undefined,
      '',
      ' ',
      'ana',
      ['ana@example.com', 'mallory@example.com'],
      ['ana@example.com'],
      'ana@example.com, mallory@example.com',
      'ana@example.com;mallory@example.com',
      'ana@example.com mallory@example.com',
      'ana@example.com\nmallory',
      'Ana <ana@example.com>',
      'ana@mallory@example.com',
      `${'a'.repeat(250)}@example.com`,
    ]) {
      assert.equal(await claiming({ email }), 'no one email', JSON.stringify(email));
    }
  });

  it('reads no email but the one in the token', async () => {
    const { check } = setup();
    const email = 'ana@example.com';
    assert.deepEqual(await check({ 'cf-access-authenticated-user-email': email, 'x-forwarded-email': email }), {
      why: 'no token',
    });
  });

  it('refuses a header that does not hold, beside a good cookie, and two cookies', async () => {
    const { team, check } = setup();
    const good = `CF_Authorization=${team.token(team.claims(START))}`;
    const over = team.token(team.claims(START, { exp: START / 1000 - 1 }));
    assert.deepEqual(await check({ 'cf-access-jwt-assertion': over, cookie: good }), { why: 'over' });
    assert.deepEqual(await check({ 'cf-access-jwt-assertion': '', cookie: good }), { why: 'not a signed token' });
    assert.deepEqual(await check({ cookie: `CF_Authorization=${over}; ${good}` }), { why: 'no token' });
    assert.deepEqual(await check({ cookie: good.toLowerCase() }), { why: 'no token' });
  });

  it('keeps the keys an hour, and reads them again for an unknown one at most once a minute', async () => {
    const { clock, team, said, claiming } = setup();
    assert.equal(await claiming({}), 'ana@example.com');
    const unknown = team.token(team.claims(START), { key: OTHER_KEY });
    assert.equal(await said(unknown), 'a key this team does not have');
    assert.equal(team.asked.length, 1, 'its keys were read just now');
    clock.now += MINUTE;
    assert.equal(await said(unknown), 'a key this team does not have');
    assert.equal(await said(unknown), 'a key this team does not have');
    assert.equal(team.asked.length, 2, 'asked twice in a minute, it is looked for once');
    team.keys = [OTHER_KEY, KEY];
    clock.now += MINUTE;
    assert.equal(await said(unknown), 'ana@example.com', 'Access changed its key');
    assert.equal(team.asked.length, 3);
    clock.now += HOUR - 1;
    assert.equal(await claiming({}), 'ana@example.com');
    assert.equal(team.asked.length, 3);
    clock.now += 1;
    team.keys = [KEY];
    assert.equal(await said(unknown), 'a key this team does not have', 'a key taken off the list opens nothing');
    assert.equal(team.asked.length, 4);
  });

  it('follows no redirect to other keys, and takes no key that is not RSA of 2048 bits or more', async () => {
    const { clock, team, claiming } = setup();
    const refuses = async (answers: FakeTeam['answers'], what: string) => {
      team.answers = answers;
      clock.now += HOUR;
      assert.equal(await claiming({}), 'a key this team does not have', what);
    };
    const jwk = { kid: KEY.kid, ...KEY.open.export({ format: 'jwk' }) };
    await refuses(() => Response.redirect('https://evil.example/keys', 302), 'a redirect');
    assert.ok(team.asked.every(({ redirect }) => redirect === 'manual'));
    await refuses(() => Response.json({ keys: [jwk] }, { status: 500 }), 'an error');
    await refuses(() => new Response('<html>'), 'a page');
    await refuses(() => Response.json({ keys: { 0: jwk } }), 'no list');
    await refuses(() => Promise.reject(new Error('silent')), 'silence');
    await refuses(() => Response.json({ keys: [{ ...jwk, kty: 'oct', k: 'AAAA' }] }), 'a shared secret');
    await refuses(() => Response.json({ keys: [{ ...jwk, alg: 'RS512' }] }), 'another algorithm');
    await refuses(() => Response.json({ keys: [{ ...jwk, use: 'enc' }] }), 'a key to encrypt');
    const small = newKey(KEY.kid, 1024);
    team.keys = [small];
    await refuses(undefined, 'a small key');
    team.keys = [KEY];
    clock.now += MINUTE;
    assert.equal(await claiming({}), 'ana@example.com');
  });

  it('waits 10 seconds after a failed read, and serves nobody without keys', async () => {
    const { clock, team } = setup();
    const keys = new TeamKeys(team.domain, team.fetch, () => clock.now);
    team.answers = () => new Response('', { status: 503 });
    assert.equal(await keys.ready(), false);
    assert.equal(await keys.ready(), false);
    assert.equal(await keys.find(KEY.kid), undefined);
    assert.equal(team.asked.length, 1);
    team.answers = undefined;
    clock.now += 10_000;
    assert.equal(await keys.ready(), true);
    assert.equal(team.asked.length, 2);
  });

  it('needs both settings, and a team that is one bare Cloudflare Access domain', () => {
    const team = 'team-a.cloudflareaccess.com';
    assert.deepEqual(accessOf({ ACCESS_TEAM: team, ACCESS_AUD: AUDIENCE }), { team, audience: AUDIENCE });
    assert.equal(accessOf({}), 'none');
    assert.equal(accessOf({ ACCESS_TEAM: team }), 'none');
    assert.equal(accessOf({ ACCESS_AUD: AUDIENCE }), 'none');
    assert.equal(accessOf({ ACCESS_TEAM: team, ACCESS_AUD: '' }), 'none');
    for (const wrong of [
      `https://${team}`,
      `${team}/`,
      `${team}:8443`,
      `${team}.evil.example`,
      `evil.example/${team}`,
      `user@${team}`,
      'cloudflareaccess.com',
      '.cloudflareaccess.com',
      'a.b.cloudflareaccess.com',
      'team-a',
      `${team}\n`,
    ]) {
      assert.equal(accessOf({ ACCESS_TEAM: wrong, ACCESS_AUD: AUDIENCE }), 'wrong', JSON.stringify(wrong));
    }
    assert.equal(accessOf({ ACCESS_TEAM: team, ACCESS_AUD: `${AUDIENCE} ` }), 'wrong');
  });
});
