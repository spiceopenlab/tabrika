import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL } from '../extension/src/protocol.ts';
import { NAVIGATE_WAIT_MS } from '../src/relay/browser.ts';
import { meetingPointPath, proofOf } from '../src/relay/config.ts';
import { GUARD_BINDING } from '../src/relay/guard.ts';
import { AGENT_ALPN, agentProof, spacedCode, writeFrame } from '../src/relay/key-proof.ts';
import { ExtensionLink } from '../src/relay/link.ts';
import { isLook } from '../src/relay/memory.ts';
import { type Pairings, pairingProof } from '../src/relay/pairing.ts';
import { localNetworkRefusal, webOnlyRefusal } from '../src/relay/policy.ts';
import type { RelayStatus } from '../src/relay/relay.ts';
import { Relay } from '../src/relay/relay.ts';
import { linkBrowserSeat, randomId, randomSecret } from '../src/relay/remote.ts';
import { SPOKEN } from '../src/relay/store-copy.ts';
import { agentsAtWork, relayAtWork, relayBusy } from '../src/setup/relay-busy.ts';
import { VERSION } from '../src/version/version.ts';
import {
  AgentClient,
  AUTH,
  FakeExtension,
  NO_OS_CHECK,
  openLink,
  refusal,
  startRelay,
  type TestRelay,
  TOKEN,
  testSigner,
  until,
} from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

let relay: TestRelay;
let extension: FakeExtension;
/** What an agent names since 0.11.0: a pairing asks for sites. */
const SITES = [{ host: 'example.com', write: true }];
/** What the person keeps on the grant page: the asked sites, for the agent's default hour. */
const GRANT = { sites: SITES, forMs: 3_600_000 };
/** What the person keeps on a remote link's card that asks to read example.com for 8 hours. */
const GRANT_EXAMPLE = { sites: [{ host: 'example.com', write: false }], forMs: 8 * 3_600_000 };

const agents: AgentClient[] = [];

/** An agent that sees only its own tabs, or every tab with `?tabs=all`. */
async function agent(name: string, query = ''): Promise<AgentClient> {
  const client = await AgentClient.connect(relay.url(`/devtools/browser/${name}${query}`));
  agents.push(client);
  return client;
}

const methods = (client: AgentClient) => client.events.map(({ method }) => method);

beforeEach(async () => {
  relay = await startRelay();
  extension = await FakeExtension.connect(relay.config.socketPath);
  await until(() => relay.relay.browserNames().length > 0, 'the extension to connect');
});

afterEach(async () => {
  for (const client of agents.splice(0)) client.close();
  extension.close();
  await relay.stop();
});

describe('who may connect', () => {
  it('refuses a wrong token, a web page and a foreign host name', async () => {
    const url = relay.url('/devtools/browser/a');
    assert.equal(await refusal(url, {}), 403);
    assert.equal(await refusal(url, { authorization: `Bearer ${'b'.repeat(64)}` }), 403);
    assert.equal(await refusal(url, { ...AUTH, origin: 'https://evil.example' }), 403);
    assert.equal(await refusal(url, { ...AUTH, host: 'evil.example' }), 403);
    assert.equal(await refusal(relay.url('/devtools/browser/bad name')), 403);
    assert.equal(await refusal(relay.url(`/devtools/browser/${TOKEN}/a`)), 403);
  });

  it('refuses the names an object already answers to, and stays up for the next agent', async () => {
    for (const name of ['constructor', '__proto__', 'prototype', 'toString'])
      assert.equal(await refusal(relay.url(`/devtools/browser/${name}`)), 403, name);
    assert.equal(await refusal(relay.url('/done/constructor'), AUTH), 403);
    const client = await agent('a');
    assert.ok(await client.run('Target.getTargets'));
  });

  it('lets an update wait for a relay at work or silent, and restart one that answers but proves nothing', () => {
    assert.equal(relayBusy(2), true);
    assert.equal(relayBusy(0), false);
    // a relay older than 0.11.0: its agents cannot reach it through this code anyway
    assert.equal(relayBusy('unproven'), false);
    // no answer in time: a relay at work may answer late, so it is kept
    assert.equal(relayBusy(undefined), true);
  });

  it('tells an update how many agents work now, and only a relay that proves it holds the token', async () => {
    assert.equal(await agentsAtWork(relay.config), 0);
    await agent('a');
    assert.equal(await agentsAtWork(relay.config), 1);
    assert.equal(await agentsAtWork({ ...relay.config, token: Buffer.from('b'.repeat(64)) }), undefined);
    assert.equal(await agentsAtWork({ ...relay.config, port: 1 }), undefined);
    assert.equal(await relayAtWork({ ...relay.config, token: Buffer.from('b'.repeat(64)) }), 'unproven');
    assert.equal(await relayAtWork({ ...relay.config, port: 1 }), undefined);
    // A program that signs the bare nonce with the token (a relay older than 0.11.0, or any other HMAC) is refused.
    const bare = createHttpServer((req, res) => {
      const nonce = /^\/proof\/([0-9a-f]+)$/.exec(req.url ?? '')?.[1];
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify(
          nonce === undefined
            ? { agents: 0 }
            : { proof: createHmac('sha256', relay.config.token).update(nonce).digest('hex') },
        ),
      );
    });
    await new Promise<void>((resolve) => bare.listen(0, '127.0.0.1', resolve));
    try {
      const port = (bare.address() as AddressInfo).port;
      assert.equal(await agentsAtWork({ ...relay.config, port }), undefined);
      assert.equal(await relayAtWork({ ...relay.config, port }), 'unproven');
    } finally {
      await new Promise((resolve) => bare.close(resolve));
    }
  });

  it('says so when the browser asked for is not connected', async () => {
    assert.equal(await refusal(relay.url('/devtools/browser/a?browser=safari')), 503);
  });

  it('connects an agent to the browser it names', async () => {
    const brave = await FakeExtension.connect(relay.config.socketPath, 'Brave');
    await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
    brave.addTab('https://brave.example');
    const client = await agent('a', '?browser=brave&tabs=all');
    const { targetInfos } = await client.run('Target.getTargets');
    assert.deepEqual(
      (targetInfos as { url: string }[]).map(({ url }) => url),
      ['https://brave.example'],
    );
    brave.close();
  });

  it("says its own version and each browser's extension version, an older extension's as empty", async () => {
    const old = await FakeExtension.connect(relay.config.socketPath, 'Brave', '');
    await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/status`, { headers: AUTH });
    const status = (await response.json()) as RelayStatus;
    assert.equal(status.relay, VERSION);
    assert.equal(status.agents, 0);
    assert.deepEqual(
      status.browsers.map(({ name, version }) => ({ name, version })),
      [
        { name: 'Google Chrome', version: VERSION },
        { name: 'Brave', version: '' },
      ],
    );
    // When the relay and each browser connected: a command sees from them that its connection is older.
    for (const time of [status.started, ...status.browsers.map(({ since }) => since)]) {
      assert.ok(!Number.isNaN(Date.parse(time ?? '')), `a time: ${time}`);
    }
    old.close();
  });

  it("asks an older extension to reload itself from the folder's newer code, and leaves a current one", async () => {
    assert.deepEqual(extension.sent('reload'), []);
    const old = await FakeExtension.connect(relay.config.socketPath, 'Brave', '0.0.1');
    await until(() => old.sent('reload')[0], 'the reload');
    assert.equal(old.sent('reload')[0]?.version, VERSION);
    // One older than 0.2.0 has no reload of its own: it is not asked, it is marked for the person to reload.
    const older = await FakeExtension.connect(relay.config.socketPath, 'Edge', '');
    await until(() => relay.relay.browserNames().includes('Edge'), 'Edge');
    await new Promise((done) => setTimeout(done, 100));
    assert.deepEqual(older.sent('reload'), []);
    old.close();
    older.close();
  });

  it('proves it holds the token without the token, to anyone on the port', async () => {
    const nonce = 'ab'.repeat(16);
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/proof/${nonce}`);
    const labelled = createHmac('sha256', relay.config.token).update(`tabrika proof: ${nonce}`).digest('hex');
    assert.deepEqual(await response.json(), { proof: labelled }, 'the HMAC of the labelled nonce, never the bare one');
    assert.equal(proofOf(relay.config.token, nonce), labelled);
    const bad = await fetch(`http://127.0.0.1:${relay.config.port}/proof/not-a-nonce`);
    assert.equal(bad.status, 404);
  });
});

describe('the browser as agents see it', () => {
  it("reports the browser's version", async () => {
    const version = await (await agent('a')).run('Browser.getVersion');
    assert.equal(version.product, 'Chrome/150.0.7000.1');
    assert.equal(version.protocolVersion, '1.3');
  });

  it('shows an agent only its own tabs, unless it asked for every tab', async () => {
    const persons = extension.addTab('https://mail.example');
    const mine = extension.addTab('https://a.example', 'alice');
    extension.addTab('https://b.example', 'bob');
    const alice = await agent('alice');
    const urls = async (client: AgentClient) =>
      ((await client.run('Target.getTargets')).targetInfos as { url: string }[]).map(({ url }) => url);
    assert.deepEqual(await urls(alice), [mine.url]);
    const reply = await alice.call('Target.attachToTarget', { targetId: persons.targetId, flatten: true });
    assert.match(reply.error?.message ?? '', /No target with given id/);
    assert.deepEqual(extension.sent('attach'), []);
    assert.deepEqual(await urls(await agent('carol', '?tabs=all')), [
      'https://mail.example',
      'https://a.example',
      'https://b.example',
    ]);
  });

  it('announces each tab once, then its changes and its end', async () => {
    const persons = extension.addTab('https://mail.example');
    const client = await agent('a', '?tabs=all');
    const { targetInfos } = await client.run('Target.getTargets');
    assert.deepEqual(targetInfos, [
      {
        targetId: persons.targetId,
        type: 'page',
        title: 'https://mail.example',
        url: 'https://mail.example',
        attached: false,
        canAccessOpener: false,
      },
    ]);
    await client.run('Target.setDiscoverTargets', { discover: true });
    await client.run('Target.setDiscoverTargets', { discover: true });
    extension.send({ event: 'tabUpdated', target: { ...persons, url: 'https://mail.example/inbox' } });
    extension.send({ event: 'tabRemoved', tabId: persons.tabId });
    await until(() => methods(client).includes('Target.targetDestroyed'), 'the end of the tab');
    assert.deepEqual(methods(client), ['Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed']);
  });

  it("announces a tab to its agent once it joins the agent's group", async () => {
    const client = await agent('alice');
    await client.run('Target.setDiscoverTargets', { discover: true });
    const opened = { targetId: 'T9', tabId: 9, url: 'https://b.example', title: '' };
    extension.send({ event: 'tabCreated', target: opened });
    extension.send({ event: 'tabUpdated', target: { ...opened, agent: 'alice' } });
    await until(() => client.events.length > 0, 'the announcement');
    assert.deepEqual(methods(client), ['Target.targetCreated']);
  });

  it('refuses browser-wide methods it does not emulate', async () => {
    const reply = await (await agent('a')).call('Runtime.evaluate', { expression: '1' });
    assert.match(reply.error?.message ?? '', /not available for the whole browser/);
  });
});

describe('tabs', () => {
  it('opens a background tab in the agent group, with the new-tab guard and focus emulation', async () => {
    const client = await agent('alice');
    await client.run('Target.setDiscoverTargets', { discover: true });
    const { targetId } = await client.run('Target.createTarget', { url: 'https://example.com', background: false });
    assert.deepEqual(
      extension.sent('openTab').map(({ agent, url }) => ({ agent, url })),
      [{ agent: 'alice', url: 'https://example.com' }],
    );
    assert.equal(client.events[0]?.method, 'Target.targetCreated');
    await client.attach(targetId as string);
    const commands = extension.sent('command').map(({ method }) => method);
    assert.deepEqual(commands.sort(), [
      'Emulation.setFocusEmulationEnabled',
      'Page.addScriptToEvaluateOnNewDocument',
      'Runtime.addBinding',
      'Runtime.evaluate',
    ]);
  });

  it('sends no tab to a blank page while the extension is older than the relay, and attaches to none at its origin', async () => {
    const old = await FakeExtension.connect(relay.config.socketPath, 'Brave', '0.20.0');
    old.reloadAnswer = false;
    await until(() => old.sent('reload')[0], 'the reload asked');
    const holds = (securityOrigin: unknown) =>
      old.answers.set('Page.getFrameTree', { frameTree: { frame: { id: 'F', securityOrigin } } });
    const client = await AgentClient.connect(relay.url('/devtools/browser/alice?browser=Brave'));
    try {
      const { targetId } = old.addTab('about:blank', 'alice');
      for (const origin of ['chrome-extension://its-own', undefined]) {
        holds(origin);
        const reply = await client.call('Target.attachToTarget', { targetId, flatten: true });
        assert.match(reply.error?.message ?? '', /holds a page no agent works in/, String(origin));
      }
      await until(() => old.sent('detach').length === 2 || undefined, 'the debugger off the tab');
      assert.ok(!old.sent('command').some(({ method }) => method === 'Runtime.evaluate'), 'nothing ran there');
      holds('://');
      const sessionId = await client.attach(targetId);
      for (const url of ['about:blank', 'about:blank#top', ' ABOUT:blank', 'about:other']) {
        const reply = await client.call('Page.navigate', { url }, sessionId);
        assert.match(reply.error?.message ?? '', /open a new tab instead/, url);
      }
      await client.run('Page.navigate', { url: 'https://a.example/' }, sessionId);
      assert.equal(old.sent('command').filter(({ method }) => method === 'Page.navigate').length, 1);
    } finally {
      client.close();
      old.close();
    }
  });

  it('says once in its log that a page load has no answer from the browser, naming the site alone', async () => {
    const client = await agent('alice');
    const sessionId = await client.attach(extension.addTab('https://a.example', 'alice').targetId);
    extension.unanswered.add('Page.navigate');
    const logged = mock.method(console, 'log', () => {});
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      void client.call('Page.navigate', { url: 'https://b.example/path?key=1' }, sessionId);
      const sent = () => extension.sent('command').some(({ method }) => method === 'Page.navigate');
      for (let turn = 0; turn < 5_000 && !sent(); turn += 1) await new Promise((done) => setImmediate(done));
      mock.timers.tick(NAVIGATE_WAIT_MS - 1);
      const said = () =>
        logged.mock.calls.map(({ arguments: [, text] }) => String(text)).filter((text) => /waited/.test(text));
      assert.deepEqual(said(), []);
      mock.timers.tick(NAVIGATE_WAIT_MS * 3);
      assert.equal(said().length, 1);
      assert.match(said()[0] ?? '', /Page\.navigate to b\.example has waited 15 s for the browser with no answer$/);
    } finally {
      mock.timers.reset();
      logged.mock.restore();
    }
  });

  it("closes only the agent's own tabs", async () => {
    const mine = extension.addTab('https://a.example', 'alice');
    const theirs = extension.addTab('https://b.example', 'bob');
    const persons = extension.addTab('https://c.example');
    const client = await agent('alice', '?tabs=all');
    assert.deepEqual(await client.run('Target.closeTarget', { targetId: mine.targetId }), { success: true });
    for (const target of [theirs, persons]) {
      const reply = await client.call('Target.closeTarget', { targetId: target.targetId });
      assert.match(reply.error?.message ?? '', /only its own tabs/);
    }
    assert.deepEqual(
      extension.sent('closeTab').map(({ tabId }) => tabId),
      [mine.tabId],
    );
  });

  it("closes the agent's tabs in every browser when it is done", async () => {
    extension.localAllowed.set('alice', { all: false }); // the person allowed it before
    extension.addTab('https://a.example', 'alice');
    extension.addTab('https://b.example', 'alice');
    extension.addTab('https://c.example', 'bob');
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/done/alice`, { method: 'POST', headers: AUTH });
    assert.deepEqual(await response.json(), { closed: 2 });
    assert.deepEqual(
      [...extension.tabs.values()].map(({ agent }) => agent),
      ['bob'],
    );
  });

  it('answers done even when a browser fails, and keeps running', async () => {
    extension.localAllowed.set('alice', { all: false });
    extension.failures.set('listTargets', 'the browser is busy');
    const done = await fetch(`http://127.0.0.1:${relay.config.port}/done/alice`, { method: 'POST', headers: AUTH });
    assert.deepEqual(await done.json(), { closed: 0 });
    const status = await fetch(`http://127.0.0.1:${relay.config.port}/status`, { headers: AUTH });
    assert.deepEqual(
      ((await status.json()) as { browsers: { name: string }[] }).browsers.map(({ name }) => name),
      ['Google Chrome'],
    );
  });

  it('opens a link the page tried to open in a new tab as a background tab of the same agent', async () => {
    const tab = extension.addTab('https://a.example', 'alice');
    const client = await agent('alice');
    const sessionId = await client.attach(tab.targetId);
    extension.event({
      tabId: tab.tabId,
      method: 'Runtime.bindingCalled',
      params: { name: GUARD_BINDING, payload: 'https://b.example/' },
    });
    extension.event({ tabId: tab.tabId, method: 'Page.loadEventFired', params: {} });
    await until(() => client.events.find(({ method }) => method === 'Page.loadEventFired'), 'the load event');
    assert.deepEqual(
      extension.sent('openTab').map(({ agent, url }) => ({ agent, url })),
      [{ agent: 'alice', url: 'https://b.example/' }],
    );
    assert.equal(
      client.events.find(({ method }) => method === 'Runtime.bindingCalled'),
      undefined,
    );
    assert.equal(client.events.find(({ method }) => method === 'Page.loadEventFired')?.sessionId, sessionId);
  });

  it('opens at most 10 tabs a minute for the pages of one agent', async () => {
    const tab = extension.addTab('https://a.example', 'alice');
    const client = await agent('alice');
    await client.attach(tab.targetId);
    for (let n = 0; n < 15; n++) {
      extension.event({
        tabId: tab.tabId,
        method: 'Runtime.bindingCalled',
        params: { name: GUARD_BINDING, payload: `https://b.example/${n}` },
      });
    }
    extension.event({ tabId: tab.tabId, method: 'Page.loadEventFired', params: {} });
    await until(() => client.events.find(({ method }) => method === 'Page.loadEventFired'), 'the load event');
    assert.equal(extension.sent('openTab').length, 10);
  });
});

