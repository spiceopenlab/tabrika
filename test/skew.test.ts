// The two sides of Tabrika are not always of one version: the extension is updated by the browser, or by hand, on
// another day than the relay. Each side of this release works with an old one of the other, and sends it no message it
// does not know. The old sides speak as 0.17.0 did (messages-0.17.0.ts); 0.20.0, the last with no devices, is tried too.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { INVITE_MS } from '../extension/src/device-knock.ts';
import { DEVICE_START, deviceView } from '../extension/src/device-view.ts';
import type { HomeState } from '../extension/src/home.ts';
import { HOME_START } from '../extension/src/home-view.ts';
import type { DeviceChange, PairingItem } from '../extension/src/protocol.ts';
import { Rig } from './device-rig.ts';
import { events, HOME, ID, OWN_TAB, pass, settled, startWorker, type Worker } from './fake-worker.ts';
import {
  answer,
  ask,
  CRM,
  type Ctx,
  claimState,
  connected,
  HOUR,
  MAIL,
  opened,
  tabOf,
  taken,
  until,
} from './helpers.ts';
import { facts } from './home-hub.ts';
import { EVENTS_0170, OS_CHECK_0170, PAIRING_0170, REQUESTS_0170, unknownIn } from './messages-0.17.0.ts';

/** The one part of a message that goes to an older extension all the same: since 0.19.0 the relay says `writeNow` with
 * every ask that names sites, whatever the extension's version. One of 0.17.0 reads a prompt by the parts it knows, so it
 * shows the same page, and its answer skips no second question. Nothing else may join this list unseen. */
const HARMLESS = ['pairPrompt.writeNow'];

describe('a relay of this release with an extension that is older', () => {
  let rig: Rig;
  beforeEach(async () => {
    rig = await Rig.start();
  });
  afterEach(() => rig.stop());

  /** An agent asks for two sites, the person allows them, it opens a tab, and the person stops it: as in every release
   * since 0.11.0. */
  async function works(ctx: Ctx): Promise<void> {
    const { brave, relay } = ctx;
    const refused = await ask(relay, { agent: 'other-agent', sites: [CRM] });
    await opened(brave, refused, 71);
    answer(brave, refused, undefined, false);
    await until(async () => (await claimState(relay, refused)).body.state === 'refused' || undefined, 'the refusal');
    const link = await ask(relay, { agent: 'my-agent', sites: [CRM, MAIL] });
    await opened(brave, link);
    answer(brave, link, { sites: [CRM, MAIL], forMs: HOUR });
    const { token } = await taken(relay, link);
    const mine = await connected(ctx, String(token));
    try {
      const { sessionId, tab } = await tabOf(ctx, mine);
      await mine.run('Page.reload', {}, sessionId);
      assert.equal(tab.agent, 'my-agent');
      brave.send({ event: 'pairEnd', id: link.id });
      await until(() => brave.sent('closeTabs')[0], 'the tabs of the pairing closing');
      await until(() => brave.sent('pairings').at(-1)?.list.length === 0 || undefined, 'the list without it');
    } finally {
      mine.close();
    }
  }

  it('of 0.17.0 works as it did, and is sent no message it does not know, nor a part but one that does no harm', async () => {
    const now = await rig.profile('p1');
    await rig.adds(now);
    const old = await rig.profile('p2', '0.17.0');
    await works({ relay: rig.test, brave: old, notices: [] });
    assert.deepEqual([...new Set(unknownIn(old.requests, REQUESTS_0170, 'op', ['id']))], HARMLESS);
    for (const { list, osCheck } of old.sent('pairings')) {
      for (const each of list)
        assert.deepEqual(
          Object.keys(each).filter((part) => !PAIRING_0170.includes(part)),
          [],
        );
      assert.deepEqual(
        Object.keys(osCheck ?? {}).filter((part) => !OS_CHECK_0170.includes(part)),
        [],
      );
    }
    assert.ok(old.requests.length > 8, 'and there was much to look at');
  });

  for (const version of ['0.17.0', '0.20.0']) {
    it(`of ${version} hears of no device, and changes none`, async () => {
      const now = await rig.profile('p1');
      const phone = facts();
      const open = await rig.invite(now);
      const old = await rig.profile('p2', version);
      const { knock } = await rig.knocks(open, undefined, phone);
      const [work, credential] = [rig.work.id, phone.credential];
      const changes: DeviceChange[] = [
        { save: { hub: work, knock } },
        { end: { hub: work, why: 'stopped' } },
        { invite: { hub: rig.home.id } },
      ];
      for (const [at, change] of changes.entries()) old.send({ event: 'deviceChange', ask: `old ${at}`, change });
      assert.deepEqual(await rig.saves(open, knock, credential), [{}, {}]);
      for (const change of [{ trust: { hub: work, credential } }, { remove: { hub: work, credential } }])
        old.send({ event: 'deviceChange', ask: 'old', change });
      await rig.listed(now, ['iPhone']);
      const next = await rig.invite(now, rig.home);
      rig.pass(INVITE_MS);
      await until(() => now.sent('inviteOver')[0], 'the end of the invite');
      assert.equal(next.hub.id, rig.home.id);
      assert.deepEqual(rig.devices(now)?.length, 1, 'still there');
      assert.equal(rig.verifier.asks().length, 2, 'asked for the two of this release alone');
      const ops = new Set(old.requests.map(({ op }) => op));
      for (const op of ['deviceChanged', 'deviceHello', 'deviceKnock', 'inviteOver'] as const)
        assert.ok(!ops.has(op), op);
      for (const list of old.sent('pairings')) assert.ok(!('devices' in list) && !('relay' in list));
    });
  }
});

