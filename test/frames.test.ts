// A pairing's frames and workers (0.17.0): the relay attaches them itself, each held at its start, lets each run, and
// shows the pairing's agent those of its sites alone.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Request } from '../extension/src/protocol.ts';
import { AgentClient, type Ctx, connected, scoped, tabOf, until, withRelay } from './helpers.ts';

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const NO_AUTO_ATTACH = { autoAttach: false, waitForDebuggerOnStart: false };

type Command = Extract<Request, { op: 'command' }>;

/** The commands the relay sent the browser in a frame's or a worker's session, or in the tab's own (undefined). */
const sentIn = (ctx: Ctx, sessionId: string | undefined, method?: string): Command[] =>
  ctx.brave
    .sent('command')
    .filter((request) => request.sessionId === sessionId && (method === undefined || request.method === method));

/** The relay's ask to the browser to detach a frame or a worker, in the session it was attached through. */
const detachOf = (ctx: Ctx, id: string, parent?: string): Command | undefined =>
  sentIn(ctx, parent, 'Target.detachFromTarget').find(({ params }) => params?.sessionId === id);

/** The browser attached a frame or a worker of the tab (in a frame's or a worker's session: `parent`), held at its
 * start. */
function attached(ctx: Ctx, tabId: number, id: string, type: string, url: string, parent?: string): void {
  ctx.brave.event({
    tabId,
    ...(parent === undefined ? {} : { sessionId: parent }),
    method: 'Target.attachedToTarget',
    params: { sessionId: id, targetInfo: { targetId: `T-${id}`, type, url, attached: true }, waitingForDebugger: true },
  });
}

/** The attach an agent heard of a frame or a worker. */
const heard = (agent: AgentClient, id: string) =>
  agent.events.find(({ method, params }) => method === 'Target.attachedToTarget' && params.sessionId === id);

/** Every event an agent heard of a frame or a worker, in its session or naming it. */
const mentions = (agent: AgentClient, id: string) =>
  agent.events.filter((event) => event.sessionId === id || JSON.stringify(event.params).includes(`"${id}"`));

/** A local agent with the relay token that sees every tab, attached to the tab. */
async function localOn(ctx: Ctx, targetId: string) {
  const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
  return { local, localSession: await local.attach(targetId) };
}

/** The auto-attach the relay asked in the tab, from the `from`th on. */
const tabAutoAttach = (ctx: Ctx, from = 0) =>
  sentIn(ctx, undefined, 'Target.setAutoAttach')
    .slice(from)
    .map(({ params }) => params);

/** A frame or a worker the relay let run, then detached, and the pairing's agent never heard of. */
async function unseen(ctx: Ctx, mine: AgentClient, id: string, what: string): Promise<void> {
  const detach = await until(() => detachOf(ctx, id), `${what}: detached`);
  const ran = sentIn(ctx, id, 'Runtime.runIfWaitingForDebugger');
  assert.equal(ran.length, 1, `${what}: let run`);
  assert.ok((ran[0]?.id ?? Infinity) < detach.id, `${what}: let run before it is detached`);
  assert.deepEqual(mentions(mine, id), [], `${what}: never heard`);
}