describe('an agent that comes back', () => {
  /** The relay keeps an agent's tab in focus by itself on each attach: what is left is the agent's own look. */
  const agentLook = (method: string) => isLook(method) && method !== 'Emulation.setFocusEmulationEnabled';
  const look = [
    ['Emulation.setDeviceMetricsOverride', { width: 393, height: 852, deviceScaleFactor: 3, mobile: true }],
    ['Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }],
    ['Emulation.setUserAgentOverride', { userAgent: 'iPhone' }],
  ] as const;

  it('gets back the look it gave its tab, and nothing of its connection', async () => {
    const tab = extension.addTab('https://a.example', 'a');
    const first = await agent('a');
    const sessionId = await first.attach(tab.targetId);
    await first.run('Runtime.enable', {}, sessionId);
    for (const [method, params] of look) await first.run(method, params, sessionId);
    first.close();
    await until(() => extension.sent('detach')[0], 'the tab to be let go');
    const before = extension.sent('command').length;
    const again = await agent('a');
    await again.attach(tab.targetId);
    const replayed = extension
      .sent('command')
      .slice(before)
      .filter(({ method }) => agentLook(method));
    assert.deepEqual(
      replayed.map(({ method, params }) => [method, params]),
      look.map(([method, params]) => [method, params]),
    );
    assert.ok(
      !extension
        .sent('command')
        .slice(before)
        .some(({ method }) => method === 'Runtime.enable'),
    );
  });

  it("does not give one agent's look to another, nor keep it once the agent is done", async () => {
    const tab = extension.addTab('https://a.example'); // the person's: done leaves it open
    const first = await agent('a', '?tabs=all');
    await first.run('Emulation.setEmulatedMedia', { media: '', features: [] }, await first.attach(tab.targetId));
    first.close();
    await until(() => extension.sent('detach')[0], 'the tab to be let go');
    const looks = (from: number) =>
      extension
        .sent('command')
        .slice(from)
        .filter(({ method }) => agentLook(method));
    let before = extension.sent('command').length;
    await (await agent('b', '?tabs=all')).attach(tab.targetId);
    assert.deepEqual(looks(before), []);
    const done = await fetch(`http://127.0.0.1:${relay.config.port}/done/a`, { method: 'POST', headers: AUTH });
    assert.equal(done.status, 200);
    before = extension.sent('command').length;
    await (await agent('a', '?tabs=all')).attach(tab.targetId);
    assert.deepEqual(looks(before), []);
  });
});

describe("an agent's browser", () => {
  it('stays the one it works in, whichever browser is first, until the agent is done', async () => {
    const brave = await FakeExtension.connect(relay.config.socketPath, 'Brave');
    try {
      await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
      const tab = brave.addTab('https://a.example', 'a');
      const targetIds = async (client: AgentClient) =>
        ((await client.run('Target.getTargets')) as { targetInfos: { targetId: string }[] }).targetInfos.map(
          ({ targetId }) => targetId,
        );
      (await agent('a', '?browser=brave')).close();
      assert.deepEqual(await targetIds(await agent('a')), [tab.targetId]);
      await fetch(`http://127.0.0.1:${relay.config.port}/done/a`, { method: 'POST', headers: AUTH });
      assert.deepEqual(await targetIds(await agent('a')), []); // done: back to the first browser, Chrome
    } finally {
      brave.close();
    }
  });
});

describe('a site that asks for fewer requests', () => {
  it('gets no page load from any agent until its time is up, without the browser being asked', async () => {
    const tab = extension.addTab('https://busy.example/', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    extension.event({
      tabId: tab.tabId,
      method: 'Network.responseReceived',
      params: {
        type: 'Document',
        response: { url: 'https://busy.example/', status: 429, headers: { 'Retry-After': '600' } },
      },
    });
    await new Promise((done) => setTimeout(done, 50));
    const before = extension.sent('command').length;
    const refused = await client.call('Page.navigate', { url: 'https://busy.example/next' }, sessionId);
    assert.match(refused.error?.message ?? '', /busy\.example asked for fewer requests/);
    assert.equal(extension.sent('command').length, before);
    assert.deepEqual(await client.run('Page.navigate', { url: 'https://calm.example/' }, sessionId), {});
  });
});

describe('browser profiles', () => {
  it('are browsers of their own, named by their account, and an agent picks one by any part of its name', async () => {
    const work = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION, 'me@work.example');
    const home = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION, 'me@home.example');
    try {
      await until(() => relay.relay.browserNames().length === 3, 'both profiles');
      assert.deepEqual(relay.relay.browserNames().slice(1), ['Brave (me@work.example)', 'Brave (me@home.example)']);
      const tab = home.addTab('https://a.example', 'a');
      const client = await agent('a', '?browser=home.example');
      const { targetInfos } = (await client.run('Target.getTargets')) as { targetInfos: { targetId: string }[] };
      assert.deepEqual(
        targetInfos.map(({ targetId }) => targetId),
        [tab.targetId],
      );
    } finally {
      work.close();
      home.close();
    }
  });

  it('let an agent name none of several matching profiles by a word they share', async () => {
    const work = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION, 'me@work.example');
    const home = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION, 'me@home.example');
    try {
      await until(() => relay.relay.browserNames().length === 3, 'both profiles');
      const status = (await (
        await fetch(`http://127.0.0.1:${relay.config.port}/status?agent=a&browser=brave`, { headers: AUTH })
      ).json()) as RelayStatus;
      assert.equal(status.agent?.browser, null);
      assert.deepEqual(status.agent?.several, ['Brave (me@work.example)', 'Brave (me@home.example)']);
      await assert.rejects(agent('a', '?browser=brave'), /409/);
    } finally {
      work.close();
      home.close();
    }
  });

  it('keep an agent in its browser when the extension starts naming its profile', async () => {
    const before = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION);
    await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
    (await agent('a', '?browser=brave')).close();
    before.close();
    await until(() => !relay.relay.browserNames().includes('Brave'), 'Brave gone');
    const after = await FakeExtension.connect(relay.config.socketPath, 'Brave', VERSION, 'me@work.example');
    try {
      await until(() => relay.relay.browserNames().includes('Brave (me@work.example)'), 'Brave named');
      const status = (await (
        await fetch(`http://127.0.0.1:${relay.config.port}/status?agent=a`, { headers: AUTH })
      ).json()) as RelayStatus;
      assert.equal(status.agent?.browser, 'Brave (me@work.example)');
    } finally {
      after.close();
    }
  });
});

describe('status for one agent', () => {
  it("names the agent's browser, or none while it is not connected", async () => {
    const ask = async (query: string) =>
      (await (
        await fetch(`http://127.0.0.1:${relay.config.port}/status${query}`, { headers: AUTH })
      ).json()) as RelayStatus;
    assert.equal((await ask('?agent=a')).agent?.browser, 'Google Chrome');
    assert.equal((await ask('?agent=a&browser=brave')).agent?.browser, null);
    const brave = await FakeExtension.connect(relay.config.socketPath, 'Brave');
    try {
      await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
      (await agent('b', '?browser=brave')).close();
      const status = await ask('?agent=b');
      assert.equal(status.agent?.browser, 'Brave');
      assert.ok(!Number.isNaN(Date.parse(status.agent?.since ?? '')));
    } finally {
      brave.close();
    }
    await until(() => !relay.relay.browserNames().includes('Brave'), 'Brave gone');
    assert.equal((await ask('?agent=b')).agent?.browser, null); // b waits for its own browser
    const bad = await fetch(`http://127.0.0.1:${relay.config.port}/status?agent=..%2Fx`, { headers: AUTH });
    assert.equal(bad.status, 404);
  });
});

describe("the folder's extension code", () => {
  it('asks an extension that runs other code than the folder holds built to reload for that build, and leaves one that runs it', async () => {
    const folder = await startRelay({ folderBuild: () => 'b2' });
    const other = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION, undefined, 'b1');
    const same = await FakeExtension.connect(folder.config.socketPath, 'Microsoft Edge', VERSION, undefined, 'b2');
    try {
      await until(() => other.sent('reload')[0], 'the reload');
      assert.equal(other.sent('reload')[0]?.version, `${VERSION}+b2`);
      await new Promise((done) => setTimeout(done, 100));
      assert.deepEqual(same.sent('reload'), []);
    } finally {
      other.close();
      same.close();
      await folder.stop();
    }
  });

  it('tells the person when an extension says it reloaded for the build and still runs another', async () => {
    const told: string[] = [];
    const folder = await startRelay({ folderBuild: () => 'b2', notify: (text) => told.push(text) });
    const stale = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION, undefined, 'b1');
    stale.reloadAnswer = 'stale';
    const busy = await FakeExtension.connect(folder.config.socketPath, 'Microsoft Edge', VERSION, undefined, 'b1');
    busy.reloadAnswer = false; // a tab is debugged: asked again later, never marked
    try {
      await until(() => told[0], 'the notification');
      assert.equal(stale.sent('reload')[0]?.build, 'b2');
      assert.match(told[0] ?? '', /Brave.*brave:\/\/extensions/);
      await until(() => busy.sent('reload')[0], 'the ask of the busy one');
      await new Promise((done) => setTimeout(done, 50));
      assert.equal(told.length, 1);
      const status = (await (
        await fetch(`http://127.0.0.1:${folder.config.port}/status`, { headers: AUTH })
      ).json()) as RelayStatus;
      assert.deepEqual(
        status.browsers.map(({ name, needsReload }) => [name, needsReload ?? false]),
        [
          ['Brave', true],
          ['Microsoft Edge', false],
        ],
      );
    } finally {
      stale.close();
      busy.close();
      await folder.stop();
    }
  });

  it('says nothing when the browser leaves or the relay closes before the answer', async () => {
    const told: string[] = [];
    const folder = await startRelay({ folderBuild: () => 'b2', notify: (text) => told.push(text) });
    const leaving = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION, undefined, 'b1');
    leaving.hold('reload');
    const staying = await FakeExtension.connect(folder.config.socketPath, 'Google Chrome', VERSION, undefined, 'b1');
    staying.hold('reload');
    try {
      await until(() => leaving.sent('reload')[0] && staying.sent('reload')[0], 'both asks');
      leaving.close();
      await until(() => !folder.relay.browserNames().includes('Brave'), 'Brave to leave');
      await folder.stop();
      await new Promise((done) => setTimeout(done, 50));
      assert.deepEqual(told, []);
    } finally {
      staying.close();
    }
  });

  it('asks only once no agent is connected, and sends a new agent to a browser it can work in', async () => {
    const folder = await startRelay({ folderBuild: () => 'b2', notify: () => {} });
    const old = await FakeExtension.connect(folder.config.socketPath, 'Google Chrome', '');
    try {
      await until(() => folder.relay.browserNames().includes('Google Chrome'), 'Chrome');
      const url = (name: string) => `ws://127.0.0.1:${folder.config.port}/devtools/browser/${name}`;
      const working = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION, undefined, 'b2');
      await until(() => folder.relay.browserNames().includes('Brave'), 'Brave');
      const client = await AgentClient.connect(url('new'));
      const other = await FakeExtension.connect(folder.config.socketPath, 'Microsoft Edge', VERSION, undefined, 'b1');
      await until(() => folder.relay.browserNames().includes('Microsoft Edge'), 'Edge');
      await new Promise((done) => setTimeout(done, 50));
      assert.deepEqual(other.sent('reload'), []);
      const status = (await (
        await fetch(`http://127.0.0.1:${folder.config.port}/status?agent=new`, { headers: AUTH })
      ).json()) as RelayStatus;
      assert.equal(status.agent?.browser, 'Brave');
      client.close();
      await until(() => other.sent('reload')[0], 'the ask once nobody works');
      working.close();
      other.close();
    } finally {
      old.close();
      await folder.stop();
    }
  });

  it('refuses agents in a browser whose extension cannot reload itself, and tells the person at most hourly', async () => {
    const told: string[] = [];
    const folder = await startRelay({ folderBuild: () => 'b2', notify: (text) => told.push(text) });
    const old = await FakeExtension.connect(folder.config.socketPath, 'Google Chrome', '');
    const early = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION);
    early.reloadAnswer = undefined; // an early 0.2.0 build that does not know the request
    try {
      const status = async () =>
        (await (await fetch(`http://127.0.0.1:${folder.config.port}/status`, { headers: AUTH })).json()) as RelayStatus;
      await until(async () => (await status()).browsers.every(({ needsReload }) => needsReload), 'both marked');
      assert.equal(told.length, 2);
      assert.match(told[0] ?? '', /Google Chrome.*chrome:\/\/extensions.*Reload/);
      assert.match(told[1] ?? '', /Brave.*brave:\/\/extensions/);
      const url = `ws://127.0.0.1:${folder.config.port}/devtools/browser/a`;
      assert.equal(await refusal(url), 409);
      const again = await FakeExtension.connect(folder.config.socketPath, 'Google Chrome', '');
      await until(async () => (await status()).browsers.length === 3, 'the reconnect');
      assert.equal(told.length, 2);
      again.close();
    } finally {
      old.close();
      early.close();
      await folder.stop();
    }
  });
});