describe('an extension of this release with a relay that is older', () => {
  const NOW = Date.UTC(2026, 4, 30, 14, 2);
  const PAIRED: PairingItem = {
    id: 'R'.repeat(22),
    agent: 'research-bot',
    until: new Date(NOW + HOUR).toISOString(),
    sites: [CRM, MAIL],
  };
  const PORT = 9333;
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  const homeOf = async (worker: Worker) => (await worker.ask({ kind: 'home' })) as HomeState;
  /** The page's list of the devices. */
  const listOf = (state: HomeState) => deviceView({ ...HOME_START, state }, DEVICE_START, true, NOW, () => '').list;
  const said = (worker: Worker) => worker.sent.filter(({ event }) => event !== undefined);

  it('of 0.17.0, which gives no version, works as it did, is sent nothing it does not know, and is to be updated', async () => {
    const worker = await startWorker();
    const list = { op: 'pairings', port: PORT, osCheck: { on: false, available: true }, meetingPoint: 'a.example.net' };
    await worker.relay({ ...list, list: [] });
    // an ask: the person opens a link of the relay's and allows it on its page
    const link = { id: 'K'.repeat(22), code: 'c'.repeat(43) };
    const url = `http://127.0.0.1:${PORT}/pair/${link.id}#${link.code}`;
    worker.tabs.push({ id: 40, groupId: -1, windowId: 1, url: 'about:blank' });
    worker.event('webNavigation.onBeforeNavigate').fire({ tabId: 40, frameId: 0, url });
    await settled();
    const sent = worker.calls.findLast(({ name, args }) => name === 'tabs.update' && args[0] === 40);
    worker.event('tabs.onUpdated').fire(40, { url: (sent?.args[1] as { url?: string } | undefined)?.url ?? url }, {});
    await settled();
    assert.deepEqual(
      events(worker, 'pairOpened').map(({ id, code }) => ({ id, code })),
      [link],
    );
    // a pairing: listed, held, on the page, and stopped there
    await worker.relay({ ...list, list: [PAIRED] });
    await pass(1_000);
    assert.deepEqual(
      events(worker, 'grantHeld').map(({ id }) => id),
      [PAIRED.id],
    );
    const state = await homeOf(worker);
    assert.deepEqual(
      state.working.map(({ agent }) => agent),
      ['research-bot'],
    );
    assert.equal(await worker.ask({ kind: 'homeStop', pairing: PAIRED.id }), 'done');
    assert.deepEqual(events(worker, 'pairEnd'), [{ event: 'pairEnd', id: PAIRED.id }]);
    // devices: the page says to update, and no click asks the old relay for one
    const shown = listOf(state);
    assert.match(shown?.text ?? '', /update Tabrika: run in a terminal: tabrika update$/);
    assert.deepEqual([shown?.add, shown?.rows], [undefined, []]);
    const [hub] = state.hubs;
    const page = { id: ID, url: HOME, frameId: 0, tab: OWN_TAB };
    for (const kind of ['deviceInvite', 'deviceClose'])
      assert.equal(await worker.ask({ kind, hub: hub?.id }, page), 'gone', kind);
    const { credential } = facts();
    for (const kind of ['deviceTrust', 'deviceNotHere', 'deviceRemove'])
      assert.equal(await worker.ask({ kind, hub: hub?.id, credential }, page), 'gone', kind);
    assert.deepEqual(unknownIn(said(worker), EVENTS_0170, 'event'), []);
  });

  it('of 0.20.0, which names its hubs and no version, is to be updated too, and loses no device kept here', async () => {
    const hub = { id: 'A'.repeat(22), name: 'Work', host: 'a.example.net', everyProfile: true };
    const kept = {
      ...{ hub: hub.id, host: hub.host, room: 'cm9vbXJvb21yb29tcm9vbQ', relayKey: 'k'.repeat(42).concat('A') },
      ...{ ...facts(), email: 'ana@example.com', added: new Date(NOW).toISOString(), count: 0 },
    };
    const worker = await startWorker({ local: { devices: { list: [kept], notHere: [] } } });
    await worker.list([], [hub]);
    const state = await homeOf(worker);
    assert.match(listOf(state)?.text ?? '', /update Tabrika/);
    assert.equal(await worker.ask({ kind: 'deviceInvite', hub: hub.id }), 'gone');
    assert.deepEqual(events(worker, 'deviceChange'), []);
    const { list = [] } = (worker.stored.local.devices ?? {}) as { list?: unknown[] };
    assert.equal(list.length, 1);
  });
});
