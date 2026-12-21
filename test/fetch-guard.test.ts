// A paired agent's network mocks (0.14.0): which paused requests it hears, which the relay answers itself, and what
// its answers may change on a Read site, a Write site and a Write site before its first change is allowed.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Site } from '../extension/src/protocol.ts';
import { FetchGuard, hasMethodOverride } from '../src/relay/fetch-guard.ts';
import { covers } from '../src/relay/grant.ts';
import { commandWithoutCookies } from '../src/relay/policy.ts';

const CRM: Site = { host: 'crm.example.com', write: true };
const DOCS: Site = { host: 'docs.example.com', write: false };

/** my-agent's guard over crm.example.com (Write) and docs.example.com (Read); crm's first change allowed or not. */
function guardOf(allowed: { crm: boolean }) {
  const sites = [CRM, DOCS];
  return new FetchGuard(
    'my-agent',
    (host) => sites.find((site) => covers(site.host, host)),
    (site) => site === CRM.host && allowed.crm,
  );
}

const paused = (requestId: string, url: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  request: { url, method: 'GET', headers: { Accept: '*/*' } },
  frameId: 'F1',
  resourceType: 'XHR',
  ...extra,
});

describe('the paused requests a pairing hears (AT2)', () => {
  it('shows a pause of a kept site alone, and answers the others itself in their session', () => {
    const guard = guardOf({ crm: true });
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', paused('R1', 'https://crm.example.com/api')), 'show');
    assert.deepEqual(guard.heard('S1', 'Fetch.requestPaused', paused('R2', 'https://cdn.other.example/x.js')), {
      answer: { method: 'Fetch.continueRequest', params: { requestId: 'R2' } },
    });
    assert.deepEqual(
      guard.heard(
        'S1',
        'Fetch.requestPaused',
        paused('R3', 'https://cdn.other.example/y', { responseStatusCode: 200 }),
      ),
      { answer: { method: 'Fetch.continueResponse', params: { requestId: 'R3' } } },
    );
    // a response that failed is at the response stage too: it fails as it came, with the same reason
    assert.deepEqual(
      guard.heard(
        'S1',
        'Fetch.requestPaused',
        paused('R10', 'https://cdn.other.example/z', { responseErrorReason: 'ConnectionReset' }),
      ),
      { answer: { method: 'Fetch.failRequest', params: { requestId: 'R10', errorReason: 'ConnectionReset' } } },
    );
    assert.equal(guard.heard('S1', 'Network.requestWillBeSent', paused('R4', 'https://cdn.other.example/')), undefined);
    // a subdomain of a kept site is on it; a name that only ends like it is not
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', paused('R5', 'https://app.crm.example.com/')), 'show');
    assert.ok(guard.heard('S1', 'Fetch.requestPaused', paused('R6', 'https://notcrm.example.com/')) !== 'show');
    // a tab that left the sites hears no pause, even of a kept site; an address with no host is no site
    assert.ok(guard.heard('S1', 'Fetch.requestPaused', paused('R7', 'https://crm.example.com/'), false) !== 'show');
    assert.ok(guard.heard('S1', 'Fetch.requestPaused', paused('R8', 'data:text/plain,x')) !== 'show');
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', { request: { url: 'https://crm.example.com/' } }), 'hide');
  });

  it("keeps a pause on Tabrika's own port from the agent, on a kept site too (0.18.0)", () => {
    const guard = new FetchGuard(
      'my-agent',
      (host) => (host === 'localhost' ? { host, write: true } : undefined),
      () => true,
      8456,
    );
    const goesOn = (requestId: string) => ({ answer: { method: 'Fetch.continueRequest', params: { requestId } } });
    assert.deepEqual(
      guard.heard('S1', 'Fetch.requestPaused', paused('R1', 'http://localhost:8456/pair')),
      goesOn('R1'),
    );
    assert.match(
      String(guard.refusal('S1', 'Fetch.fulfillRequest', { requestId: 'R1', responseCode: 200 })),
      /only on a request Tabrika showed it/,
    );
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', paused('R2', 'http://localhost:3000/')), 'show');
  });

  it('runs an answer on a request it was shown, in that session, once', () => {
    const guard = guardOf({ crm: true });
    guard.heard('S1', 'Fetch.requestPaused', paused('R1', 'https://crm.example.com/api'));
    guard.heard('S1', 'Fetch.requestPaused', paused('R2', 'https://cdn.other.example/x.js'));
    const fulfil = { requestId: 'R1', responseCode: 200, responseHeaders: [], body: '' };
    assert.equal(guard.refusal('S1', 'Fetch.fulfillRequest', fulfil), undefined);
    const notShown =
      'tabrika: my-agent may use Fetch.fulfillRequest only on a request Tabrika showed it in this tab: a Fetch.requestPaused or Fetch.authRequired on one of its sites';
    assert.equal(guard.refusal('S1', 'Fetch.fulfillRequest', { ...fulfil, requestId: 'R2' }), notShown);
    assert.equal(guard.refusal('S2', 'Fetch.fulfillRequest', fulfil), notShown, 'another session');
    assert.equal(guard.refusal('S1', 'Fetch.fulfillRequest', { ...fulfil, requestId: 7 }), notShown);
    // the same id paused in another session is kept apart
    guard.heard('S2', 'Fetch.requestPaused', paused('R1', 'https://crm.example.com/api'));
    guard.answered('S2', fulfil);
    assert.equal(guard.refusal('S1', 'Fetch.fulfillRequest', fulfil), undefined, 'still waits in S1');
    assert.equal(guard.refusal('S2', 'Fetch.fulfillRequest', fulfil), notShown, 'answered in S2');
    guard.answered('S1', fulfil);
    assert.equal(guard.refusal('S1', 'Fetch.fulfillRequest', fulfil), notShown, 'answered once');
    for (const method of ['Fetch.continueResponse', 'Fetch.failRequest', 'Fetch.continueWithAuth']) {
      guard.heard('S1', 'Fetch.requestPaused', paused('R9', 'https://docs.example.com/a'));
      assert.equal(guard.refusal('S1', method, { requestId: 'R9' }), undefined, method);
    }
    assert.match(
      String(guard.refusal('S1', 'Fetch.continueResponse', { requestId: 'R9', binaryResponseHeaders: 'eA==' })),
      /binaryResponseHeaders/,
    );
  });

  it('shows a sign-in ask of a kept site, whose answer runs, and gives the browser its own answer to the others', () => {
    const guard = guardOf({ crm: false });
    const challenge = { source: 'Server', origin: 'https://docs.example.com', scheme: 'basic', realm: 'x' };
    const ask = (requestId: string, url: string) => ({ requestId, request: { url }, authChallenge: challenge });
    assert.equal(guard.heard('S1', 'Fetch.authRequired', ask('A1', 'https://docs.example.com/private')), 'show');
    const credentials = { response: 'ProvideCredentials', username: 'someone', password: 'not-a-secret' };
    assert.equal(
      guard.refusal('S1', 'Fetch.continueWithAuth', { requestId: 'A1', authChallengeResponse: credentials }),
      undefined,
    );
    assert.deepEqual(guard.heard('S1', 'Fetch.authRequired', ask('A2', 'https://cdn.other.example/')), {
      answer: {
        method: 'Fetch.continueWithAuth',
        params: { requestId: 'A2', authChallengeResponse: { response: 'Default' } },
      },
    });
  });

  it('sends no cookie in the response headers of an answer, whatever their form', () => {
    const headers = [
      { name: 'Content-Type', value: 'text/plain' },
      { name: 'Set-Cookie', value: 'session=x' },
      { name: 'set-cookie', value: 'other=y' },
    ];
    for (const method of ['Fetch.continueResponse', 'Fetch.fulfillRequest']) {
      assert.deepEqual(
        commandWithoutCookies(method, { requestId: 'R1', responseCode: 200, responseHeaders: headers }),
        { requestId: 'R1', responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }] },
        method,
      );
    }
    assert.deepEqual(
      commandWithoutCookies('Fetch.continueResponse', { requestId: 'R1', responseHeaders: { 'Set-Cookie': 'a=b' } }),
      { requestId: 'R1', responseHeaders: {} },
    );
    assert.deepEqual(commandWithoutCookies('Fetch.continueResponse', { requestId: 'R1' }), { requestId: 'R1' });
  });
});