describe('a copy of the extension from the store', () => {
  const statusOf = async ({ config }: TestRelay, query = '') =>
    (await (await fetch(`http://127.0.0.1:${config.port}/status${query}`, { headers: AUTH })).json()) as RelayStatus;
  /** A store copy of this version, built from other code than the folder's, that speaks this protocol. */
  const storeCopy = ({ config }: TestRelay, version: string, protocol?: number, browser = 'Google Chrome') =>
    FakeExtension.connect(config.socketPath, browser, version, undefined, 'b1', undefined, {
      store: true,
      ...(protocol === undefined ? {} : { protocol }),
    });

  it('is served while the relay speaks its protocol, whatever its version and its build, and is asked for no reload', async () => {
    for (const version of ['0.18.0', VERSION, '99.0.0']) {
      const told: string[] = [];
      const folder = await startRelay({ folderBuild: () => 'b2', idleMs: 100, notify: (text) => told.push(text) });
      const copy = await storeCopy(folder, version, PROTOCOL);
      try {
        await until(() => folder.relay.browserNames().length > 0, 'the copy');
        const client = await AgentClient.connect(`ws://127.0.0.1:${folder.config.port}/devtools/browser/a`);
        const [shown] = (await statusOf(folder, '?agent=a')).browsers;
        assert.deepEqual([shown?.version, shown?.store, shown?.needsReload], [version, {}, undefined]);
        // the care taken with an older folder copy would tell its agent to wait for a reload that never comes
        const tab = await client.attach(copy.addTab('about:blank', 'a').targetId);
        await client.run('Page.navigate', { url: 'about:blank' }, tab);
        // silent for longer than an agent may be under newer code: an extension from the folder would be asked now
        await new Promise((done) => setTimeout(done, 400));
        assert.equal(client.ws.readyState, WebSocket.OPEN, 'no connection is cut for code it cannot take');
        client.close();
        await new Promise((done) => setTimeout(done, 100));
        assert.deepEqual([copy.sent('reload'), told], [[], []]);
      } finally {
        copy.close();
        await folder.stop();
      }
    }
  });

  it('is refused its agents when the relay does not speak its protocol, with the update to wait for', async () => {
    const folder = await startRelay({ folderBuild: () => 'b2' });
    const url = (query = '') => `ws://127.0.0.1:${folder.config.port}/devtools/browser/a${query}`;
    const older = await storeCopy(folder, '0.18.0', Math.min(...SPOKEN) - 1, 'Brave');
    try {
      await until(() => folder.relay.browserNames().length === 1, 'the older copy');
      const newer = await storeCopy(folder, '99.0.0', Math.max(...SPOKEN) + 1);
      await until(() => folder.relay.browserNames().length === 2, 'the newer copy');
      const { browsers } = await statusOf(folder);
      assert.deepEqual(
        browsers.map(({ name, store }) => [name, store?.update]),
        [
          ['Brave', 'extension'],
          ['Google Chrome', 'tabrika'],
        ],
      );
      for (const browser of ['brave', 'chrome']) assert.equal(await refusal(url(`?browser=${browser}`)), 409);
      // an agent that names no browser goes to one that serves it
      const served = await FakeExtension.connect(folder.config.socketPath, 'Microsoft Edge', VERSION, undefined, 'b2');
      await until(() => folder.relay.browserNames().length === 3, 'Edge');
      (await AgentClient.connect(url())).close();
      assert.equal((await statusOf(folder, '?agent=a')).agent?.browser, 'Microsoft Edge');
      assert.deepEqual(
        [older, newer].map((copy) => copy.sent('reload')),
        [[], []],
      );
      newer.close();
      served.close();
    } finally {
      older.close();
      await folder.stop();
    }
  });

  it('leaves the folder copy as it was: one that says its protocol, or a number of no use, still reloads itself', async () => {
    const folder = await startRelay({ folderBuild: () => 'b2' });
    try {
      for (const protocol of [undefined, PROTOCOL, Math.max(...SPOKEN) + 1]) {
        const copy = await FakeExtension.connect(
          folder.config.socketPath,
          'Brave',
          VERSION,
          undefined,
          'b1',
          undefined,
          {
            ...(protocol === undefined ? {} : { protocol }),
          },
        );
        await until(() => copy.sent('reload')[0], 'the reload');
        const [shown] = (await statusOf(folder)).browsers;
        assert.ok(shown !== undefined && !('store' in shown));
        copy.close();
        await until(() => folder.relay.browserNames().length === 0, 'Brave to leave');
      }
    } finally {
      await folder.stop();
    }
  });
});

describe('newer code in the folder', () => {
  it('takes newer code only once no agent has connected for the quiet time, never between two connections', async () => {
    let restarts = 0;
    let code = 'c1';
    const quiet = await startRelay({
      folderCode: () => code,
      folderBuild: () => 'b2',
      onStale: () => restarts++,
      quietMs: 200,
    });
    const old = await FakeExtension.connect(quiet.config.socketPath, 'Brave', VERSION, undefined, 'b1');
    try {
      await until(() => old.sent('reload')[0], 'the ask when it connects with nobody working');
      const url = `ws://127.0.0.1:${quiet.config.port}/devtools/browser/a`;
      (await AgentClient.connect(url)).close();
      await new Promise((done) => setTimeout(done, 50));
      const again = await AgentClient.connect(url); // the same command, connecting again
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(old.sent('reload').length, 1);
      code = 'c2';
      again.close();
      await new Promise((done) => setTimeout(done, 50));
      assert.equal(restarts, 0);
      await until(() => restarts === 1, 'the restart after the quiet time', 2000);
      assert.equal(old.sent('reload').length, 1);
    } finally {
      old.close();
      await quiet.stop();
    }
  });

  it('restarts the relay on newer code of its own before asking the extensions, which the new one asks', async () => {
    let restarts = 0;
    let code = 'c1';
    const stale = await startRelay({
      folderVersion: () => VERSION,
      folderCode: () => code,
      folderBuild: () => 'b2',
      onStale: () => restarts++,
    });
    const browser = await FakeExtension.connect(stale.config.socketPath, 'Brave', VERSION, undefined, 'b2');
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const client = await AgentClient.connect(`ws://127.0.0.1:${stale.config.port}/devtools/browser/a`);
      const other = await FakeExtension.connect(stale.config.socketPath, 'Google Chrome', VERSION, undefined, 'b1');
      await until(() => stale.relay.browserNames().length === 2, 'Chrome');
      code = 'c2';
      client.close();
      await until(() => restarts === 1, 'the restart');
      await new Promise((done) => setTimeout(done, 50));
      assert.deepEqual(other.sent('reload'), []);
      other.close();
    } finally {
      browser.close();
      await stale.stop();
    }
  });

  it('restarts the relay on other code of the same version once no agent is connected', async () => {
    let restarts = 0;
    let code = 'c1';
    const stale = await startRelay({ folderVersion: () => VERSION, folderCode: () => code, onStale: () => restarts++ });
    const browser = await FakeExtension.connect(stale.config.socketPath);
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const url = `ws://127.0.0.1:${stale.config.port}/devtools/browser/a`;
      (await AgentClient.connect(url)).close();
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(restarts, 0);
      code = 'c2';
      (await AgentClient.connect(url)).close();
      await until(() => restarts === 1, 'the restart');
    } finally {
      browser.close();
      await stale.stop();
    }
  });

  it('takes newer code under agents silent for the idle time, never under one at work, and holds reconnects back', async () => {
    let restarts = 0;
    const stale = await startRelay({
      folderVersion: () => '99.0.0',
      onStale: () => restarts++,
      idleMs: 1500,
      quietMs: 1500, // the update's window, wide enough to try a reconnect in it
    });
    const browser = await FakeExtension.connect(stale.config.socketPath);
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const url = `ws://127.0.0.1:${stale.config.port}/devtools/browser/a`;
      const agent = await AgentClient.connect(url);
      const closed = new Promise<number>((done) => agent.ws.once('close', (code) => done(code)));
      for (let i = 0; i < 20; i++) {
        await agent.call('Browser.getVersion'); // at work: a command every 100 ms, for longer than the idle time
        await new Promise((done) => setTimeout(done, 100));
      }
      assert.equal(restarts, 0);
      assert.equal(agent.ws.readyState, WebSocket.OPEN);
      assert.equal(await closed, 1012); // then silent: its connection closes
      assert.equal(await refusal(url), 503); // a reconnect waits for the update
      await until(() => restarts === 1, 'the restart once the silent agent is gone', 8000);
    } finally {
      browser.close();
      await stale.stop();
    }
  });

  it('takes newer code in a shorter pause once it has waited, and never while the browser works for the agent', async () => {
    const [idleMs, pauseMs] = [2000, 500];
    let reads = 0;
    const folderVersion = () => {
      reads++;
      if (reads <= 2) throw new Error('an update is writing it');
      return '99.0.0';
    };
    const stale = await startRelay({ folderVersion, onStale: () => {}, idleMs, pauseMs });
    const extension = await FakeExtension.connect(stale.config.socketPath);
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const tab = extension.addTab('https://a.example', 'a');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${stale.config.port}/devtools/browser/a`);
      const closed = new Promise<number>((done) => agent.ws.once('close', () => done(performance.now())));
      const sessionId = await agent.attach(tab.targetId);
      await pause(pauseMs * 2);
      assert.equal(agent.ws.readyState, WebSocket.OPEN, 'newer code just came: the long silence is wanted');
      const long = performance.now() + idleMs;
      while (performance.now() < long) {
        await agent.call('Browser.getVersion');
        await pause(100);
      }
      const { tabId } = tab;
      const saving = (method: string, params: object) =>
        extension.event({ tabId, method, params: { guid: 'g1', url: 'https://a.example/a.csv', ...params } });
      const works: [string, () => unknown, () => unknown][] = [
        [
          'a recording',
          () => agent.call('Page.startScreencast', {}, sessionId),
          () => agent.call('Page.stopScreencast', {}, sessionId),
        ],
        [
          'intercepted requests',
          () => agent.call('Fetch.enable', {}, sessionId),
          () => agent.call('Fetch.disable', {}, sessionId),
        ],
        [
          'a download',
          () => saving('Page.downloadWillBegin', { suggestedFilename: 'a.csv' }),
          () => saving('Page.downloadProgress', { state: 'canceled' }),
        ],
      ];
      for (const [what, starts, ends] of works) {
        await starts();
        await agent.call('Browser.getVersion');
        await pause(pauseMs * 2);
        assert.equal(agent.ws.readyState, WebSocket.OPEN, what);
        await ends();
        await agent.call('Browser.getVersion');
      }
      const listed = async (): Promise<string> => {
        const asked = await fetch(`http://127.0.0.1:${stale.config.port}/downloads/a`, { headers: AUTH });
        assert.equal(asked.status, 200);
        return asked.text();
      };
      for (const end = performance.now() + pauseMs * 2; performance.now() < end; await pause(100)) await listed();
      assert.equal(agent.ws.readyState, WebSocket.OPEN, 'it waits for its download, as `tabrika download` does');
      saving('Page.downloadWillBegin', { guid: 'g2', suggestedFilename: 'a.csv' }); // its tab closed: no end is heard
      await until(async () => (await listed()).includes('g2') || undefined, 'the download');
      const now = Date.now;
      mock.method(Date, 'now', () => now() + 10 * 60_000);
      await agent.call('Browser.getVersion');
      const last = performance.now();
      const waited = (await closed) - last;
      assert.ok(waited >= pauseMs - 50 && waited < idleMs - 500, `closed after ${Math.round(waited)} ms`);
    } finally {
      mock.restoreAll();
      extension.close();
      await stale.stop();
    }
  });

  it('never closes an agent whose command waits for its answer, however long', async () => {
    let restarts = 0;
    const stale = await startRelay({ folderVersion: () => '99.0.0', onStale: () => restarts++, idleMs: 200 });
    const extension = await FakeExtension.connect(stale.config.socketPath);
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const tab = extension.addTab('https://a.example', 'a');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${stale.config.port}/devtools/browser/a`);
      const release = extension.hold('attach');
      const attached = agent.call('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
      await until(() => extension.sent('attach').length > 0, 'the attach');
      await new Promise((done) => setTimeout(done, 800)); // four times the idle time, the command still waiting
      assert.equal(agent.ws.readyState, WebSocket.OPEN);
      assert.equal(restarts, 0);
      release();
      await attached;
      await until(() => restarts === 1, 'the restart once it is silent', 4000);
    } finally {
      extension.close();
      await stale.stop();
    }
  });

  it('closes no agent for an extension that cannot take the newer code', async () => {
    const folder = await startRelay({ folderBuild: () => 'b2', idleMs: 200 });
    const early = await FakeExtension.connect(folder.config.socketPath, 'Google Chrome', VERSION, undefined, 'b1');
    early.reloadAnswer = undefined; // an early 0.2.0 build that does not know the request: marked, never reloaded
    const current = await FakeExtension.connect(folder.config.socketPath, 'Brave', VERSION, undefined, 'b2');
    try {
      await until(() => folder.relay.browserNames().length === 2, 'both browsers');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${folder.config.port}/devtools/browser/a?browser=brave`);
      await new Promise((done) => setTimeout(done, 800));
      assert.equal(agent.ws.readyState, WebSocket.OPEN);
      agent.close();
    } finally {
      early.close();
      current.close();
      await folder.stop();
    }
  });

  it('says in `tabrika status` that it was started where it can look for no update, and what to do', async () => {
    const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
    for (const apart of ['Claude_x', undefined]) {
      const relay = await startRelay(apart === undefined ? {} : { apart });
      const { home, port, socketPath } = relay.config;
      writeFileSync(join(home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
      writeFileSync(join(home, 'update-checked'), ''); // just now: no update starts in the background
      const status = () =>
        new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
          const env = { ...process.env, TABRIKA_HOME: home, TABRIKA_PORT: String(port), TABRIKA_TOKEN_FILE: '' };
          // async: the relay answers from this process
          execFile(process.execPath, [cli, 'status'], { env, timeout: 20_000 }, (error, stdout, stderr) =>
            resolve({ code: error === null ? 0 : error.code, stdout, stderr }),
          );
        });
      const line = /^tabrika: the relay was started inside .*\(Claude_x\).*Sign out of Windows.*`tabrika\.cmd update`/m;
      const says = (stderr: string) => assert.equal(line.test(stderr), apart !== undefined, stderr);
      let browser: FakeExtension | undefined;
      try {
        const none = await status();
        assert.equal(none.code, 3, 'no browser yet');
        says(none.stderr);
        browser = await FakeExtension.connect(socketPath);
        await until(() => relay.relay.browserNames().length > 0, 'the extension to connect');
        const { code, stdout, stderr } = await status();
        assert.equal(code, 0, stderr);
        assert.match(stdout, /^ok: /);
        says(stderr);
      } finally {
        browser?.close();
        await relay.stop();
      }
    }
  });

  it('says that agents work while one sends anything, and nothing before, or once it is silent', async () => {
    let said = 0;
    const relay = await startRelay({ idleMs: 100, onWork: () => said++ }); // it looks every 50 ms
    const browser = await FakeExtension.connect(relay.config.socketPath);
    try {
      await until(() => relay.relay.browserNames().length > 0, 'the extension to connect');
      await new Promise((done) => setTimeout(done, 200));
      assert.equal(said, 0, 'no agent came yet');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${relay.config.port}/devtools/browser/a`);
      await until(() => said > 0, 'the first word of it');
      await new Promise((done) => setTimeout(done, 150));
      const before = said;
      await new Promise((done) => setTimeout(done, 200));
      assert.equal(said, before, 'connected, and silent');
      await agent.call('Browser.getVersion');
      await until(() => said > before, 'the word of its next command');
      agent.close();
    } finally {
      browser.close();
      await relay.stop();
    }
  });

  it('leaves silent agents alone when the folder holds no newer code', async () => {
    let restarts = 0;
    const current = await startRelay({ folderVersion: () => VERSION, onStale: () => restarts++, idleMs: 100 });
    const browser = await FakeExtension.connect(current.config.socketPath);
    try {
      await until(() => current.relay.browserNames().length > 0, 'the extension to connect');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${current.config.port}/devtools/browser/a`);
      await new Promise((done) => setTimeout(done, 400));
      assert.equal(agent.ws.readyState, WebSocket.OPEN);
      assert.equal(restarts, 0);
      agent.close();
    } finally {
      browser.close();
      await current.stop();
    }
  });

  it('restarts the relay on it once the last agent leaves, never under one', async () => {
    let restarts = 0;
    const stale = await startRelay({ folderVersion: () => '99.0.0', onStale: () => restarts++ });
    const browser = await FakeExtension.connect(stale.config.socketPath);
    try {
      await until(() => stale.relay.browserNames().length > 0, 'the extension to connect');
      const url = (name: string) => `ws://127.0.0.1:${stale.config.port}/devtools/browser/${name}`;
      const one = await AgentClient.connect(url('a'));
      const two = await AgentClient.connect(url('b'));
      one.close();
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(restarts, 0);
      two.close();
      await until(() => restarts === 1, 'the restart');
    } finally {
      browser.close();
      await stale.stop();
    }
  });

  it('asks an older extension again to reload once the last agent leaves', async () => {
    const old = await FakeExtension.connect(relay.config.socketPath, 'Brave', '0.0.1');
    await until(() => old.sent('reload')[0], 'the first ask');
    const client = await agent('a');
    client.close();
    await until(() => old.sent('reload').length === 2, 'the ask once nobody works');
    old.close();
  });
});