describe("a pairing's frames and workers", () => {
  it('attaches them itself, lets each run, and shows its agent those of its sites alone (AT19)', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const { tabId } = tab;
      // The relay's own auto-attach, in the tab once its attachment is kept; the agent's own is answered as done.
      assert.deepEqual(
        sentIn(ctx, undefined, 'Target.setAutoAttach').map((request) => ({ tabId: request.tabId, ...request.params })),
        [{ tabId, ...AUTO_ATTACH }],
      );
      const own = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      assert.deepEqual(await mine.run('Target.setAutoAttach', own, sessionId), {});
      assert.deepEqual(await mine.run('Target.setAutoAttach', own), {});
      assert.equal(sentIn(ctx, undefined, 'Target.setAutoAttach').length, 1, 'never asked of the browser');

      // A frame of a kept site: its service worker bypassed and its own frames and workers attached, both at once, then
      // let run; only then does the agent hear of it, running.
      const release = ctx.brave.hold('command');
      attached(ctx, tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      await until(() => sentIn(ctx, 'frame-crm').length > 1 || undefined, 'the bypass and the auto-attach');
      assert.deepEqual(
        sentIn(ctx, 'frame-crm').map(({ method }) => method),
        ['Network.setBypassServiceWorker', 'Target.setAutoAttach'],
        'not let run before both answer',
      );
      assert.equal(heard(mine, 'frame-crm'), undefined, 'not heard before it runs');
      release();
      const frame = await until(() => heard(mine, 'frame-crm'), 'the kept frame');
      assert.deepEqual(
        sentIn(ctx, 'frame-crm').map(({ method, params }) => ({ method, params })),
        [
          { method: 'Network.setBypassServiceWorker', params: { bypass: true } },
          { method: 'Target.setAutoAttach', params: AUTO_ATTACH },
          { method: 'Runtime.runIfWaitingForDebugger', params: {} },
        ],
      );
      assert.equal(frame.sessionId, sessionId, 'heard in its session on the tab');
      assert.equal(frame.params.waitingForDebugger, false);
      assert.equal((frame.params.targetInfo as { url?: unknown }).url, 'https://crm.example.com/frame');

      // A dedicated worker of the tab, and a blob: one the tab's own site made: let run, then heard.
      attached(ctx, tabId, 'worker', 'worker', 'https://crm.example.com/worker.js');
      attached(ctx, tabId, 'blob-worker', 'worker', 'blob:https://crm.example.com/5b0c1f');
      for (const id of ['worker', 'blob-worker']) {
        const event = await until(() => heard(mine, id), id);
        assert.equal(event.params.waitingForDebugger, false, id);
        assert.deepEqual(
          sentIn(ctx, id).map(({ method }) => method),
          ['Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'],
          id,
        );
      }

      // Another site's frame, a frame on about:blank or with no address yet, a blob: worker another site made in the
      // tab (a frame of the same browser process, with no target of its own), a service worker and a shared worker: let
      // run, then detached, and never heard.
      const left = ['frame-ads', 'frame-blank', 'frame-empty', 'blob-docs', 'service-worker', 'shared-worker'];
      attached(ctx, tabId, 'frame-ads', 'iframe', 'https://ads.other.example/frame');
      attached(ctx, tabId, 'frame-blank', 'iframe', 'about:blank');
      attached(ctx, tabId, 'frame-empty', 'iframe', '');
      attached(ctx, tabId, 'blob-docs', 'worker', 'blob:https://docs.example.com/x');
      attached(ctx, tabId, 'service-worker', 'service_worker', 'https://crm.example.com/sw.js');
      attached(ctx, tabId, 'shared-worker', 'shared_worker', 'https://crm.example.com/shared.js');
      await until(() => left.every((id) => detachOf(ctx, id) !== undefined) || undefined, 'the others detached');
      for (const id of left) {
        const ran = sentIn(ctx, id);
        assert.deepEqual(
          ran.map(({ method }) => method),
          ['Runtime.runIfWaitingForDebugger'],
          `${id}: let run, nothing else`,
        );
        assert.ok((ran[0]?.id ?? Infinity) < (detachOf(ctx, id)?.id ?? 0), `${id}: let run before it is detached`);
      }
      // A left one's events and its detach never reach the agent.
      ctx.brave.event({ tabId, sessionId: 'frame-ads', method: 'Page.frameNavigated', params: {} });
      ctx.brave.event({ tabId, method: 'Target.detachedFromTarget', params: { sessionId: 'frame-ads' } });

      // A kept frame's events reach the agent, without their sign-in headers.
      ctx.brave.event({
        tabId,
        sessionId: 'frame-crm',
        method: 'Network.requestWillBeSent',
        params: { requestId: 'R1', request: { url: 'https://crm.example.com/api', headers: { Cookie: 'sid=1' } } },
      });
      const request = await until(
        () =>
          mine.events.find(({ method, sessionId: at }) => method === 'Network.requestWillBeSent' && at === 'frame-crm'),
        "the frame's request",
      );
      assert.doesNotMatch(JSON.stringify(request), /sid=/);
      for (const id of left) assert.deepEqual(mentions(mine, id), [], `nothing of ${id} reaches the agent`);

      // Its commands are checked against its own address, not the tab's.
      await mine.run('Runtime.evaluate', { expression: '1' }, 'frame-crm');
      assert.equal(sentIn(ctx, 'frame-crm', 'Runtime.evaluate').length, 1, 'run in the frame');
      const away = await mine.call('Page.navigate', { url: 'https://ads.other.example/' }, 'frame-crm');
      assert.match(away.error?.message ?? '', /^tabrika: my-agent may not open ads\.other\.example: /);
      ctx.brave.send({ event: 'tabUpdated', target: { ...tab, url: 'https://news.example.org/landing' } });
      await until(
        async () =>
          (await mine.call('Runtime.evaluate', { expression: '2' }, sessionId)).error?.message.includes(
            'in a tab outside its sites (news.example.org)',
          ) || undefined,
        'the tab outside its sites',
      );
      await mine.run('Runtime.evaluate', { expression: '3' }, 'frame-crm');
      ctx.brave.send({ event: 'tabUpdated', target: tab });
      const commands = ctx.brave.sent('command').length;
      const unseen = await mine.call('Runtime.evaluate', { expression: '1' }, 'frame-ads');
      assert.equal(unseen.error?.message, 'Session with given id not found.');
      assert.equal(ctx.brave.sent('command').length, commands, 'a left one takes no command');

      // Its paused requests follow the Fetch rules in its own session: another site's is answered by the relay, unseen.
      await mine.run('Fetch.enable', {}, 'frame-crm');
      const paused = (requestId: string, url: string) =>
        ctx.brave.event({
          tabId,
          sessionId: 'frame-crm',
          method: 'Fetch.requestPaused',
          params: { requestId, request: { url, method: 'GET' } },
        });
      paused('P1', 'https://cdn.other.example/x.js');
      paused('P2', 'https://crm.example.com/api');
      await until(() => mine.events.find(({ method }) => method === 'Fetch.requestPaused'), 'the kept pause');
      assert.deepEqual(
        sentIn(ctx, 'frame-crm', 'Fetch.continueRequest').map(({ params }) => params),
        [{ requestId: 'P1' }],
        "the relay answers the other site's pause in the frame",
      );
      assert.deepEqual(
        mine.events
          .filter(({ method }) => method === 'Fetch.requestPaused')
          .map((event) => [event.sessionId, event.params.requestId]),
        [['frame-crm', 'P2']],
      );
      await mine.run('Fetch.fulfillRequest', { requestId: 'P2', responseCode: 200 }, 'frame-crm');
      const notShown = await mine.call('Fetch.fulfillRequest', { requestId: 'P1', responseCode: 200 }, 'frame-crm');
      assert.match(notShown.error?.message ?? '', /only on a request Tabrika showed it/);

      // A worker of the kept frame is heard in the frame's session.
      attached(ctx, tabId, 'nested-worker', 'worker', 'https://crm.example.com/nested.js', 'frame-crm');
      const nested = await until(() => heard(mine, 'nested-worker'), "the frame's worker");
      assert.equal(nested.sessionId, 'frame-crm');

      // A change of address on its sites is heard; one off them detaches the frame, and its worker, from the agent.
      const changed = (url: string) =>
        ctx.brave.event({
          tabId,
          method: 'Target.targetInfoChanged',
          params: { targetInfo: { targetId: 'T-frame-crm', type: 'iframe', url, attached: true } },
        });
      changed('https://crm.example.com/next');
      await until(
        () =>
          mine.events.find(
            ({ method, params }) =>
              method === 'Target.targetInfoChanged' && JSON.stringify(params).includes('crm.example.com/next'),
          ),
        'the change on its sites',
      );
      changed('https://ads.other.example/');
      const gone = await until(
        () =>
          mine.events.find(
            ({ method, params }) => method === 'Target.detachedFromTarget' && params.sessionId === 'frame-crm',
          ),
        'the frame detached from the agent',
      );
      assert.deepEqual(gone, {
        sessionId,
        method: 'Target.detachedFromTarget',
        params: { sessionId: 'frame-crm', targetId: 'T-frame-crm' },
      });
      const workerGone = mine.events.find(
        ({ method, params }) => method === 'Target.detachedFromTarget' && params.sessionId === 'nested-worker',
      );
      assert.equal(workerGone?.sessionId, 'frame-crm', 'its worker first, in its session');
      assert.ok(
        !mine.events.some(({ params }) => JSON.stringify(params).includes('ads.other.example')),
        'the agent never hears the address it went to',
      );
      await until(() => detachOf(ctx, 'frame-crm'), 'the browser detaches it');
      assert.equal(sentIn(ctx, 'frame-crm', 'Fetch.disable').length, 1, 'its Fetch goes off with it');
      const after = await mine.call('Runtime.evaluate', { expression: '1' }, 'frame-crm');
      assert.equal(after.error?.message, 'Session with given id not found.');
      mine.close();
    }));

  it('keeps the own auto-attach of an agent with the relay token on the same tab', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const { tabId } = tab;
      const local = await AgentClient.connect(ctx.relay.url('/devtools/browser/local-agent?tabs=all'));
      const localSession = await local.attach(tab.targetId);
      // Its own runs, as the relay's: the browser keeps holding each new frame and worker until the relay lets it run.
      const own = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      assert.deepEqual(await local.run('Target.setAutoAttach', own, localSession), {});
      assert.deepEqual(
        sentIn(ctx, undefined, 'Target.setAutoAttach').map(({ params }) => params),
        [AUTO_ATTACH, AUTO_ATTACH],
      );
      attached(ctx, tabId, 'frame-ads', 'iframe', 'https://ads.other.example/frame');
      attached(ctx, tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      // The local agent hears both as the browser tells them; the pairing's agent, its own site's alone.
      const crm = await until(() => heard(mine, 'frame-crm'), 'the kept frame');
      assert.equal(crm.sessionId, sessionId);
      const ads = await until(() => heard(local, 'frame-ads'), "the other site's frame");
      assert.equal(ads.sessionId, localSession);
      assert.equal(ads.params.waitingForDebugger, true, 'as the browser told it');
      assert.ok(heard(local, 'frame-crm'));
      // The relay lets the other site's frame run, and leaves it attached for the local agent, whose commands and
      // events it keeps.
      await until(() => sentIn(ctx, 'frame-ads', 'Runtime.runIfWaitingForDebugger').length === 1 || undefined, 'run');
      await local.run('Runtime.enable', {}, 'frame-ads');
      assert.equal(sentIn(ctx, 'frame-ads', 'Runtime.enable').length, 1);
      ctx.brave.event({ tabId, sessionId: 'frame-ads', method: 'Page.frameNavigated', params: { frame: { id: 'A' } } });
      ctx.brave.event({ tabId, method: 'Page.loadEventFired', params: {} });
      await until(() => local.events.find(({ sessionId: at }) => at === 'frame-ads'), "the frame's event");
      await until(() => mine.events.find(({ method }) => method === 'Page.loadEventFired'), 'the last event');
      assert.equal(detachOf(ctx, 'frame-ads'), undefined, 'never detached');
      assert.deepEqual(mentions(mine, 'frame-ads'), [], "nothing of the other site's frame reaches the pairing");
      assert.equal((await mine.call('Runtime.evaluate', { expression: '1' }, 'frame-ads')).error?.code, -32001);

      // After a reattach the relay asks its own again, and the local agent's is set again as the relay's; each agent
      // hears of the frames it heard of as detached.
      const asked = sentIn(ctx, undefined, 'Target.setAutoAttach').length;
      ctx.brave.send({ event: 'reattached', tabId });
      await local.run('Runtime.evaluate', { expression: '1' }, localSession);
      assert.deepEqual(
        sentIn(ctx, undefined, 'Target.setAutoAttach')
          .slice(asked)
          .map(({ params }) => params),
        [AUTO_ATTACH, AUTO_ATTACH],
      );
      const detached = (agent: AgentClient) =>
        agent.events
          .filter(({ method }) => method === 'Target.detachedFromTarget')
          .map(({ params }) => params.sessionId)
          .sort();
      assert.deepEqual(detached(local), ['frame-ads', 'frame-crm']);
      assert.deepEqual(detached(mine), ['frame-crm']);
      local.close();
      mine.close();
    }));

  it('lets a frame run unseen when it is not readied in time, or leaves its sites while held', () =>
    withRelay({ ownCommandMs: 1000 }, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { tab } = await tabOf(ctx, mine);
      const { tabId } = tab;
      const { local } = await localOn(ctx, tab.targetId);
      // The browser refuses to bypass its service worker.
      ctx.brave.answers.set('Network.setBypassServiceWorker', 'Not allowed');
      attached(ctx, tabId, 'frame-refused', 'iframe', 'https://crm.example.com/a');
      await unseen(ctx, mine, 'frame-refused', 'a frame whose service worker stays on');
      ctx.brave.answers.delete('Network.setBypassServiceWorker');
      // The browser does not let it run: detached, which lets it run, and never shown.
      ctx.brave.answers.set('Runtime.runIfWaitingForDebugger', 'Target closed');
      attached(ctx, tabId, 'frame-stuck', 'iframe', 'https://crm.example.com/d');
      await unseen(ctx, mine, 'frame-stuck', 'a frame the browser did not let run');
      ctx.brave.answers.delete('Runtime.runIfWaitingForDebugger');
      // Its own auto-attach never answers: let run once the hold's time is up, before the command itself is cut.
      ctx.brave.unanswered.add('Target.setAutoAttach');
      attached(ctx, tabId, 'frame-slow', 'iframe', 'https://crm.example.com/b');
      await unseen(ctx, mine, 'frame-slow', 'a frame not readied in time');
      ctx.brave.unanswered.delete('Target.setAutoAttach');
      // It goes to another site while held: what the relay shows is read again just before, so it is never shown.
      const release = ctx.brave.hold('command');
      attached(ctx, tabId, 'frame-moving', 'iframe', 'https://crm.example.com/c');
      await until(() => sentIn(ctx, 'frame-moving').length > 1 || undefined, 'its readying');
      ctx.brave.event({
        tabId,
        method: 'Target.targetInfoChanged',
        params: {
          targetInfo: { targetId: 'T-frame-moving', type: 'iframe', url: 'https://ads.other.example/', attached: true },
        },
      });
      release();
      await unseen(ctx, mine, 'frame-moving', 'a frame that left its sites while held');
      assert.ok(!mine.events.some(({ params }) => JSON.stringify(params).includes('ads.other.example')));
      // The pairing's agent leaves the tab: the local agent, which asked for no frame there, gets it back without the
      // relay's auto-attach.
      const asked = tabAutoAttach(ctx).length;
      mine.close();
      await until(() => tabAutoAttach(ctx).length > asked || undefined, 'the tab given back');
      assert.deepEqual(tabAutoAttach(ctx, asked), [NO_AUTO_ATTACH]);
      local.close();
    }));

  it("shows a frame's worker once the frame is shown, whichever is readied first", () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { sessionId, tab } = await tabOf(ctx, mine);
      const release = ctx.brave.hold('command');
      attached(ctx, tab.tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      attached(ctx, tab.tabId, 'nested-worker', 'worker', 'https://crm.example.com/nested.js', 'frame-crm');
      await until(() => sentIn(ctx, 'nested-worker').length > 0 || undefined, "the worker's readying");
      // Its readying answers while the frame still waits to be let run.
      release();
      const worker = await until(() => heard(mine, 'nested-worker'), "the frame's worker");
      const frame = heard(mine, 'frame-crm');
      assert.ok(frame !== undefined);
      assert.equal(frame.sessionId, sessionId);
      assert.equal(worker.sessionId, 'frame-crm');
      assert.ok(mine.events.indexOf(frame) < mine.events.indexOf(worker), 'the frame first');
      assert.deepEqual(
        sentIn(ctx, 'nested-worker').map(({ method }) => method),
        ['Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger'],
      );
      assert.equal(detachOf(ctx, 'nested-worker', 'frame-crm'), undefined, 'never detached');

      // A worker still held when the frame it attached through leaves the sites, even while it is let run, is never
      // shown: it runs and is detached.
      const first = ctx.brave.hold('command');
      attached(ctx, tab.tabId, 'late-worker', 'worker', 'https://crm.example.com/late.js', 'frame-crm');
      await until(() => sentIn(ctx, 'late-worker').length > 0 || undefined, "the late worker's readying");
      first();
      const second = ctx.brave.hold('command');
      await until(
        () => sentIn(ctx, 'late-worker', 'Runtime.runIfWaitingForDebugger').length > 0 || undefined,
        'the late worker let run',
      );
      ctx.brave.event({
        tabId: tab.tabId,
        method: 'Target.targetInfoChanged',
        params: { targetInfo: { targetId: 'T-frame-crm', type: 'iframe', url: 'https://ads.other.example/' } },
      });
      second();
      await until(() => detachOf(ctx, 'late-worker', 'frame-crm'), 'the late worker detached');
      await until(() => detachOf(ctx, 'frame-crm'), 'the frame detached');
      assert.deepEqual(mentions(mine, 'late-worker'), [], 'never heard');
      mine.close();
    }));

  it('gives the tab back to an agent with the relay token as its pairing ends, a frame still held too', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { tab } = await tabOf(ctx, mine);
      const { tabId } = tab;
      const { local, localSession } = await localOn(ctx, tab.targetId);
      const own = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      await local.run('Target.setAutoAttach', own, localSession);
      ctx.brave.hold('closeTabs'); // the tab stays open while the relay waits for it to close
      const release = ctx.brave.hold('command');
      attached(ctx, tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      await until(() => sentIn(ctx, 'frame-crm').length > 1 || undefined, 'its readying');
      const asked = tabAutoAttach(ctx).length;
      ctx.brave.send({ event: 'pairEnd', id: link.id });
      await until(() => tabAutoAttach(ctx).length > asked || undefined, 'the tab given back');
      release();
      // The tab gets the local agent's own auto-attach back, and the frame the relay was readying none, as the local
      // agent asked for none there; the frame is let run and left attached for the local agent, which heard of it.
      assert.deepEqual(tabAutoAttach(ctx, asked), [own]);
      await until(
        () => sentIn(ctx, 'frame-crm', 'Runtime.runIfWaitingForDebugger').length === 1 || undefined,
        'the held frame let run',
      );
      assert.deepEqual(
        sentIn(ctx, 'frame-crm', 'Target.setAutoAttach').map(({ params }) => params),
        [AUTO_ATTACH, NO_AUTO_ATTACH],
      );
      assert.equal(detachOf(ctx, 'frame-crm'), undefined);
      assert.equal(heard(local, 'frame-crm')?.sessionId, localSession);
      assert.deepEqual(mentions(mine, 'frame-crm'), []);
      // A frame that still arrives held, with nobody asking to hold it, is let run.
      attached(ctx, tabId, 'frame-later', 'iframe', 'https://crm.example.com/later');
      await until(() => heard(local, 'frame-later'), 'the later frame');
      await until(
        () => sentIn(ctx, 'frame-later', 'Runtime.runIfWaitingForDebugger').length === 1 || undefined,
        'the later frame let run',
      );
      assert.deepEqual(
        sentIn(ctx, 'frame-later').map(({ method }) => method),
        ['Runtime.runIfWaitingForDebugger'],
      );
      local.close();
    }));

  it('tells an agent with the relay token of the frames attached before it asked, and leaves it those it holds', () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { tab } = await tabOf(ctx, mine);
      const { tabId } = tab;
      const { local, localSession } = await localOn(ctx, tab.targetId);
      attached(ctx, tabId, 'frame-ads', 'iframe', 'https://ads.other.example/frame');
      attached(ctx, tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      await until(() => heard(mine, 'frame-crm'), 'the kept frame');
      await until(() => detachOf(ctx, 'frame-ads'), 'the other one detached: nobody asked for it');
      assert.deepEqual(mentions(local, 'frame-crm'), [], 'not asked for yet');
      // It asks, holding each new one at its start: the browser keeps the relay's, and it hears of the kept frame,
      // running, as Chrome tells a new ask of each one attached already.
      const holds = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
      assert.deepEqual(await local.run('Target.setAutoAttach', holds, localSession), {});
      assert.deepEqual(tabAutoAttach(ctx).at(-1), AUTO_ATTACH);
      const crm = await until(() => heard(local, 'frame-crm'), 'the frame attached before it asked');
      assert.deepEqual(crm, {
        sessionId: localSession,
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'frame-crm',
          targetInfo: { targetId: 'T-frame-crm', type: 'iframe', url: 'https://crm.example.com/frame', attached: true },
          waitingForDebugger: false,
        },
      });
      assert.equal(heard(local, 'frame-ads'), undefined, 'one detached is gone');
      // Another site's frame arriving now waits for it, neither let run nor detached by the relay; a kept one the relay
      // lets run for the pairing.
      attached(ctx, tabId, 'frame-other', 'iframe', 'https://other.example/frame');
      attached(ctx, tabId, 'frame-mail', 'iframe', 'https://mail.example.com/frame');
      await until(() => heard(mine, 'frame-mail'), 'the kept frame');
      assert.equal(heard(local, 'frame-other')?.params.waitingForDebugger, true);
      assert.deepEqual(sentIn(ctx, 'frame-other'), [], 'the relay leaves it to the local agent');
      await local.run('Runtime.runIfWaitingForDebugger', {}, 'frame-other');
      assert.equal(sentIn(ctx, 'frame-other', 'Runtime.runIfWaitingForDebugger').length, 1);
      assert.equal(heard(local, 'frame-mail')?.params.waitingForDebugger, true, 'as the browser told it');
      assert.equal(sentIn(ctx, 'frame-mail', 'Runtime.runIfWaitingForDebugger').length, 1, 'let run by the relay');
      assert.deepEqual(mentions(mine, 'frame-other'), []);
      // It leaves before letting another one run: nobody holds that one any more, so the relay lets it run.
      attached(ctx, tabId, 'frame-left', 'iframe', 'https://other.example/left');
      await until(() => heard(local, 'frame-left'), 'the frame it holds');
      assert.deepEqual(sentIn(ctx, 'frame-left'), []);
      local.close();
      await until(
        () => sentIn(ctx, 'frame-left', 'Runtime.runIfWaitingForDebugger').length === 1 || undefined,
        'let run once it left',
      );
      assert.equal(
        sentIn(ctx, 'frame-other', 'Runtime.runIfWaitingForDebugger').length,
        1,
        'one it let run, left alone',
      );
      mine.close();
    }));

  it("shares a frame's Fetch with an agent with the relay token, never replacing its patterns", () =>
    withRelay({}, async (ctx) => {
      const { token } = await scoped(ctx);
      const mine = await connected(ctx, token);
      const { tab } = await tabOf(ctx, mine);
      const { local, localSession } = await localOn(ctx, tab.targetId);
      const own = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
      await local.run('Target.setAutoAttach', own, localSession);
      attached(ctx, tab.tabId, 'frame-crm', 'iframe', 'https://crm.example.com/frame');
      await until(() => heard(mine, 'frame-crm'), 'the kept frame');
      await until(() => heard(local, 'frame-crm'), 'the frame, for the local agent');
      const sent = (method: string) => sentIn(ctx, 'frame-crm', method).length;
      // The local agent intercepts the frame's requests: the pairing's agent may not turn Fetch on there, and its
      // Fetch.disable leaves the local agent's on.
      await local.run('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, 'frame-crm');
      const refused = await mine.call('Fetch.enable', {}, 'frame-crm');
      assert.match(
        refused.error?.message ?? '',
        /^tabrika: my-agent may not turn on Fetch in this frame or worker: another agent intercepts its requests there/,
      );
      assert.deepEqual(await mine.run('Fetch.disable', {}, 'frame-crm'), {});
      assert.deepEqual([sent('Fetch.enable'), sent('Fetch.disable')], [1, 0]);
      // Once the local agent turns it off, the pairing's agent turns it on; when the local agent turns it on too, the
      // pairing's agent's Fetch.disable is answered as done and leaves it on.
      await local.run('Fetch.disable', {}, 'frame-crm');
      await mine.run('Fetch.enable', {}, 'frame-crm');
      await local.run('Fetch.enable', {}, 'frame-crm');
      assert.deepEqual(await mine.run('Fetch.disable', {}, 'frame-crm'), {});
      assert.deepEqual([sent('Fetch.enable'), sent('Fetch.disable')], [3, 1]);
      // A Fetch.enable the browser refuses leaves Fetch off for its agent.
      await local.run('Fetch.disable', {}, 'frame-crm');
      ctx.brave.answers.set('Fetch.enable', 'Not allowed');
      assert.equal((await local.call('Fetch.enable', {}, 'frame-crm')).error?.message, 'Not allowed');
      ctx.brave.answers.delete('Fetch.enable');
      await mine.run('Fetch.enable', {}, 'frame-crm');
      local.close();
      mine.close();
    }));
});