describe('what an answer may change (AT3)', () => {
  it('on a Read site: no method but GET, HEAD and OPTIONS, no body, no method-override header, no other host', () => {
    const guard = guardOf({ crm: true });
    guard.heard('S1', 'Fetch.requestPaused', paused('D1', 'https://docs.example.com/page'));
    const refused = (params: Record<string, unknown>) => guard.refusal('S1', 'Fetch.continueRequest', params);
    assert.equal(
      refused({ requestId: 'D1', method: 'POST' }),
      'tabrika: my-agent may not make a request for docs.example.com a POST: docs.example.com is Read',
    );
    assert.equal(
      refused({ requestId: 'D1', postData: 'eA==' }),
      'tabrika: my-agent may not send postData to docs.example.com: docs.example.com is Read',
    );
    assert.equal(
      refused({ requestId: 'D1', headers: [{ name: 'X-HTTP-Method-Override', value: 'DELETE' }] }),
      'tabrika: my-agent may not send a method-override header to docs.example.com: docs.example.com is Read',
    );
    assert.equal(
      refused({ requestId: 'D1', url: 'https://crm.example.com/x' }),
      'tabrika: my-agent may not send a request for docs.example.com to another address: Fetch.continueRequest keeps it on docs.example.com',
    );
    assert.match(String(refused({ requestId: 'D1', url: 'file:///etc/hosts' })), /to another address/);
    assert.match(String(refused({ requestId: 'D1', headers: [{ name: 'Host', value: 'other.example' }] })), /Host/);
    assert.equal(refused({ requestId: 'D1', headers: [{ name: 'X-Test', value: '1' }] }), undefined);
    for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(refused({ requestId: 'D1', method }), undefined);
    assert.equal(refused({ requestId: 'D1', url: 'http://docs.example.com:8080/other' }), undefined, 'its own host');
  });

  it('on a Write site: a POST only once the person allowed its first change', () => {
    const allowed = { crm: false };
    const guard = guardOf(allowed);
    guard.heard('S1', 'Fetch.requestPaused', paused('C1', 'https://crm.example.com/api'));
    const post = { requestId: 'C1', method: 'POST', postData: 'eA==' };
    assert.equal(
      guard.refusal('S1', 'Fetch.continueRequest', post),
      'tabrika: my-agent may not make a request for crm.example.com a POST: the person has not allowed its first change on crm.example.com yet; it asks them when the page first changes it',
    );
    allowed.crm = true;
    assert.equal(guard.refusal('S1', 'Fetch.continueRequest', post), undefined);
    assert.equal(
      guard.refusal('S1', 'Fetch.continueRequest', {
        requestId: 'C1',
        headers: [{ name: 'x-method-override', value: 'PUT' }],
      }),
      undefined,
    );
  });

  it("never sends a request to Tabrika's own port, and keeps an address and a local name exactly", () => {
    const sites = ['localhost', '[fd00::1]', 'nas'].map((host) => ({ host, write: true }));
    const guard = new FetchGuard(
      'my-agent',
      (host) => sites.find((site) => covers(site.host, host)),
      () => true,
      4321,
    );
    const to = (id: string, url: string) =>
      guard.refusal('S1', 'Fetch.continueRequest', { requestId: id, url, method: 'POST', postData: 'e30=' });
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', paused('R1', 'http://localhost:3000/api')), 'show');
    assert.equal(
      to('R1', 'http://localhost:4321/pair'),
      "tabrika: my-agent may not open port 4321: it is Tabrika's own",
    );
    assert.equal(to('R1', 'http://localhost:3001/api'), undefined);
    assert.equal(guard.heard('S1', 'Fetch.requestPaused', paused('R2', 'http://[fd00::1]/api')), 'show');
    assert.match(String(to('R2', 'http://[fd00::2]/api')), /to another address/);
    assert.ok(guard.heard('S1', 'Fetch.requestPaused', paused('R3', 'http://[fd00::2]/')) !== 'show');
    assert.ok(guard.heard('S1', 'Fetch.requestPaused', paused('R4', 'http://x.nas/')) !== 'show');
  });

  it('reads a method-override header by any of its names, in any case, from a list or an object', () => {
    for (const name of ['X-HTTP-Method-Override', 'x-http-method', 'X-METHOD-OVERRIDE', ' X-Http-Method ']) {
      assert.equal(hasMethodOverride({ [name]: 'DELETE' }), true, name);
      assert.equal(hasMethodOverride([{ name, value: 'DELETE' }]), true, name);
    }
    for (const headers of [{ 'X-Test': '1' }, [{ name: 'X-Method', value: 'x' }], undefined, 'X-HTTP-Method: GET']) {
      assert.equal(hasMethodOverride(headers), false, JSON.stringify(headers));
    }
  });
});