describe('sessions', () => {
  it('attaches, announces the session first, runs commands and routes events', async () => {
    const tab = extension.addTab('https://mail.example');
    extension.answers.set('Runtime.evaluate', { result: { type: 'number', value: 2 } });
    const client = await agent('a', '?tabs=all');
    const sessionId = await client.attach(tab.targetId);
    assert.equal(client.events[0]?.method, 'Target.attachedToTarget');
    assert.equal(client.events[0]?.params.sessionId, sessionId);
    assert.deepEqual(await client.run('Runtime.evaluate', { expression: '1+1' }, sessionId), {
      result: { type: 'number', value: 2 },
    });
    assert.deepEqual(extension.sent('command').at(-1), {
      id: extension.sent('command').at(-1)?.id,
      op: 'command',
      tabId: tab.tabId,
      method: 'Runtime.evaluate',
      params: { expression: '1+1' },
    });
    extension.event({ tabId: tab.tabId, method: 'Page.frameNavigated', params: { frame: {} } });
    const event = await until(() => client.events.find(({ method }) => method === 'Page.frameNavigated'), 'event');
    assert.equal(event.sessionId, sessionId);
  });

  it("returns chrome.debugger's errors as CDP errors", async () => {
    const tab = extension.addTab('https://a.example', 'a');
    extension.answers.set('DOM.describeNode', JSON.stringify({ code: -32000, message: 'Could not find node' }));
    const client = await agent('a');
    const reply = await client.call('DOM.describeNode', { nodeId: 7 }, await client.attach(tab.targetId));
    assert.deepEqual(reply.error, { code: -32000, message: 'Could not find node' });
  });

  it('drops what would bring the browser forward and refuses the certificate checks, without reaching the browser', async () => {
    const tab = extension.addTab('https://mail.example');
    const client = await agent('a', '?tabs=all');
    const sessionId = await client.attach(tab.targetId);
    assert.deepEqual(await client.run('Page.bringToFront', {}, sessionId), {});
    assert.deepEqual(await client.run('Page.setDownloadBehavior', { behavior: 'allow' }, sessionId), {});
    const refused = await client.call('Security.setIgnoreCertificateErrors', { ignore: true }, sessionId);
    assert.match(refused.error?.message ?? '', /^tabrika: Security\.setIgnoreCertificateErrors is blocked: /);
    assert.deepEqual(extension.sent('command'), []);
  });

  it('keeps an agent limited to the web to web addresses, and puts no file of the Mac in a form', async () => {
    const client = await agent('a', '?web=only');
    for (const url of [
      'file:///etc/hosts',
      'chrome://settings',
      'javascript:alert(1)',
      ' file:///etc/hosts',
      'about:x',
    ]) {
      const reply = await client.call('Target.createTarget', { url });
      assert.match(reply.error?.message ?? '', /web addresses only/, url);
    }
    // a blank page's address is one, whatever follows it (extension/src/blank-address.ts)
    for (const url of ['about:blank', 'about:blank#top', 'about:blank?x'])
      for (const method of ['Target.createTarget', 'Page.navigate'])
        assert.equal(webOnlyRefusal(method, { url }), undefined, `${method} ${url}`);
    const { targetId } = await client.run('Target.createTarget', { url: 'https://a.example' });
    const sessionId = await client.attach(targetId as string);
    const navigated = await client.call('Page.navigate', { url: 'file:///Users/someone/.ssh/id_ed25519' }, sessionId);
    assert.match(navigated.error?.message ?? '', /web addresses only/);
    const upload = await client.call('DOM.setFileInputFiles', { files: ['/etc/hosts'], nodeId: 1 }, sessionId);
    assert.match(upload.error?.message ?? '', /web only/);
    assert.deepEqual(
      extension
        .sent('command')
        .map(({ method }) => method)
        .filter((method) => method === 'Page.navigate' || method === 'DOM.setFileInputFiles'),
      [],
    );
    assert.deepEqual(
      extension.sent('openTab').map(({ url }) => url),
      ['https://a.example'],
    );
  });

  it('sends a tab no browser-wide Target or Browser method', async () => {
    const tab = extension.addTab('https://mail.example', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    for (const method of ['Target.createTarget', 'Target.closeTarget', 'Target.getTargets', 'Browser.getVersion']) {
      const reply = await client.call(method, {}, sessionId);
      assert.match(reply.error?.message ?? '', /is not one Tabrika runs/, method);
    }
    await client.run(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      sessionId,
    );
  });

  it("keeps the person's cookies out of what an agent sends and of the network events it gets", async () => {
    const tab = extension.addTab('https://mail.example', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    await client.run('Network.setExtraHTTPHeaders', { headers: { 'X-Test': '1', Cookie: 'sid=1' } }, sessionId);
    const sent = extension.sent('command').find(({ method }) => method === 'Network.setExtraHTTPHeaders');
    assert.deepEqual(sent?.params, { headers: { 'X-Test': '1' } });
    extension.event({
      tabId: tab.tabId,
      method: 'Network.requestWillBeSentExtraInfo',
      params: {
        requestId: '1',
        headers: { cookie: 'sid=secret', accept: '*/*' },
        associatedCookies: [{ cookie: { name: 'sid', value: 'secret', httpOnly: true } }],
      },
    });
    extension.event({
      tabId: tab.tabId,
      method: 'Network.responseReceived',
      params: {
        requestId: '1',
        type: 'XHR',
        response: { status: 200, headers: { 'Set-Cookie': 'sid=secret; HttpOnly', 'Content-Type': 'text/html' } },
      },
    });
    const info = await until(
      () => client.events.find(({ method }) => method === 'Network.requestWillBeSentExtraInfo'),
      'the request event',
    );
    const response = await until(
      () => client.events.find(({ method }) => method === 'Network.responseReceived'),
      'the response event',
    );
    assert.deepEqual(info.params, { requestId: '1', headers: { accept: '*/*' } });
    assert.deepEqual((response.params as { response: unknown }).response, {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
    assert.doesNotMatch(JSON.stringify(client.events), /secret/);
  });

  it('refuses any method off its allow list, naming it, without reaching the browser', async () => {
    const tab = extension.addTab('https://mail.example');
    const client = await agent('a', '?tabs=all');
    const sessionId = await client.attach(tab.targetId);
    for (const method of ['SystemInfo.getInfo', 'Target.createBrowserContext', 'Storage.getUsageAndQuota']) {
      const reply = await client.call(method, {}, sessionId);
      assert.match(reply.error?.message ?? '', new RegExp(`${method.replace('.', '\\.')} is not one Tabrika runs`));
    }
    const browserWide = await client.call('SystemInfo.getInfo');
    assert.match(browserWide.error?.message ?? '', /SystemInfo\.getInfo is not one Tabrika runs/);
    assert.deepEqual(extension.sent('command'), []);
  });

  it("refuses another agent's session", async () => {
    const tab = extension.addTab('https://mail.example');
    const sessionId = await (await agent('a', '?tabs=all')).attach(tab.targetId);
    const reply = await (await agent('b', '?tabs=all')).call('Runtime.evaluate', { expression: '1' }, sessionId);
    assert.equal(reply.error?.code, -32001);
  });

  it("runs commands in a tab's frames and workers for the agents on that tab only", async () => {
    const tab = extension.addTab('https://mail.example');
    const client = await agent('a', '?tabs=all');
    const other = await agent('b', '?tabs=all');
    await client.attach(tab.targetId);
    extension.event({ tabId: tab.tabId, method: 'Target.attachedToTarget', params: { sessionId: 'child-1' } });
    const attached = () => client.events.filter(({ method }) => method === 'Target.attachedToTarget').length;
    await until(() => attached() === 2, 'the child session');
    await client.run('Runtime.enable', {}, 'child-1');
    assert.equal(extension.sent('command').at(-1)?.sessionId, 'child-1');
    assert.equal((await other.call('Runtime.enable', {}, 'child-1')).error?.code, -32001);
  });

  it("sets each agent's settings again when the browser attached again to its tab, before the agent's next command", async () => {
    const tab = extension.addTab('https://a.example', 'a');
    extension.answers.set('Page.addScriptToEvaluateOnNewDocument', { identifier: '1' });
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    await client.run('Runtime.enable', {}, sessionId);
    assert.deepEqual(await client.run('Page.addScriptToEvaluateOnNewDocument', { source: 'x' }, sessionId), {
      identifier: '1',
    });
    const metrics = { width: 800, height: 600, deviceScaleFactor: 1, mobile: false };
    await client.run('Emulation.setDeviceMetricsOverride', metrics, sessionId);
    await client.run('Runtime.evaluate', { expression: 'document.title' }, sessionId); // reads nothing to set again
    extension.event({ tabId: tab.tabId, method: 'Target.attachedToTarget', params: { sessionId: 'child-1' } });
    await until(() => client.events.filter(({ method }) => method === 'Target.attachedToTarget').length === 2, 'child');
    const before = extension.sent('command').length;
    extension.answers.set('Page.addScriptToEvaluateOnNewDocument', { identifier: '7' });

    extension.send({ event: 'reattached', tabId: tab.tabId });
    await client.run('Page.removeScriptToEvaluateOnNewDocument', { identifier: '1' }, sessionId);

    const sent = extension.sent('command').slice(before);
    assert.deepEqual(
      sent.map(({ method }) => method),
      [
        // the tab readied for its agent again: the new-tab guard and focus emulation
        'Runtime.addBinding',
        'Page.addScriptToEvaluateOnNewDocument',
        'Runtime.evaluate',
        'Emulation.setFocusEmulationEnabled',
        // the agent's settings, in its order
        'Runtime.enable',
        'Page.addScriptToEvaluateOnNewDocument',
        'Emulation.setDeviceMetricsOverride',
        // its next command, with the identifier Chrome gave the script this time
        'Page.removeScriptToEvaluateOnNewDocument',
      ],
    );
    assert.deepEqual(sent[6]?.params, metrics);
    assert.deepEqual(sent[7]?.params, { identifier: '7' });
    // the relay's own guard is '7' here too, and no script of the agent's any more: nothing reaches the browser
    const removal = await client.call('Page.removeScriptToEvaluateOnNewDocument', { identifier: '7' }, sessionId);
    assert.equal(removal.error?.message, 'Script not found');
    assert.equal(extension.sent('command').length, before + sent.length);
    const told = client.events.filter((event) => event.sessionId === sessionId).map(({ method }) => method);
    assert.ok(told.includes('Runtime.executionContextsCleared'));
    const childGone = client.events.find(
      ({ method, params }) => method === 'Target.detachedFromTarget' && params.sessionId === 'child-1',
    );
    assert.equal(childGone?.sessionId, sessionId);
    assert.equal((await client.call('Runtime.enable', {}, 'child-1')).error?.code, -32001);
  });

  it('stops debugging a tab the browser attached to again once no agent uses it', async () => {
    const tab = extension.addTab('https://a.example', 'a');
    extension.send({ event: 'reattached', tabId: tab.tabId });
    await until(() => extension.sent('detach').length === 1, 'the detach');
    assert.equal(extension.sent('detach')[0]?.tabId, tab.tabId);
  });

  it('stops debugging every tab its last agent leaves', async () => {
    const persons = extension.addTab('https://mail.example');
    const owned = extension.addTab('https://a.example', 'a');
    const shared = extension.addTab('https://b.example');
    const client = await agent('a', '?tabs=all');
    const other = await agent('b', '?tabs=all');
    for (const tab of [persons, owned, shared]) await client.attach(tab.targetId);
    await other.attach(shared.targetId);
    client.close();
    await until(() => extension.sent('detach').length === 2, 'two detaches');
    assert.deepEqual(
      extension
        .sent('detach')
        .map(({ tabId }) => tabId)
        .sort(),
      [persons.tabId, owned.tabId],
    );
  });

  it('stops debugging a tab when its agent leaves while the debugger attaches', async () => {
    const tab = extension.addTab('https://a.example', 'a');
    const client = await agent('a');
    const release = extension.hold('attach');
    void client.call('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    await until(() => extension.sent('attach').length > 0, 'the attach');
    const closed = new Promise((resolve) => client.ws.once('close', resolve));
    client.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50)); // the relay hears of it
    release();
    await until(() => extension.sent('detach').length > 0, 'the detach');
    assert.deepEqual(
      extension.sent('detach').map(({ tabId }) => tabId),
      [tab.tabId],
    );
  });

  it('tells the agent when the debugger leaves a tab', async () => {
    const tab = extension.addTab('https://a.example', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    extension.send({ event: 'detached', tabId: tab.tabId, reason: 'canceled_by_user' });
    const event = await until(
      () => client.events.find(({ method }) => method === 'Target.detachedFromTarget'),
      'detach',
    );
    assert.deepEqual(event.params, { sessionId, targetId: tab.targetId });
    assert.equal((await client.call('Page.enable', {}, sessionId)).error?.code, -32001);
  });

  it("tells the agent why a page left to another extension's frame cannot be attached again", async () => {
    const tab = extension.addTab('https://github.example/confirm', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    extension.send({ event: 'detached', tabId: tab.tabId, reason: 'foreign_frames', extensions: ['abcdefgh'] });
    const event = await until(
      () => client.events.find(({ method }) => method === 'Target.detachedFromTarget'),
      'detach',
    );
    assert.deepEqual(event.params, { sessionId, targetId: tab.targetId });
    const notices = async () =>
      (
        (await (
          await fetch(`http://127.0.0.1:${relay.config.port}/status?agent=a`, { headers: AUTH })
        ).json()) as RelayStatus
      ).agent?.notices ?? [];
    assert.match((await notices())[0] ?? '', /another extension \(abcdefgh\) keeps putting its frame into this page/);
    extension.failures.set('attach', 'tabrika: another extension (abcdefgh) keeps putting its frame into this page');
    const again = await client.call('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
    assert.match(again.error?.message ?? '', /another extension \(abcdefgh\) keeps putting its frame/);
    extension.failures.delete('attach'); // the person did the step and the tab went on: Tabrika works in it again
    await client.attach(tab.targetId);
    assert.deepEqual(await notices(), []);
  });

  it('keeps such a notice for its own agent only, and drops it when the tab goes on or closes', async () => {
    const tab = extension.addTab('https://github.example/confirm', 'a');
    const other = extension.addTab('https://b.example', 'b');
    const a = await agent('a');
    const b = await agent('b');
    await a.attach(tab.targetId);
    await b.attach(other.targetId);
    const noticesOf = async (name: string) =>
      (
        (await (
          await fetch(`http://127.0.0.1:${relay.config.port}/status?agent=${name}`, { headers: AUTH })
        ).json()) as RelayStatus
      ).agent?.notices ?? [];
    extension.send({ event: 'detached', tabId: tab.tabId, reason: 'foreign_frames', extensions: [] });
    await until(async () => (await noticesOf('a')).length === 1, 'the notice');
    assert.match((await noticesOf('a'))[0] ?? '', /another extension \(unknown\)/);
    assert.deepEqual(await noticesOf('b'), []);
    extension.send({ event: 'tabUpdated', target: { ...tab, url: 'https://github.example/confirm#again' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await noticesOf('a')).length, 1, 'a hash keeps the page');
    extension.send({ event: 'tabUpdated', target: { ...tab, url: 'https://github.example/settings' } });
    await until(async () => (await noticesOf('a')).length === 0, 'the notice cleared on another address');
    await a.attach(tab.targetId);
    extension.send({ event: 'detached', tabId: tab.tabId, reason: 'foreign_frames', extensions: ['abcdefgh'] });
    await until(async () => (await noticesOf('a')).length === 1, 'the second notice');
    extension.send({ event: 'tabRemoved', tabId: tab.tabId });
    await until(async () => (await noticesOf('a')).length === 0, 'the notice cleared on close');
  });
});

describe("the relay's own commands", () => {
  it("ready an agent's tab even when the page never answers one of them", async () => {
    const limited = await startRelay({ ownCommandMs: 100 });
    const browser = await FakeExtension.connect(limited.config.socketPath);
    try {
      await until(() => limited.relay.browserNames().length > 0, 'the extension to connect');
      browser.unanswered.add('Runtime.evaluate'); // the guard script, run when an agent's tab is readied
      const tab = browser.addTab('https://a.example', 'a');
      const client = await AgentClient.connect(limited.url('/devtools/browser/a'));
      const started = Date.now();
      const sessionId = await client.attach(tab.targetId);
      assert.ok(Date.now() - started < 5000, 'the attach waited for the unanswered command');
      const readied = browser.sent('command').map(({ method }) => method);
      for (const method of [
        'Runtime.addBinding',
        'Page.addScriptToEvaluateOnNewDocument',
        'Emulation.setFocusEmulationEnabled',
      ]) {
        assert.ok(readied.includes(method), `${method} was sent`);
      }
      assert.equal((await client.call('Page.enable', {}, sessionId)).error, undefined);
      client.close();
    } finally {
      browser.close();
      await limited.stop();
    }
  });

  it('give an agent its look back without holding it when the page never answers', async () => {
    const limited = await startRelay({ ownCommandMs: 100 });
    const browser = await FakeExtension.connect(limited.config.socketPath);
    try {
      await until(() => limited.relay.browserNames().length > 0, 'the extension to connect');
      const tab = browser.addTab('https://a.example', 'a');
      const first = await AgentClient.connect(limited.url('/devtools/browser/a'));
      const firstSession = await first.attach(tab.targetId);
      const phone = { width: 393, height: 852, deviceScaleFactor: 3, mobile: true };
      await first.call('Emulation.setDeviceMetricsOverride', phone, firstSession);
      first.close();
      browser.unanswered.add('Emulation.setDeviceMetricsOverride');
      const again = await AgentClient.connect(limited.url('/devtools/browser/a'));
      const started = Date.now();
      const sessionId = await again.attach(tab.targetId);
      assert.ok(Date.now() - started < 5000, 'the attach waited for the unanswered look');
      const given = browser.sent('command').filter(({ method }) => method === 'Emulation.setDeviceMetricsOverride');
      assert.equal(given.length, 2, 'the look was sent back');
      assert.equal((await again.call('Page.enable', {}, sessionId)).error, undefined);
      again.close();
    } finally {
      browser.close();
      await limited.stop();
    }
  });
});

describe('downloads', () => {
  /** The agent's downloads, as `tabrika download` reads them. */
  async function downloadsOf(name: string): Promise<{ id: string; state: string; path?: string }[]> {
    const response = await fetch(`http://127.0.0.1:${relay.config.port}/downloads/${name}`, { headers: AUTH });
    return ((await response.json()) as { downloads: { id: string; state: string; path?: string }[] }).downloads;
  }

  function download(tabId: number, guid: string, url: string, state?: 'completed' | 'canceled'): void {
    if (state === undefined) {
      const params = { guid, url, suggestedFilename: 'report.csv', frameId: 'F' };
      extension.event({ tabId, method: 'Page.downloadWillBegin', params });
    } else extension.event({ tabId, method: 'Page.downloadProgress', params: { guid, state } });
  }

  it("follows a download from the agent's own tab to the file the browser saved", async () => {
    const tab = extension.addTab('https://bank.example', 'a');
    const client = await agent('a');
    const sessionId = await client.attach(tab.targetId);
    await client.run('Page.enable', {}, sessionId);
    download(tab.tabId, 'g1', 'https://bank.example/report.csv');
    await until(async () => (await downloadsOf('a')).length === 1 || undefined, 'the download');
    assert.equal((await downloadsOf('a'))[0]?.state, 'inProgress');
    extension.saved.set('https://bank.example/report.csv', { path: '/Users/me/Downloads/report.csv', bytes: 12 });
    download(tab.tabId, 'g1', 'https://bank.example/report.csv', 'completed');
    const done = await until(async () => {
      const [first] = await downloadsOf('a');
      return first?.state === 'completed' ? first : undefined;
    }, 'the saved file');
    assert.equal(done.path, '/Users/me/Downloads/report.csv');
    assert.equal(extension.sent('findDownload')[0]?.url, 'https://bank.example/report.csv');
    extension.localAllowed.set('b', { all: false });
    assert.deepEqual(await downloadsOf('b'), [], "another agent's list holds none of them");
  });

  it("never gives an agent a download from one of the person's tabs", async () => {
    const persons = extension.addTab('https://mail.example');
    const client = await agent('a', '?tabs=all');
    const sessionId = await client.attach(persons.targetId);
    await client.run('Page.enable', {}, sessionId);
    download(persons.tabId, 'g2', 'https://mail.example/attachment.pdf');
    download(persons.tabId, 'g2', 'https://mail.example/attachment.pdf', 'completed');
    await until(
      () => client.events.some(({ method }) => method === 'Page.downloadProgress') || undefined,
      'the events',
    );
    assert.deepEqual(await downloadsOf('a'), []);
    assert.deepEqual(extension.sent('findDownload'), []);
  });

  it('says a download was canceled, and failed when the browser lists no file for it', async () => {
    const tab = extension.addTab('https://bank.example', 'a');
    const client = await agent('a');
    await client.run('Page.enable', {}, await client.attach(tab.targetId));
    download(tab.tabId, 'g3', 'https://bank.example/a.csv');
    download(tab.tabId, 'g3', 'https://bank.example/a.csv', 'canceled');
    await until(async () => (await downloadsOf('a'))[0]?.state === 'canceled' || undefined, 'canceled');
    download(tab.tabId, 'g4', 'https://bank.example/b.csv');
    download(tab.tabId, 'g4', 'https://bank.example/b.csv', 'completed');
    const failed = async () => (await downloadsOf('a')).find(({ id }) => id === 'g4')?.state === 'failed' || undefined;
    await until(failed, 'failed', 5_000);
  });
});

describe('when the browser leaves', () => {
  it('disconnects its agents, so they reconnect', async () => {
    const client = await agent('a');
    const closed = new Promise<number>((resolve) => client.ws.once('close', resolve));
    extension.close();
    assert.equal(await closed, 1011);
  });
});

describe('pairing by a link', () => {
  const BRAVE = 'Brave Browser (someone)';
  const INSTALL_A = 'A'.repeat(22);
  const INSTALL_B = 'B'.repeat(22);
  let brave: FakeExtension;
  let edge: FakeExtension;

  const base = () => `http://127.0.0.1:${relay.config.port}`;
  type Answer = { status: number; body: Record<string, unknown> };
  async function call(path: string, init: RequestInit = {}): Promise<Answer> {
    const response = await fetch(`${base()}${path}`, init);
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  }
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  type Link = { id: string; code: string; claim: string };
  async function linkFor(agentName: string, extra: Record<string, unknown> = {}): Promise<Link> {
    const { status, body } = await post('/pair', { agent: agentName, sites: SITES, ...extra });
    assert.equal(status, 201, JSON.stringify(body));
    const [, id = '', code = ''] = /\/pair\/([^#]+)#(.+)$/.exec(String(body.link)) ?? [];
    return { id, code, claim: String(body.claim) };
  }
  const state = (link: Link) => call(`/pair/${link.id}/state`, { headers: { authorization: `Claim ${link.claim}` } });

  /** The person opens the link in `where` and clicks Allow; the asker takes the token. */
  async function allow(where: FakeExtension, link: Link, tabId = 70, grant = GRANT): Promise<string> {
    where.send({ event: 'pairOpened', tabId, id: link.id, code: link.code });
    await until(
      () => where.sent('pairPrompt').some((prompt) => prompt.link === link.id && prompt.state === 'ask'),
      'the ask',
    );
    where.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant });
    const allowed = await until(async () => {
      const { body } = await state(link);
      return body.state === 'allowed' ? body : undefined;
    }, 'the Allow');
    assert.equal((await post(`/pair/${link.id}/ack`, undefined, { authorization: `Claim ${link.claim}` })).status, 200);
    return String(allowed.token);
  }

  async function paired(agentName = 'my-agent', where = brave): Promise<Link & { token: string }> {
    const link = await linkFor(agentName);
    return { ...link, token: await allow(where, link) };
  }

  beforeEach(async () => {
    brave = await FakeExtension.connect(
      relay.config.socketPath,
      'Brave Browser',
      VERSION,
      'someone',
      undefined,
      INSTALL_A,
    );
    edge = await FakeExtension.connect(
      relay.config.socketPath,
      'Microsoft Edge',
      VERSION,
      undefined,
      undefined,
      INSTALL_B,
    );
    await until(() => relay.relay.browserNames().length === 3, 'three browsers');
  });

  afterEach(() => {
    brave.close();
    edge.close();
  });

  it('gives the token to the claim alone, once allowed, and never for an unanswered link', async () => {
    const link = await linkFor('my-agent');
    assert.deepEqual((await state(link)).body, { state: 'waiting', sites: SITES });
    assert.equal((await call(`/pair/${link.id}/state`, { headers: { authorization: 'Claim wrong' } })).status, 404);
    const token = await allow(brave, link);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    const after = (await state(link)).body;
    assert.equal(after.state, 'allowed');
    assert.equal(after.token, undefined, 'no token after the ack');
    assert.equal(after.browser, BRAVE);
  });

  it('lets a paired token work for its agent, in its browser, on its own tabs only', async () => {
    const { token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    await mine.run('Target.createTarget', { url: 'https://example.com' });
    assert.equal(brave.sent('openTab').length, 1);
    assert.equal(edge.sent('openTab').length + extension.sent('openTab').length, 0);
    assert.equal(await refusal(relay.url('/devtools/browser/other'), bearer(token)), 403);
    assert.equal(await refusal(relay.url('/devtools/browser/my-agent?tabs=all'), bearer(token)), 403);
    assert.equal(await refusal(relay.url('/devtools/browser/my-agent?browser=edge'), bearer(token)), 403);
    // the relay token still does all of them
    const other = await agent('other', '?tabs=all&browser=edge');
    assert.ok(await other.run('Target.getTargets'));
  });

  it('keeps a paired agent to its sites: no file: page, no file of the computer in a form', async () => {
    const { token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    const file = await mine.call('Target.createTarget', { url: 'file:///Users/someone/.tabrika/token' });
    assert.match(file.error?.message ?? '', /^tabrika: my-agent may not open file:: its sites are example\.com/);
    const target = await mine.run('Target.createTarget', { url: 'https://example.com' });
    const session = await mine.attach(String(target.targetId));
    const went = await mine.call('Page.navigate', { url: 'file:///etc/hosts' }, session);
    assert.match(went.error?.message ?? '', /may not open file:/);
    const upload = await mine.call('DOM.setFileInputFiles', { files: ['/etc/hosts'], nodeId: 1 }, session);
    assert.match(upload.error?.message ?? '', /^tabrika: my-agent uploads only files it sent: run tabrika upload/);
    assert.deepEqual(
      brave.sent('openTab').map(({ url }) => url),
      ['https://example.com'],
    );
  });

  it("lists a pairing's own downloads alone, without where they were saved, and none to a later pairing of its name (AT9)", async () => {
    const first = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(first.token));
    agents.push(mine);
    const { targetId } = await mine.run('Target.createTarget', { url: 'https://example.com/reports' });
    const session = await mine.attach(String(targetId));
    await mine.run('Page.enable', {}, session);
    const tab = [...brave.tabs.values()].find((each) => each.targetId === targetId);
    assert.ok(tab !== undefined);
    const url = 'https://example.com/report.csv';
    const download = (tabId: number, guid: string, state?: 'completed') =>
      brave.event(
        state === undefined
          ? { tabId, method: 'Page.downloadWillBegin', params: { guid, url, suggestedFilename: 'report.csv' } }
          : { tabId, method: 'Page.downloadProgress', params: { guid, state } },
      );
    // the person downloads the same address in a tab of their own
    const persons = brave.addTab('https://example.com/reports');
    const local = await AgentClient.connect(relay.url('/devtools/browser/local-agent?tabs=all&browser=brave'));
    agents.push(local);
    await local.run('Page.enable', {}, await local.attach(persons.targetId));
    brave.saved.set(url, { path: '/Users/someone/Downloads/report.csv', bytes: 12 });
    download(persons.tabId, 'g-person');
    download(persons.tabId, 'g-person', 'completed');
    download(tab.tabId, 'g-mine');
    download(tab.tabId, 'g-mine', 'completed');
    const listed = (headers: Record<string, string>) =>
      call('/downloads/my-agent', { headers }).then(({ body }) => body.downloads as Record<string, unknown>[]);
    const done = await until(async () => {
      const [only] = await listed(AUTH);
      return only?.state === 'completed' ? only : undefined;
    }, 'the saved file');
    assert.equal(done.path, '/Users/someone/Downloads/report.csv', 'the relay token hears where');
    assert.deepEqual(await listed(bearer(first.token)), [
      { id: 'g-mine', agent: 'my-agent', pairing: first.id, url, suggestedFilename: 'report.csv', state: 'completed' },
    ]);
    // the pairing ends, and a new one under the same name hears none of the old one's
    assert.deepEqual((await post('/unpair/my-agent', undefined, AUTH)).body, { ended: 1 });
    const second = await paired();
    assert.notEqual(second.id, first.id);
    assert.deepEqual(await listed(bearer(second.token)), []);
    assert.equal((await listed(AUTH)).length, 1, 'kept for the relay token');
  });

  it('names and touches only the bound browser in status, done and downloads', async () => {
    const { token } = await paired();
    const status = (await call('/status?agent=my-agent', { headers: bearer(token) })).body as unknown as RelayStatus;
    assert.deepEqual(
      status.browsers.map(({ name }) => name),
      [BRAVE],
    );
    assert.equal((await call('/status?agent=other', { headers: bearer(token) })).status, 403);
    brave.addTab('https://a.example', 'my-agent');
    edge.addTab('https://b.example', 'my-agent');
    assert.deepEqual((await post('/done/my-agent', undefined, bearer(token))).body, { closed: 1 });
    assert.equal(edge.sent('closeTab').length, 0);
    assert.equal((await call('/downloads/my-agent', { headers: bearer(token) })).status, 200);
    assert.equal(
      (await call('/downloads/my-agent', { headers: AUTH })).status,
      200,
      "the relay token, a pairing's name",
    );
    assert.equal((await post('/done/other', undefined, bearer(token))).status, 403);
    assert.equal((await call('/pairings', { headers: bearer(token) })).status, 403);
  });

  it('tells a paired agent its first change on a Write site was allowed, and keeps it with the pairing (AT11)', async () => {
    const link = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(link.token));
    agents.push(mine);
    const heard = (method: string) => mine.events.filter((event) => event.method === method);
    const grantOf = async () =>
      ((await call('/status?agent=my-agent', { headers: bearer(link.token) })).body as unknown as RelayStatus).grant;
    assert.equal((await grantOf())?.writeAllowed, undefined, 'every Write site starts Read');
    // dropped: another browser profile's word, a site that is not one of the pairing's, an unknown pairing
    edge.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: false });
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'other.example.org', allow: true });
    brave.send({ event: 'firstWriteAnswer', pairing: 'Z'.repeat(22), site: 'example.com', allow: true });
    brave.send({ event: 'firstWriteAsk', pairing: link.id, site: 'example.com' });
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: true });
    await until(() => heard('Tabrika.firstWriteAllowed')[0], 'the Allow told');
    assert.deepEqual(
      heard('Tabrika.firstWriteAllowed').map(({ params }) => params),
      [{ site: 'example.com' }],
    );
    assert.deepEqual(heard('Tabrika.firstWriteRefused'), [], "another profile's word tells nothing");
    assert.deepEqual((await grantOf())?.writeAllowed, ['example.com']);
    const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
      pairings: { id: string; writeAllowed?: string[] }[];
    };
    assert.deepEqual(kept.pairings.find(({ id }) => id === link.id)?.writeAllowed, ['example.com']);
  });

  it('tells a paired agent an Allow its browser lost while the link was down, once, from the next grantHeld (AT11)', async () => {
    const link = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(link.token));
    agents.push(mine);
    const heard = (method: string) => mine.events.filter((event) => event.method === method);
    // the browser's firstWriteAnswer never came; dropped: another profile's word, a site not one of its Write sites
    edge.send({ event: 'grantHeld', id: link.id, writeAllowed: ['example.com'] });
    brave.send({ event: 'grantHeld', id: link.id, writeAllowed: ['other.example.org'] });
    brave.send({ event: 'grantHeld', id: link.id, writeAllowed: ['example.com'] });
    await until(() => heard('Tabrika.firstWriteAllowed')[0], 'the Allow told');
    // each later grantHeld says it again, and the answer may still come: neither tells it again
    brave.send({ event: 'grantHeld', id: link.id, writeAllowed: ['example.com'] });
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: true });
    brave.send({ event: 'grantHeld', id: link.id });
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: false });
    await until(() => heard('Tabrika.firstWriteRefused')[0], 'the events before it handled');
    assert.deepEqual(
      heard('Tabrika.firstWriteAllowed').map(({ params }) => params),
      [{ site: 'example.com' }],
      'told once',
    );
    const status = (await call('/status?agent=my-agent', { headers: bearer(link.token) }))
      .body as unknown as RelayStatus;
    assert.deepEqual(status.grant?.writeAllowed, ['example.com']);
    const kept = JSON.parse(readFileSync(join(relay.config.home, 'pairings.json'), 'utf8')) as {
      pairings: { id: string; writeAllowed?: string[] }[];
    };
    assert.deepEqual(kept.pairings.find(({ id }) => id === link.id)?.writeAllowed, ['example.com']);
  });

  it('tells a paired agent a Refuse or no answer, and keeps nothing (AT11)', async () => {
    const link = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(link.token));
    agents.push(mine);
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: false, reason: 'no answer' });
    brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: 'example.com', allow: false });
    await until(() => mine.events.filter(({ method }) => method === 'Tabrika.firstWriteRefused')[1], 'both told');
    assert.deepEqual(
      mine.events.filter(({ method }) => method === 'Tabrika.firstWriteRefused').map(({ params }) => params),
      [
        { site: 'example.com', reason: 'no answer' },
        { site: 'example.com', reason: 'refused' },
      ],
    );
    const status = (await call('/status?agent=my-agent', { headers: bearer(link.token) }))
      .body as unknown as RelayStatus;
    assert.equal(status.grant?.writeAllowed, undefined);
  });

  it('keeps one pairing per name, apart from the relay token, and at most 5 waiting', async () => {
    await agent('busy');
    assert.equal((await post('/pair', { agent: 'busy', sites: SITES })).status, 409);
    await linkFor('my-agent');
    assert.equal((await post('/pair', { agent: 'my-agent', sites: SITES })).status, 409);
    assert.equal(await refusal(relay.url('/devtools/browser/my-agent')), 409);
    for (const name of ['p2', 'p3', 'p4', 'p5']) await linkFor(name);
    assert.equal((await post('/pair', { agent: 'p6', sites: SITES })).status, 409);
  });

  it('refuses a name whose tabs are still open, so a paired agent never inherits them, naming no browser', async () => {
    edge.addTab('https://left.example', 'claude');
    const answer = await post('/pair', { agent: 'claude', sites: SITES });
    assert.equal(answer.status, 409);
    assert.equal(answer.body.error, 'tabrika: tabs of claude are still open in another browser; pick another name');
    assert.ok(!String(answer.body.error).includes('Edge'), 'any account on this computer may ask: no browser named');
  });

  it('shows a link answered twice, or from a second browser, as used', async () => {
    const link = await linkFor('my-agent');
    await allow(brave, link);
    edge.send({ event: 'pairOpened', tabId: 9, id: link.id, code: link.code });
    await until(
      () => edge.sent('pairPrompt').some(({ state: shown }) => shown === 'used'),
      'used in the second browser',
    );
    edge.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: GRANT });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await state(link)).body.browser, BRAVE);
    brave.send({ event: 'pairOpened', tabId: 71, id: link.id, code: 'x'.repeat(43) });
    await until(() => brave.sent('pairPrompt').some(({ state: shown }) => shown === 'unknown'), 'a wrong code');
  });

  it('ignores an answer from an extension older than 0.7.0, which has no install id', async () => {
    const link = await linkFor('my-agent');
    extension.send({ event: 'pairOpened', tabId: 5, id: link.id, code: link.code });
    extension.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: GRANT });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await state(link)).body.state, 'waiting');
  });

  it('ends a pairing allowed in another browser than --expect names', async () => {
    const link = await linkFor('my-agent', { expect: 'edge' });
    brave.send({ event: 'pairOpened', tabId: 70, id: link.id, code: link.code });
    brave.send({ event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: GRANT });
    const ended = await until(async () => {
      const { body } = await state(link);
      return body.state === 'ended' ? body : undefined;
    }, 'the end');
    assert.match(String(ended.why), /not in the expected edge/);
    assert.equal(ended.token, undefined);
  });

  it('proves a pairing with the hash of its token, and nothing for another', async () => {
    const { id, token } = await paired();
    const nonce = 'ab'.repeat(16);
    const tokenHash = createHash('sha256').update(token).digest('base64url');
    const labelled = createHmac('sha256', tokenHash).update(`tabrika proof: ${nonce}`).digest('hex');
    assert.deepEqual((await call(`/proof/${nonce}?pairing=${id}`)).body, { proof: labelled });
    assert.equal(pairingProof(token, nonce), labelled, 'the CLI and the tunnel expect the labelled one alone');
    assert.equal((await call(`/proof/${nonce}?pairing=${'C'.repeat(22)}`)).status, 404);
    assert.deepEqual((await call(`/proof/${nonce}`)).body, { proof: proofOf(relay.config.token, nonce) });
  });

  it('refuses the new routes from a web page or another host name', async () => {
    const answer = await post('/pair', { agent: 'my-agent', sites: SITES }, { origin: 'https://evil.example' });
    assert.notEqual(answer.status, 201);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: relay.config.port,
          path: '/pair',
          method: 'POST',
          headers: { host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once('error', reject);
      req.end(JSON.stringify({ agent: 'my-agent' }));
    });
    assert.notEqual(status, 201);
    assert.equal(relay.relay.status().agents, 0);
    const link = await linkFor('my-agent');
    const claim = { authorization: `Claim ${link.claim}`, origin: 'https://evil.example' };
    assert.notEqual((await call(`/pair/${link.id}/state`, { headers: claim })).status, 200);
    assert.notEqual((await post(`/pair/${link.id}/ack`, undefined, claim)).status, 200);
  });

  it('keeps a pairing bound to its install across a relay restart', async () => {
    const { token } = await paired();
    brave.close();
    edge.close();
    extension.close();
    await relay.relay.close();
    // the same folder and port: the helper's stop closes only the relay it started, so this one closes here
    const again = new Relay(relay.config, { quietMs: 0, osCheck: NO_OS_CHECK });
    await again.listen();
    try {
      edge = await FakeExtension.connect(
        relay.config.socketPath,
        'Microsoft Edge',
        VERSION,
        undefined,
        undefined,
        INSTALL_B,
      );
      extension = await FakeExtension.connect(relay.config.socketPath);
      await until(() => again.browserNames().length === 2, 'two browsers back');
      assert.equal(await refusal(relay.url('/devtools/browser/my-agent'), bearer(token)), 503);
      brave = await FakeExtension.connect(
        relay.config.socketPath,
        'Brave Browser',
        VERSION,
        'renamed',
        undefined,
        INSTALL_A,
      );
      await until(() => again.browserNames().length === 3, 'brave back');
      const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
      agents.push(mine);
      await mine.run('Target.createTarget', { url: 'https://example.com' });
      assert.equal(brave.sent('openTab').length, 1);
    } finally {
      await again.close();
    }
  });

  it('ends a pairing by tabrika unpair: its connection closes, its tabs close, its token stops', async () => {
    const { token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    await mine.run('Target.createTarget', { url: 'https://example.com' });
    const closed = new Promise((resolve) => mine.ws.once('close', resolve));
    assert.deepEqual((await post('/unpair/my-agent', undefined, AUTH)).body, { ended: 1 });
    await closed;
    await until(() => brave.sent('closeTab').length === 1, 'its tab to close');
    assert.equal(await refusal(relay.url('/devtools/browser/my-agent'), bearer(token)), 403);
    assert.deepEqual(brave.sent('pairings').at(-1)?.list, []);
  });

  it("ends a pairing from its own browser's menu, never from another's", async () => {
    const { id, token } = await paired();
    edge.send({ event: 'pairEnd', id });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await call('/status?agent=my-agent', { headers: bearer(token) })).status, 200);
    brave.send({ event: 'pairEnd', id });
    await until(
      async () => (await call('/status?agent=my-agent', { headers: bearer(token) })).status !== 200,
      'the end',
    );
    assert.equal(await refusal(relay.url('/devtools/browser/my-agent'), bearer(token)), 403);
  });

  it('refuses any agent an extension page or a pairing link', async () => {
    const client = await agent('a');
    const opened = await client.call('Target.createTarget', {
      url: 'chrome-extension://kiccmdmdcjmpgmpephebbgcpliooogcp/page/pair.html',
    });
    assert.match(opened.error?.message ?? '', /never open an extension page or a pairing link/);
    const target = await client.run('Target.createTarget', { url: 'https://example.com' });
    const session = await client.attach(String(target.targetId));
    const port = relay.config.port;
    for (const url of [
      `http://localhost:${port}/pair/x#y`,
      `http://127.1:${port}/pair/x#y`,
      `http://127.0.0.1:${port}/pa\tir/x`,
    ]) {
      const went = await client.call('Page.navigate', { url }, session);
      assert.match(went.error?.message ?? '', /never open an extension page or a pairing link/, url);
    }
    assert.equal((await client.call('Page.navigate', { url: 'http://127.0.0.1:9/pairs' }, session)).error, undefined);
  });

  it('says why a remote link cannot be used when its agent already has a pairing, and nothing secret', async () => {
    writeFileSync(meetingPointPath(relay.config.home), 'meeting.test\n'); // `tabrika meeting-point`
    const held = await paired('my-agent');
    const id = randomId();
    const code = randomSecret();
    brave.send({
      event: 'pairOpened',
      tabId: 80,
      id,
      code,
      remote: { agent: 'my-agent', forMs: 3_600_000, host: 'meeting.test', sites: 'w:example.com' },
    });
    const shown = await until(() => brave.sent('pairPrompt').find((prompt) => prompt.link === id), 'the page');
    assert.equal(shown.state, 'unknown');
    assert.equal(shown.why, 'tabrika: my-agent already has a pairing');
    const text = JSON.stringify(shown);
    for (const secret of [code, linkBrowserSeat(code), held.code, held.claim, held.token, TOKEN]) {
      assert.ok(!text.includes(secret), 'the page gets no token, code or seat');
    }
  });

  it('refuses WebAuthn to a paired agent and to one with the relay token, without reaching the browser', async () => {
    const { token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    const local = await agent('local-agent', '?browser=edge');
    for (const client of [mine, local]) {
      const target = await client.run('Target.createTarget', { url: 'https://example.com' });
      const session = await client.attach(String(target.targetId));
      for (const method of ['WebAuthn.enable', 'WebAuthn.addVirtualAuthenticator']) {
        const reply = await client.call(method, { options: { protocol: 'ctap2', transport: 'usb' } }, session);
        assert.match(reply.error?.message ?? '', /is not one Tabrika runs/, method);
      }
    }
    const sent = [brave, edge, extension].flatMap((each) => each.sent('command'));
    assert.deepEqual(
      sent.filter(({ method }) => method.startsWith('WebAuthn.')),
      [],
    );
  });

  it("keeps a paired agent off the person's own computer and network, and leaves an agent with the token as it was", async () => {
    const { token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    const refused = /^tabrika: my-agent may not open local or private network addresses the person did not allow; /;
    const target = await mine.run('Target.createTarget', { url: 'https://crm.example.com/' });
    const session = await mine.attach(String(target.targetId));
    const commandsBefore = brave.sent('command').length;
    for (const url of [
      'http://127.0.0.1:8080/',
      'http://localhost:3000/',
      'http://app.localhost/',
      'http://192.168.1.10/',
      'http://169.254.169.254/',
      'http://[::1]/',
      'http://10.1.2.3/',
      'http://172.20.0.1/',
      'http://[fe80::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://0x7f000001/',
    ]) {
      const went = await mine.call('Page.navigate', { url }, session);
      assert.match(went.error?.message ?? '', refused, url);
      const opened = await mine.call('Target.createTarget', { url });
      assert.match(opened.error?.message ?? '', refused, url);
    }
    assert.equal(brave.sent('command').length, commandsBefore, 'nothing of it reached the browser');
    assert.equal(brave.sent('openTab').length, 1);
    assert.equal((await mine.call('Page.navigate', { url: 'https://crm.example.com/' }, session)).error, undefined);
    const local = await agent('local-agent', '?browser=edge');
    assert.ok(await local.run('Target.createTarget', { url: 'http://localhost:3000/' }));
  });

  it('takes a name with no dot, a local suffix and shared address space for local, by the address the agent names', () => {
    const refused = (url: string) =>
      `tabrika: my-agent may not open local or private network addresses the person did not allow; ask them for a new pairing that names ${new URL(url).hostname.replace(/\.$/, '')}`;
    for (const url of [
      'http://router/',
      'http://router./',
      'http://ip6-localhost/',
      'http://localhost.localdomain/',
      'http://nas.local/',
      'http://printer.lan/',
      'http://db.internal/',
      'http://box.home.arpa/',
      'http://home.arpa/',
      'http://100.64.0.1/',
      'http://100.127.255.254/',
      'http://[::ffff:100.64.0.1]/',
    ]) {
      assert.equal(localNetworkRefusal('my-agent', 'Page.navigate', { url }), refused(url), url);
      assert.equal(localNetworkRefusal('my-agent', 'Target.createTarget', { url }), refused(url), url);
    }
    for (const url of [
      'https://crm.example.com/',
      'http://100.63.255.255/',
      'http://100.128.0.1/',
      'https://local.example.com/',
      'https://internal.example.com/',
      'about:blank',
    ]) {
      assert.equal(localNetworkRefusal('my-agent', 'Page.navigate', { url }), undefined, url);
    }
    // a kept site goes through, the relay's own port never does
    const nas = [{ host: 'nas.local', write: false }];
    const go = (url: string) => localNetworkRefusal('my-agent', 'Page.navigate', { url }, nas, 4321);
    assert.equal(go('http://nas.local:8080/'), undefined);
    assert.equal(go('http://nas2.local/'), refused('http://nas2.local/'));
    for (const url of ['http://nas.local:4321/pair/x', 'https://crm.example.com:4321/']) {
      assert.equal(go(url), "tabrika: my-agent may not open port 4321: it is Tabrika's own", url);
    }
  });

  it("refuses a new tab to a local address that a page in a paired agent's tab asks for", async () => {
    // The agent names both public sites the page opens, so only the local address is refused.
    const sites = [
      { host: 'b.example', write: true },
      { host: 'crm.example.com', write: true },
    ];
    const token = await allow(brave, await linkFor('my-agent', { sites }), 70, { sites, forMs: 3_600_000 });
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    const target = await mine.run('Target.createTarget', { url: 'https://crm.example.com/' });
    await mine.attach(String(target.targetId));
    const tabId = [...brave.tabs.values()].find(({ targetId }) => targetId === target.targetId)?.tabId ?? 0;
    for (const payload of ['http://127.0.0.1/', 'https://b.example/']) {
      brave.event({ tabId, method: 'Runtime.bindingCalled', params: { name: GUARD_BINDING, payload } });
    }
    await until(() => brave.sent('openTab').length === 2, 'the public new tab');
    assert.deepEqual(
      brave.sent('openTab').map(({ url }) => url),
      ['https://crm.example.com/', 'https://b.example/'],
      'the local one is never opened',
    );
  });

  it('refuses every command once the pairing ended, sends it nothing, and closes the connection within 1 s', async () => {
    const { id, token } = await paired();
    const mine = await AgentClient.connect(relay.url('/devtools/browser/my-agent'), bearer(token));
    agents.push(mine);
    await mine.run('Target.createTarget', { url: 'https://example.com' });
    const before = brave.requests.length;
    const closed = new Promise((resolve) => mine.ws.once('close', resolve));
    // The pairing ends before its connections hear of it: the moment a command could slip through.
    const store = (relay.relay as unknown as { pairings: Pairings }).pairings;
    const pairing = store.live(id);
    assert.ok(pairing !== undefined);
    store.end(pairing, 'the person ended it from the extension menu');
    const started = Date.now();
    const reply = await mine.call('Target.getTargets');
    assert.match(
      reply.error?.message ?? '',
      /my-agent's pairing ended \(the person ended it from the extension menu\)/,
    );
    await closed;
    assert.ok(Date.now() - started < 1000, 'closed within 1 s');
    assert.equal(brave.requests.length, before, 'nothing reached the browser');
  });
});

describe('a pairing past its time', () => {
  it('lapses: its connection closes, its tabs close, and the person is told', async () => {
    let now = Date.now();
    const notices: string[] = [];
    const timed = await startRelay({ clock: () => now, notify: (text) => notices.push(text) });
    const brave = await FakeExtension.connect(
      timed.config.socketPath,
      'Brave Browser',
      VERSION,
      'someone',
      undefined,
      'A'.repeat(22),
    );
    try {
      await until(() => timed.relay.browserNames().length === 1, 'brave');
      const base = `http://127.0.0.1:${timed.config.port}`;
      const asked = (await (
        await fetch(`${base}/pair`, {
          method: 'POST',
          body: JSON.stringify({ agent: 'my-agent', forMs: 60_000, sites: SITES }),
        })
      ).json()) as { link: string; claim: string };
      const [, id = '', code = ''] = /\/pair\/([^#]+)#(.+)$/.exec(asked.link) ?? [];
      brave.send({ event: 'pairOpened', tabId: 3, id, code });
      brave.send({ event: 'pairAnswer', id, code, allow: true, grant: { sites: SITES, forMs: 60_000 } });
      const claim = { authorization: `Claim ${asked.claim}` };
      const token = await until(async () => {
        const body = (await (await fetch(`${base}/pair/${id}/state`, { headers: claim })).json()) as { token?: string };
        return body.token;
      }, 'the token');
      await fetch(`${base}/pair/${id}/ack`, { method: 'POST', headers: claim });
      assert.match(notices[0] ?? '', /^Tabrika: my-agent can now use Brave Browser \(someone\) until /);
      const mine = await AgentClient.connect(timed.url('/devtools/browser/my-agent'), {
        authorization: `Bearer ${token}`,
      });
      await mine.run('Target.createTarget', { url: 'https://example.com' });
      const closed = new Promise((resolve) => mine.ws.once('close', resolve));
      now += 61_000;
      await closed;
      await until(() => brave.sent('closeTab').length === 1, 'its tab to close', 2000);
      assert.equal(
        notices.at(-1),
        "Tabrika: my-agent's pairing with Brave Browser (someone) ended: its time ran out. Its tabs close.",
      );
    } finally {
      brave.close();
      await timed.stop();
    }
  });
});

describe('the link to an extension', () => {
  it("keeps its own request id when a page's request names its link, and refuses arguments that carry an id", async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'tabrika-link-'));
    const path = join(home, 'link.sock');
    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const accepted = new Promise<Socket>((resolve) => server.once('connection', resolve));
    const fake = await FakeExtension.connect(path);
    const link = new ExtensionLink(await accepted);
    const logged = t.mock.method(console, 'log', () => {});
    try {
      await link.ready;
      const started = Date.now();
      assert.equal(await link.request('pairPrompt', { tabId: 7, link: 'L1', state: 'ask' }, 1000), null);
      assert.ok(Date.now() - started < 1000, 'answered within 1 s');
      const [frame] = fake.sent('pairPrompt');
      assert.equal(frame?.link, 'L1');
      assert.equal(typeof frame?.id, 'number', "the relay's own request id");
      const lines = logged.mock.calls.map((call) => call.arguments.map(String).join(' '));
      assert.ok(!lines.some((line) => line.includes('did not answer')), 'no request timed out');
      const withId = { tabId: 7, link: 'L1', state: 'ask', id: 'L1' } as unknown as Parameters<
        typeof link.request<'pairPrompt'>
      >[1];
      await assert.rejects(link.request('pairPrompt', withId, 1000), /carry an id of their own/);
      assert.equal(fake.sent('pairPrompt').length, 1, 'nothing more was sent');
    } finally {
      fake.close();
      link.close();
      await new Promise((resolve) => server.close(resolve));
      rmSync(home, { recursive: true, force: true });
    }
  });
});

/** The status and the text of a connection the relay refuses. */
function refusedWith(url: string, headers: Record<string, string> = AUTH): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => {
      ws.close();
      reject(new Error('the relay accepted it'));
    });
    ws.once('unexpected-response', (_req, res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => {
        text += chunk.toString();
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, text: text.trim() });
        ws.terminate();
      });
    });
    ws.once('error', () => {});
  });
}

describe('a program on this computer with the relay token', () => {
  it('waits for one click under a new name, then connects with none, and asks again for every tab', async () => {
    extension.localAnswer = undefined; // the person has not clicked yet
    const waiting = await refusedWith(relay.url('/devtools/browser/claude-1'));
    assert.deepEqual(waiting, { status: 503, text: 'tabrika: allow claude-1 in the browser' });
    assert.deepEqual(
      extension.sent('localAsk').map(({ agent: name, all }) => ({ agent: name, all })),
      [{ agent: 'claude-1', all: false }],
    );
    assert.equal((await refusedWith(relay.url('/devtools/browser/claude-1'))).status, 503, 'still waiting');
    assert.equal(extension.personAsked.length, 1, 'the person is asked once');
    extension.answerLocal(true);
    await until(() => extension.localAllowed.has('claude-1'), 'the Allow');
    const first = await agent('claude-1');
    assert.ok(await first.run('Target.getTargets'));
    first.close();
    await agent('claude-1');
    assert.equal(extension.personAsked.length, 1, 'an allowed name asks nothing again');
    const all = await refusedWith(relay.url('/devtools/browser/claude-1?tabs=all'));
    assert.equal(all.status, 503);
    assert.deepEqual(extension.personAsked.at(-1), { agent: 'claude-1', all: true });
    extension.answerLocal(false);
    await until(
      async () => (await refusedWith(relay.url('/devtools/browser/claude-1?tabs=all'))).status === 403,
      'Refuse',
    );
    assert.match(
      (await refusedWith(relay.url('/devtools/browser/claude-1?tabs=all'))).text,
      /did not allow claude-1 in the browser with all tabs/,
    );
    assert.ok(await (await agent('claude-1')).run('Target.getTargets'), 'its own tabs stay allowed');
  });

  it("says in its status how the person's word on a name stands, and nothing when it is something else", async () => {
    const word = async (name: string, at = relay) =>
      (
        (await (
          await fetch(`http://127.0.0.1:${at.config.port}/status?agent=${name}`, { headers: AUTH })
        ).json()) as RelayStatus
      ).agent?.word;
    extension.localAnswer = undefined;
    assert.equal(await word('claude-1'), undefined, 'nobody was asked');
    await refusedWith(relay.url('/devtools/browser/claude-1'));
    assert.deepEqual(await word('claude-1'), { own: 'asked' });
    assert.equal(await word('claude-9'), undefined, 'of its own name alone');
    extension.answerLocal(true);
    await until(() => extension.localAllowed.has('claude-1'), 'the Allow');
    await until(async () => (await word('claude-1')) === undefined, 'the word gone');
    await refusedWith(relay.url('/devtools/browser/claude-1?tabs=all'));
    assert.deepEqual(await word('claude-1'), { all: 'asked' });
    extension.answerLocal(false);
    await until(async () => (await word('claude-1'))?.all === 'refused', 'the refusal');
    assert.deepEqual(await word('claude-1'), { all: 'refused' });
    extension.localAnswer = false;
    await refusedWith(relay.url('/devtools/browser/refused-2'));
    assert.deepEqual(await word('refused-2'), { own: 'refused', all: 'refused' });

    const alone = await startRelay();
    try {
      const { status, text } = await refusedWith(alone.url('/devtools/browser/claude-1'));
      assert.deepEqual([status, text], [503, 'tabrika: no browser is connected; is the extension on?']);
      assert.equal(await word('claude-1', alone), undefined, 'no browser: the next try may find one');
    } finally {
      await alone.stop();
    }
  });

  it('answers 403 on Refuse, and when nobody answers in time', async () => {
    extension.localAnswer = false;
    assert.equal((await refusedWith(relay.url('/devtools/browser/refused-1'))).status, 403);
    const timed = await startRelay({ localAskMs: 150, localHoldMs: 20 });
    const silent = await FakeExtension.connect(timed.config.socketPath);
    try {
      await until(() => timed.relay.browserNames().length > 0, 'the extension');
      silent.localAnswer = undefined; // nobody clicks
      assert.equal((await refusedWith(timed.url('/devtools/browser/claude-2'))).status, 503);
      await until(
        async () => (await refusedWith(timed.url('/devtools/browser/claude-2'))).status === 403,
        'no answer in time',
        2000,
      );
    } finally {
      silent.close();
      await timed.stop();
    }
  });

  it('asks nothing for the routes that do not drive the browser', async () => {
    extension.localAnswer = undefined;
    const base = `http://127.0.0.1:${relay.config.port}`;
    assert.equal((await fetch(`${base}/status`, { headers: AUTH })).status, 200);
    assert.equal((await fetch(`${base}/status?agent=claude-3`, { headers: AUTH })).status, 200);
    assert.equal((await fetch(`${base}/pairings`, { headers: AUTH })).status, 200);
    assert.equal((await fetch(`${base}/unpair/claude-3`, { method: 'POST', headers: AUTH })).status, 200);
    assert.deepEqual(extension.sent('localAsk'), []);
  });

  it('asks the person about one name at a time, the others waiting their turn, and lets an allowed name in meanwhile', async () => {
    extension.localAnswer = undefined;
    extension.localAllowed.set('known-1', { all: false }); // the person allowed it before
    assert.equal((await refusedWith(relay.url('/devtools/browser/first-1'))).status, 503);
    assert.equal((await refusedWith(relay.url('/devtools/browser/second-1'))).status, 503);
    assert.deepEqual(extension.personAsked, [{ agent: 'first-1', all: false }], 'one ask with the person');
    assert.ok(await (await agent('known-1')).run('Target.getTargets'), 'an allowed name waits for no turn');
    extension.answerLocal(true);
    await until(() => extension.personAsked.length === 2, 'the next ask, once the first is answered');
    assert.deepEqual(extension.personAsked[1], { agent: 'second-1', all: false });
    assert.ok(await (await agent('first-1')).run('Target.getTargets'));
    extension.answerLocal(false);
    await until(async () => (await refusedWith(relay.url('/devtools/browser/second-1'))).status === 403, 'Refuse');
  });

  it('refuses a name the person refused for 10 minutes without asking again, and with every tab too', async () => {
    let now = Date.parse('2026-12-19T09:00:00Z');
    const timed = await startRelay({ clock: () => now });
    const browser = await FakeExtension.connect(timed.config.socketPath);
    const clients: AgentClient[] = [];
    try {
      await until(() => timed.relay.browserNames().length > 0, 'the extension');
      browser.localAnswer = false;
      assert.equal((await refusedWith(timed.url('/devtools/browser/claude-4'))).status, 403);
      now += 10 * 60_000 - 1000;
      assert.equal((await refusedWith(timed.url('/devtools/browser/claude-4'))).status, 403, 'at 9 min 59 s');
      assert.equal((await refusedWith(timed.url('/devtools/browser/claude-4?tabs=all'))).status, 403, 'every tab');
      assert.equal(browser.personAsked.length, 1, 'asked once in 10 minutes');
      now += 2000;
      browser.localAnswer = true;
      clients.push(await AgentClient.connect(timed.url('/devtools/browser/claude-4')));
      assert.equal(browser.personAsked.length, 2, 'asked again after 10 minutes');
    } finally {
      for (const client of clients) client.close();
      browser.close();
      await timed.stop();
    }
  });

  it('serves done and downloads only for a name the person allowed, asking nobody, and says why otherwise', async () => {
    extension.localAnswer = undefined; // nobody would click
    extension.addTab('https://a.example', 'stranger');
    const base = `http://127.0.0.1:${relay.config.port}`;
    const done = await fetch(`${base}/done/stranger`, { method: 'POST', headers: AUTH });
    assert.equal(done.status, 403);
    assert.match(
      ((await done.json()) as { error: string }).error,
      /^tabrika: stranger is not a name the person allowed in a connected browser, nor a live pairing's/,
    );
    assert.equal((await fetch(`${base}/downloads/stranger`, { headers: AUTH })).status, 403);
    assert.deepEqual(extension.personAsked, [], 'nobody is asked');
    assert.deepEqual(extension.sent('closeTab'), [], 'no tab closed');
    extension.localAllowed.set('stranger', { all: false }); // the person allowed it
    const allowed = await fetch(`${base}/done/stranger`, { method: 'POST', headers: AUTH });
    assert.deepEqual(await allowed.json(), { closed: 1 });
    assert.equal((await fetch(`${base}/downloads/stranger`, { headers: AUTH })).status, 200);
  });

  it('ends the connections of a name the person forgot in that browser alone, and asks again when it next connects', async () => {
    const brave = await FakeExtension.connect(relay.config.socketPath, 'Brave');
    try {
      await until(() => relay.relay.browserNames().includes('Brave'), 'Brave');
      const forgotten = await agent('claude-5', '?browser=chrome');
      const elsewhere = await agent('claude-5', '?browser=brave');
      const closed = new Promise<string>((resolve) => forgotten.ws.once('close', (_code, why) => resolve(String(why))));
      const started = Date.now();
      extension.localAllowed.delete('claude-5'); // the person chose Forget claude-5 in the icon's menu
      extension.send({ event: 'forgetLocal', agent: 'claude-5' });
      assert.match(await closed, /the person forgot claude-5 in Google Chrome/);
      assert.ok(Date.now() - started < 1000, 'within 1 s');
      assert.ok(await elsewhere.run('Target.getTargets'), 'still allowed in Brave');
      extension.localAnswer = undefined;
      const asked = extension.personAsked.length;
      assert.equal((await refusedWith(relay.url('/devtools/browser/claude-5?browser=chrome'))).status, 503);
      assert.equal(extension.personAsked.length, asked + 1, 'asked again');
      assert.deepEqual(extension.personAsked.at(-1), { agent: 'claude-5', all: false });
    } finally {
      brave.close();
    }
  });
});

// The command itself, against a relay and an extension of the test's own: agent-browser and launchctl are stand-ins.
describe('the command of an agent allowed by its tool and folder (0.28.0)', () => {
  const skip = process.platform === 'win32' ? 'a stand-in on PATH is a shell script' : false;
  const CLI = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
  // not in a temporary folder, which has no asker
  const cache = join(import.meta.dirname, '..', 'node_modules', '.cache');
  let relay: TestRelay;
  let extension: FakeExtension;
  let folder: string;
  const clients: AgentClient[] = [];
  const at = (...path: string[]): string => join(folder, ...path);

  beforeEach(async () => {
    mkdirSync(cache, { recursive: true });
    folder = realpathSync.native(mkdtempSync(join(cache, 'tabrika-command-')));
    for (const each of ['app/.git', 'app/src', 'other/.git', 'bin']) mkdirSync(at(each), { recursive: true });
    // running from its first command to its `close`; it notes each command, and a click
    writeFileSync(
      at('bin', 'agent-browser'),
      `#!/bin/sh
cd '${folder}' || exit 9
echo "$*" >> commands
case "$*" in
  "session list") [ -f running ] && cat running; exit 0;;
  *" close") rm -f running; exit 0;;
  *" click "*) : > clicked;;
esac
echo "$2" > running
`,
      { mode: 0o755 },
    );
    writeFileSync(at('bin', 'launchctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    relay = await startRelay({ localHoldMs: 200 });
    writeFileSync(join(relay.config.home, 'token'), `${TOKEN}\n`, { mode: 0o600 });
    writeFileSync(join(relay.config.home, 'update-checked'), ''); // just now: no update starts in the background
    extension = await FakeExtension.connect(relay.config.socketPath, 'Google Chrome', '0.28.0');
    await until(() => relay.relay.browserNames().length > 0, 'the extension');
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    extension.close();
    await relay.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  /** Runs `tabrika` in a folder, in a shell of Claude Code's, or in one no tool set up (`shell` empty). */
  const tabrika = (
    cwd: string,
    args: string[],
    port = relay.config.port,
    shell: NodeJS.ProcessEnv = { CLAUDECODE: '1' },
  ) =>
    new Promise<{ code: unknown; stdout: string; stderr: string }>((resolve) => {
      const {
        CLAUDECODE: _claude,
        CODEX_THREAD_ID: _codex,
        TABRIKA_TABS: _tabs,
        TABRIKA_BROWSER: _browser,
        ...rest
      } = process.env;
      const env = {
        ...rest,
        ...shell,
        ...{ TABRIKA_AGENT: 'one', TABRIKA_DRIVER: 'agent-browser', TABRIKA_TOKEN_FILE: '' },
        ...{ TABRIKA_HOME: relay.config.home, TABRIKA_PORT: String(port), PATH: `${at('bin')}:${process.env.PATH}` },
      };
      // async: the relay answers from this process
      execFile(process.execPath, [CLI, ...args], { cwd: at(cwd), env, timeout: 60_000 }, (error, stdout, stderr) =>
        resolve({ code: error === null ? 0 : error.code, stdout, stderr }),
      );
    });
  const NAME = 'tabrika-one';
  const allowed = () => extension.askersAllowed.add(`Claude Code ${at('app')}`);

  /** The agent at work from its folder, with one tab. */
  async function works(): Promise<{ tabId: number }> {
    const tab = extension.addTab('https://bank.example', NAME);
    const opened = await tabrika('app', ['open', 'https://bank.example']);
    assert.equal(opened.code, 0, opened.stderr);
    const client = await AgentClient.connect(relay.url(`/devtools/browser/${NAME}`));
    clients.push(client);
    await client.run('Page.enable', {}, await client.attach(tab.targetId));
    return tab;
  }

  it('downloads a file and closes its tabs, with nobody asked', { skip }, async () => {
    allowed();
    const { tabId } = await works();
    const saved = at('report.csv');
    writeFileSync(saved, 'a,b\n1,2\n');
    const url = 'https://bank.example/report.csv';
    extension.saved.set(url, { path: saved, bytes: 8 });
    const downloading = tabrika('app/src', ['download', '@e1', at('taken', 'copy.csv')]);
    await until(() => existsSync(at('clicked')) || undefined, 'the click', 30_000);
    const params = { guid: 'g1', url, suggestedFilename: 'report.csv', frameId: 'F' };
    extension.event({ tabId, method: 'Page.downloadWillBegin', params });
    extension.event({ tabId, method: 'Page.downloadProgress', params: { guid: 'g1', state: 'completed' } });
    const downloaded = await downloading;
    assert.equal(downloaded.code, 0, downloaded.stderr);
    assert.equal(readFileSync(at('taken', 'copy.csv'), 'utf8'), 'a,b\n1,2\n');
    assert.equal(clients[0]?.ws.readyState, WebSocket.OPEN, 'the same folder: its connection stayed');
    const listed = await tabrika('other', ['downloads']);
    assert.match(listed.stdout, /^completed\t.*report\.csv\t/, 'from any folder');
    const done = await tabrika('app', ['done']);
    assert.match(done.stdout, /^tabrika: closed your 1 tab\(s\)/);
    assert.deepEqual(extension.personAsked, []);
    const addresses = readFileSync(at('commands'), 'utf8').match(/ws:\S+/g) ?? [];
    assert.deepEqual([...new Set(addresses)], [relay.url(`/devtools/browser/${NAME}`)], 'one address, asker or not');
  });

  it('closes its tabs from another folder, and after a Stop that left one open', { skip }, async () => {
    allowed();
    await works();
    assert.match((await tabrika('other', ['done'])).stdout, /^tabrika: closed your 1 tab\(s\)/);
    await works();
    extension.send({ event: 'forgetLocal', agent: NAME, stop: true });
    await until(() => clients.at(-1)?.ws.readyState === WebSocket.CLOSED || undefined, 'the Stop');
    assert.match((await tabrika('app', ['done'])).stdout, /^tabrika: closed your 1 tab\(s\)/);
    assert.deepEqual(extension.personAsked, []);
  });

  it('is asked again from another folder, on a new connection, and its tab stays', { skip }, async () => {
    allowed();
    extension.localAnswer = undefined;
    const { tabId } = await works();
    writeFileSync(at('commands'), '');
    const elsewhere = await tabrika('other', ['open', 'https://bank.example']);
    assert.equal(elsewhere.code, 0, elsewhere.stderr);
    const ran = readFileSync(at('commands'), 'utf8').split('\n');
    assert.match(ran[1] ?? '', / close$/, `the session kept its old connection: ${ran.join('; ')}`);
    await until(() => clients.at(-1)?.ws.readyState === WebSocket.CLOSED || undefined, 'its connection ended');
    assert.equal((await refusedWith(relay.url(`/devtools/browser/${NAME}`))).status, 503);
    const asker = { tool: 'Claude Code', folder: at('other') };
    assert.deepEqual(extension.personAsked, [{ agent: NAME, all: false, asker }]);
    assert.ok(extension.tabs.has(tabId));
  });

  it('a program that is no tool of the table is asked by name, in an allowed folder too', { skip }, async () => {
    allowed();
    extension.localAnswer = undefined;
    await works();
    assert.equal((await tabrika('app', ['open', 'https://bank.example'], undefined, {})).code, 0);
    assert.equal((await refusedWith(relay.url(`/devtools/browser/${NAME}`))).status, 503);
    assert.deepEqual(extension.personAsked, [{ agent: NAME, all: false }]);
  });

  it('a download from another folder clicks nothing, and done then says its tab stays open', { skip }, async () => {
    allowed();
    extension.localAnswer = undefined;
    const { tabId } = await works();
    assert.notEqual((await tabrika('other', ['download', '@e1', at('taken', 'copy.csv')])).code, 0);
    assert.ok(!existsSync(at('clicked')), 'no click under what another folder was allowed');
    const done = await tabrika('other', ['done']);
    assert.equal(done.code, 4);
    assert.match(done.stderr, /1 tab\(s\) of yours stay open/);
    assert.ok(extension.tabs.has(tabId));
    assert.equal((await tabrika('app', ['open', 'https://bank.example'])).code, 0);
    assert.match((await tabrika('other', ['done'])).stdout, /^tabrika: closed your 1 tab\(s\)/);
  });

  it('works with a relay older than 0.28.0, which takes no asker', { skip }, async () => {
    const asked: string[] = [];
    // an older relay: this one, but for the route it does not know
    const older = createHttpServer((req, res) => {
      const path = req.url ?? '';
      asked.push(path);
      if (path.startsWith('/asker/')) {
        res.writeHead(404).end('{"error":"not found"}');
        return;
      }
      const { host: _host, connection: _connection, ...headers } = req.headers;
      fetch(`http://127.0.0.1:${relay.config.port}${path}`, {
        ...(req.method === undefined ? {} : { method: req.method }),
        headers: headers as Record<string, string>,
      }).then(async (answer) => res.writeHead(answer.status).end(await answer.text()));
    });
    await new Promise<void>((resolve) => older.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = older.address() as AddressInfo;
      const opened = await tabrika('app', ['open', 'https://bank.example'], port);
      assert.equal(opened.code, 0, opened.stderr);
      assert.ok(asked.includes(`/asker/${NAME}`));
    } finally {
      older.closeAllConnections();
      await new Promise((resolve) => older.close(resolve));
    }
  });
});

describe("a remote link's card (0.12.0)", () => {
  const cards: { relay: TestRelay; extension: FakeExtension } = {} as never;
  let meetingPoint: MemoryMeetingPoint;
  let now = Date.now();

  beforeEach(async () => {
    now = Date.now();
    meetingPoint = new MemoryMeetingPoint();
    cards.relay = await startRelay({ meetingPoint, clock: () => now, keyAskMs: 200 });
    writeFileSync(meetingPointPath(cards.relay.config.home), `${meetingPoint.host}\n`);
    cards.extension = await FakeExtension.connect(
      cards.relay.config.socketPath,
      'Brave',
      '0.12.0',
      undefined,
      undefined,
      'K'.repeat(22),
    );
    await until(() => cards.extension.sent('pairings')[0], 'the relay taking the browser');
  });

  afterEach(async () => {
    cards.extension.close();
    await cards.relay.stop();
  });

  /** The pairings the relay lists as allowed. */
  const allowedIds = async (): Promise<string[]> => {
    const answer = await fetch(`http://127.0.0.1:${cards.relay.config.port}/pairings`, { headers: AUTH });
    const { pairings } = (await answer.json()) as { pairings: { id: string; state: string }[] };
    return pairings.filter(({ state }) => state === 'allowed').map(({ id }) => id);
  };

  /** A link whose agent proved `signer`'s key, trusting the browser (`knows`) or not: its card, and the code. */
  async function proved(
    options: { agent?: string; signer?: ReturnType<typeof testSigner>; knows?: boolean; tabId?: number } = {},
  ) {
    const link = await openLink(meetingPoint, cards.extension, { ...options });
    await link.page('waiting-agent');
    const socket = await link.connect(AGENT_ALPN);
    const proof = await agentProof(socket, options.signer ?? testSigner(), () => options.knows === true);
    socket.end();
    return { ...link, typed: spacedCode(proof.code) };
  }

  /** Sends an Allow (with `typed`, if given), and says whether it was recorded. */
  async function allows(
    link: { id: string; code: string; pages: () => { state: string }[] },
    typed?: string,
  ): Promise<boolean> {
    cards.extension.send({
      event: 'pairAnswer',
      id: link.id,
      code: link.code,
      allow: true,
      grant: GRANT_EXAMPLE,
      ...(typed === undefined ? {} : { typed }),
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    return link.pages().some(({ state }) => state === 'allowed') || (await allowedIds()).includes(link.id);
  }

  it('records an Allow only where the card offers it, and a Refuse ends the room', async () => {
    const extension = cards.extension;
    // waiting-agent: no agent yet
    const waiting = await openLink(meetingPoint, extension, { agent: 'waiting', tabId: 1 });
    await waiting.page('waiting-agent');
    assert.equal(await allows(waiting), false, 'waiting-agent');
    // new, known-code and older before the code matched
    const fresh = await proved({ agent: 'fresh', tabId: 2 });
    await fresh.page('new');
    assert.equal(await allows(fresh), false, 'new, no code');
    const savedSigner = testSigner();
    extension.savedAgents.set(savedSigner.fingerprint, { name: 'Printer', since: '2026-12-01T09:00:00.000Z' });
    const knownCode = await proved({ agent: 'printer', signer: savedSigner, tabId: 3 });
    await knownCode.page('known-code');
    assert.equal(await allows(knownCode), false, 'known-code, no code');
    const older = await openLink(meetingPoint, extension, { agent: 'scanner-bot', tabId: 4 });
    const oldSocket = await older.connect();
    await older.page('older');
    assert.equal(await allows(older), false, 'older, no code');
    oldSocket.destroy();
    // name-clash, even with its code
    const clash = await proved({ agent: 'printer-x', tabId: 5 });
    await clash.page('name-clash');
    assert.equal(await allows(clash, clash.typed), false, 'name-clash');
    // signature-bad
    const bad = await openLink(meetingPoint, extension, { agent: 'bad', tabId: 6 });
    const badSocket = await bad.connect(AGENT_ALPN);
    writeFrame(badSocket, {
      frame: 'keyProof1',
      ...(await testSigner().sign(Buffer.alloc(32))),
      commit: 'A'.repeat(43),
    });
    await bad.page('signature-bad');
    assert.equal(await allows(bad), false, 'signature-bad');
    badSocket.destroy();
    // code-locked: the relay refuses a code it did not derive, three times
    const locked = await proved({ agent: 'locked', tabId: 7 });
    await locked.page('new');
    const wrong = locked.typed === '123 456' ? '123 457' : '123 456';
    extension.send({ event: 'pairCode', id: locked.id, code: locked.code, typed: wrong });
    assert.equal((await locked.page('code-wrong')).card?.triesLeft, 2);
    assert.equal(await allows(locked, wrong), false, 'a wrong code carried by the Allow counts as a try');
    assert.equal(locked.pages().at(-1)?.card?.triesLeft, 1);
    extension.send({ event: 'pairCode', id: locked.id, code: locked.code, typed: wrong });
    await locked.page('code-locked');
    assert.equal(await allows(locked, locked.typed), false, 'code-locked');
    assert.equal(await locked.roomGone(), true, 'its room ended');
    // stopped: 60 s with no agent
    now += 60_000;
    await waiting.page('stopped', 3000);
    assert.equal(await allows(waiting), false, 'stopped');
    assert.deepEqual(await allowedIds(), [], 'nothing was recorded');
    // new, after the code matched: recorded, bound to the key
    extension.send({ event: 'pairCode', id: fresh.id, code: fresh.code, typed: fresh.typed });
    await until(
      () => fresh.pages().find((page) => page.state === 'new' && page.card?.matched),
      'the code matched',
      3000,
    );
    assert.equal(await allows(fresh), true, 'new, the code matched');
    assert.deepEqual(await allowedIds(), [fresh.id]);
    // known-code, with the code the Allow carries
    assert.equal(await allows(knownCode, knownCode.typed), true, 'known-code, the code carried');
    // Refuse ends the relay's end of the room and the room
    const refused = await proved({ agent: 'refused', tabId: 8 });
    await refused.page('new');
    extension.send({ event: 'pairAnswer', id: refused.id, code: refused.code, allow: false });
    await refused.page('refused');
    await until(refused.roomGone, 'the room ending', 3000);
  });

  it('refuses an Allow whose key the browser no longer holds, forgot, or does not confirm in time', async () => {
    const extension = cards.extension;
    const signer = testSigner();
    const saved = { name: 'Printer', since: '2026-12-01T09:00:00.000Z' };
    // the browser forgot the key while its known card was open: the record-time lookup says so
    extension.savedAgents.set(signer.fingerprint, saved);
    const forgotten = await proved({ signer, knows: true, tabId: 1 });
    await forgotten.page('known');
    extension.savedAgents.delete(signer.fingerprint);
    assert.equal(await allows(forgotten), false, 'the lookup no longer finds the key');
    assert.deepEqual(
      extension.sent('lookupAgain').map(({ fingerprint }) => fingerprint),
      [signer.fingerprint],
    );
    // Forget sent while the card was open: an Allow pairs nothing, even with the key saved again
    extension.savedAgents.set(signer.fingerprint, saved);
    extension.send({ event: 'forgetAgent', fingerprint: signer.fingerprint });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await allows(forgotten), false, 'forgotten while the card was open');
    // the browser does not answer the lookup within its time (keyAskMs here, 5 s by default)
    const late = await proved({ agent: 'late-agent', signer: testSigner(), knows: true, tabId: 2 });
    await late.page('new');
    extension.send({ event: 'pairCode', id: late.id, code: late.code, typed: late.typed });
    await until(
      () => late.pages().find((page) => page.state === 'new' && page.card?.matched),
      'the code matched',
      3000,
    );
    const release = extension.hold('lookupAgain');
    extension.send({ event: 'pairAnswer', id: late.id, code: late.code, allow: true, grant: GRANT_EXAMPLE });
    await new Promise((resolve) => setTimeout(resolve, 400)); // past keyAskMs
    release(); // the answer comes late
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(!late.pages().some(({ state }) => state === 'allowed'), 'no answer in time: nothing recorded');
    assert.deepEqual(await allowedIds(), []);
  });

  it('ends a link that waited when the relay restarted: its name, slot and room go, and its page never offers Allow', async () => {
    const link = await proved({ agent: 'printer', tabId: 1 });
    await link.page('new'); // its agent connected: the link holds its name and a waiting slot
    cards.extension.close();
    await cards.relay.relay.close();
    const again = new Relay(cards.relay.config, {
      quietMs: 0,
      meetingPoint,
      clock: () => now,
      keyAskMs: 200,
      osCheck: NO_OS_CHECK,
    });
    await again.listen();
    const browser = await FakeExtension.connect(
      cards.relay.config.socketPath,
      'Brave',
      '0.12.0',
      undefined,
      undefined,
      'K'.repeat(22),
    );
    try {
      const kept = JSON.parse(readFileSync(join(cards.relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; state: string; why?: string; remote?: { key?: string; seat: string } }[];
      };
      const record = kept.pairings.find(({ id }) => id === link.id);
      assert.equal(record?.state, 'ended');
      assert.match(record?.why ?? '', /the relay restarted/);
      assert.ok(record?.remote !== undefined && record.remote.key === undefined && record.remote.seat === '', 'no key');
      await until(link.roomGone, 'its room ending', 3000);
      const store = (again as unknown as { pairings: Pairings }).pairings;
      assert.equal(store.holding('printer'), undefined, 'its name is free');
      assert.deepEqual(store.waiting(), [], 'and its waiting slot');
      // opened again, its page says Tabrika restarted; an Allow sent anyway records nothing
      await until(() => browser.sent('pairings')[0], 'the relay taking the browser');
      const remote = { agent: 'printer', forMs: 8 * 3_600_000, host: meetingPoint.host, sites: 'r:example.com' };
      browser.send({ event: 'pairOpened', tabId: 2, id: link.id, code: link.code, remote });
      const pages = () => browser.sent('pairPrompt').filter((request) => request.link === link.id);
      await until(() => pages().find(({ state }) => state === 'restarted'), 'the restarted page');
      const allow = { event: 'pairAnswer', id: link.id, code: link.code, allow: true, grant: GRANT_EXAMPLE } as const;
      browser.send({ ...allow, typed: link.typed });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.ok(!pages().some(({ state }) => state === 'ask' || state === 'allowed'), 'never a live Allow');
      assert.deepEqual(store.allowed(), [], 'nothing recorded');
      // a new link under the same name waits for its agent
      const next = await openLink(meetingPoint, browser, { agent: 'printer', tabId: 3 });
      await next.page('waiting-agent');
    } finally {
      browser.close();
      await again.close();
    }
  });

  it('ends the live pairings of a key the person forgot, and that key pairs again only as a new agent', async () => {
    const extension = cards.extension;
    const signer = testSigner();
    extension.savedAgents.set(signer.fingerprint, { name: 'Printer', since: '2026-12-01T09:00:00.000Z' });
    const known = await proved({ signer, knows: true });
    await known.page('known');
    assert.equal(await allows(known), true, 'known: the Allow alone');
    const listed = await until(
      () =>
        extension
          .sent('pairings')
          .at(-1)
          ?.list.find(({ id }) => id === known.id),
      'its End item',
      3000,
    );
    assert.equal(listed.fingerprint, signer.fingerprint);
    // the person picks Forget: the extension removes the key, then tells the relay
    extension.savedAgents.delete(signer.fingerprint);
    extension.send({ event: 'forgetAgent', fingerprint: signer.fingerprint });
    await until(async () => (await allowedIds()).length === 0, 'the pairing ended', 3000);
    const again = await proved({ signer, knows: true, tabId: 9 });
    assert.deepEqual((await again.page('new')).card, { calls: 'my-agent' }, 'a new agent');
  });
});
