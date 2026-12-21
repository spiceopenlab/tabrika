// The pairing an Allow from a device (0.22.0) starts, as the relay lists it and this profile holds it: to what the
// passkey signed and to nothing more; and the same link open in a tab as well. The Allow itself is
// test/device-grants.test.ts's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { toBase64url } from '../extension/src/bytes.ts';
import { askOfLink, listedAs, type SignedAllow, signedIn, withSigned } from '../extension/src/device-grants.ts';
import { remoteLinkText } from '../extension/src/pairing.ts';
import type { PairGrant, PairingItem } from '../extension/src/protocol.ts';
import { A, ASK, B, CRM, DOCS, FakeAgent, GRANT, HOUR, LINK, linkId, Rig } from './device-allow-rig.ts';
import { FakePasskey } from './fake-passkey.ts';
import { events, ID, PAIR, settled } from './fake-worker.ts';
import { NOW } from './home-parts.ts';

const MINUTE = 60_000;
const refused = (why: string) => ({ taken: false, why });
const TAKEN = { taken: true };

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  mock.method(console, 'warn', () => {});
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('the pairing the relay lists', () => {
  /** A profile that took an Allow of the ask, for reading alone where `grant` says so. */
  async function taken(grant: PairGrant = GRANT): Promise<Rig> {
    const rig = await Rig.start();
    await rig.opens();
    assert.deepEqual(await rig.allows({ grant }), TAKEN);
    return rig;
  }

  it('is not held when it says more than was signed: the relay hears it, and the person is told once', async () => {
    const reading: PairGrant = { sites: [{ host: CRM, write: false }], forMs: HOUR };
    const other = await new FakeAgent().fingerprint;
    const more: Record<string, Partial<PairingItem>> = {
      'more sites': { sites: ASK.sites.map((site) => ({ ...site, write: false })) },
      'more access': { sites: [{ host: CRM, write: true }] },
      'a later end': { until: new Date(NOW + 8 * HOUR).toISOString() },
      'no end at all': { until: 'never' },
      'no site named': { sites: [] },
      'another agent': { agent: 'invoice-helper' },
      'another key': { fingerprint: other },
      'another hub': { hub: B.id },
      'another device': { device: { credential: new FakePasskey().credential, name: 'iPad' } },
    };
    for (const [what, wrong] of Object.entries(more)) {
      const rig = await taken(reading);
      const item = await rig.item({ sites: reading.sites, ...wrong });
      await rig.lists([item]);
      await rig.lists([item]);
      assert.deepEqual([rig.holds, rig.saved, rig.lost], [[], [], [LINK]], what);
      assert.equal(rig.told.length, 1, what);
      assert.match(
        rig.told[0] ?? '',
        /^Tabrika did not let (research-bot|invoice-helper) in: .+\. Ask it for a new link\.$/,
      );
      const opened = await rig.worker.request({ op: 'openTab', agent: item.agent, url: `https://${CRM}/` });
      assert.ok('error' in (opened as object), `${what}: no tab opens for it`);
    }
  });

  it('is held as signed whatever ticks another answer had, and one that names a device nobody asked is not', async () => {
    const rig = await taken(ASK);
    const { tab } = await rig.opensInTab();
    await rig.allowsInTab(tab, 'Research', GRANT);
    await rig.lists([await rig.item()]);
    assert.deepEqual(rig.holds[0]?.writeAllowed, [], 'the tick of the tab is not of this Allow');

    const none = await Rig.start();
    await none.lists([await none.item()]);
    assert.deepEqual([none.holds, none.lost], [[], [LINK]]);
    assert.match(none.told[0] ?? '', /this browser took no Allow of it from iPhone/);
    // the relay leaves the device out: what was signed holds it still
    const silent = await taken({ sites: [{ host: DOCS, write: false }], forMs: HOUR });
    const { device: _, ...item } = await silent.item();
    await silent.lists([item]);
    assert.deepEqual([silent.holds, silent.lost], [[], [LINK]]);
  });

  it('is not held once its device was removed or its agent forgotten before it started', async () => {
    const rig = await taken();
    await rig.lists([], {});
    rig.devices.length = 0;
    await rig.lists([await rig.item()]);
    assert.deepEqual([rig.holds, rig.saved, rig.lost], [[], [], [LINK]]);
    assert.match(rig.told[0] ?? '', /was taken back before it started/);

    const known = await taken();
    await known.lists([await known.item()]);
    const link = linkId('m');
    await known.opens(link);
    assert.deepEqual(await known.allows({ link, name: undefined }), TAKEN);
    await known.profile.click({ kind: 'homeForget', what: 'key', which: await known.agent.fingerprint });
    await known.lists([await known.item({ id: link })]);
    assert.deepEqual([known.holds, known.saved, known.lost], [[], [], [link]]);
  });

  it('stays held through the lists that follow, and a device removed later ends nothing here by itself', async () => {
    const rig = await taken();
    const item = await rig.item();
    await rig.lists([item]);
    rig.devices.length = 0;
    await rig.lists([item]);
    const again = await rig.restarted([item]);
    for (const each of [rig, again]) assert.deepEqual([each.holds.length, each.lost], [1, []]);
    await again.lists([]);
    assert.deepEqual(again.holds, []);
  });

  it('past its signed end, is let go with no word, though the relay writes a later one', async () => {
    const rig = await taken({ ...GRANT, forMs: 15 * MINUTE });
    await rig.profile.wait(15 * MINUTE);
    await rig.lists([await rig.item({ until: new Date(Date.now() + 900).toISOString() })]);
    assert.deepEqual([rig.holds, rig.saved, rig.lost, rig.told], [[], [], [], []]);
  });
});

describe('a link open in a tab as well', () => {
  it('may be allowed from a device by its card here, within what its own address asks', async () => {
    const rig = await Rig.start();
    const { signed } = await rig.opensInTab();
    assert.ok('sig' in (signed as object), JSON.stringify(signed));
    const wide = { ...ASK, sites: ASK.sites.map((site) => ({ ...site, write: true })) };
    assert.deepEqual(await rig.allows({ grant: wide }), refused('grant'));
    assert.deepEqual(await rig.allows(), TAKEN);
    await rig.lists([await rig.item()]);
    assert.deepEqual([rig.holds.length, rig.saved], [1, ['Research']]);
  });

  it('keeps its card when the hub’s page takes the link out of its own address on the way to it', async () => {
    const link = remoteLinkText(
      { id: LINK, code: 'c'.repeat(43), agent: 'research-bot', forMs: HOUR, sites: `w:${CRM}` },
      A.host,
    ).replace('#', '?here=1#');
    const [cleared = ''] = link.split('#');
    // the page's script runs at any moment of the move: at once, or once the relay heard of the link
    for (const turns of [0, 1]) {
      const { worker } = await Rig.start({ newAgents: false });
      const tab = 40;
      worker.tabs.push({ id: tab, groupId: -1, windowId: 1, url: link });
      const shows = (url: string) => worker.event('tabs.onUpdated').fire(tab, { url }, {});
      /** What the page shows once the relay said how the link stands: nothing in a tab that shows none. */
      const card = async (): Promise<{ state?: string } | null> => {
        await worker.relay({ op: 'pairPrompt', tabId: tab, link: LINK, agent: 'research-bot', state: 'waiting-agent' });
        const page = { id: ID, url: PAIR, frameId: 0, tab: { id: tab } };
        return (await worker.ask({ kind: 'pairPrompt' }, page)) as { state?: string } | null;
      };
      shows(link);
      if (turns > 0) await settled();
      shows(cleared);
      await settled();
      shows(PAIR);
      await settled();
      assert.equal((await card())?.state, 'waiting-agent', `${turns}`);
      assert.deepEqual(
        events(worker, 'pairOpened').map(({ id }) => id),
        [LINK],
      );
      // a tab that does go elsewhere has none, to the hub's page with no link as well
      shows(cleared);
      await settled();
      assert.equal(await card(), null);
    }
  });

  it('is held as the relay lists it when the tab’s own Allow was the one it took', async () => {
    const rig = await Rig.start();
    const { tab } = await rig.opensInTab();
    assert.deepEqual(await rig.allows({ grant: { sites: [{ host: DOCS, write: false }], forMs: 15 * MINUTE } }), TAKEN);
    assert.equal(await rig.allowsInTab(tab, 'Research bot', GRANT), true);
    const { device: _, ...item } = await rig.item();
    await rig.lists([item]);
    assert.deepEqual(
      rig.holds.map(({ sites, writeAllowed }) => [sites, writeAllowed]),
      [[ASK.sites, [CRM]]],
    );
    assert.deepEqual(rig.lost, []);
  });

  it('of two devices that allow it at once, the pairing is held to the one the relay took', async () => {
    const rig = await Rig.start();
    const second = new FakePasskey();
    await rig.profile.wait(MINUTE);
    await rig.add(2, second);
    await rig.lists();
    await rig.opens();
    assert.deepEqual(await rig.allows(), TAKEN);
    const of = { credential: second.credential };
    const nonce = await rig.nonce(LINK, of);
    const reading: PairGrant = { sites: [{ host: DOCS, write: false }], forMs: 15 * MINUTE };
    assert.deepEqual(await rig.allows({ by: second, channel: of, passed: of, nonce, grant: reading }), TAKEN);
    await rig.lists([await rig.item()]);
    assert.deepEqual([rig.holds[0]?.sites, rig.lost], [ASK.sites, []]);
  });
});

describe('what is kept of an Allow', () => {
  const kept: SignedAllow = {
    ...{ link: LINK, hub: A.id, credential: 'c'.repeat(27), device: 'iPhone', agent: 'research-bot' },
    ...{ key: 'AAAA', fingerprint: toBase64url(new Uint8Array(32)), grant: GRANT, name: 'Research', at: NOW },
  };

  it('is read back whole or not at all, and each ask of a link as its address writes it', () => {
    assert.deepEqual(signedIn([kept]), [kept]);
    for (const [part, bad] of Object.entries({
      ...{
        link: 'x',
        hub: 'a b',
        credential: 'x',
        device: ' iPhone',
        agent: 'a b',
        key: '',
        fingerprint: 'x',
        at: '1',
      },
      ...{ name: 'a​b', grant: { ...GRANT, sites: [] } },
    }))
      assert.deepEqual(signedIn([{ ...kept, [part]: bad }]), [], part);
    for (const grant of [
      { ...GRANT, forMs: 5 },
      { ...GRANT, writeNow: [DOCS] },
      { ...GRANT, writeNow: 'all' },
      undefined,
    ])
      assert.deepEqual(signedIn([{ ...kept, grant }]), []);
    for (const nothing of [undefined, null, {}, 'x', [null]]) assert.deepEqual(signedIn(nothing), []);
    assert.deepEqual(askOfLink({ sites: `w:${CRM},r:${DOCS}`, forMs: HOUR }), ASK);
    for (const sites of [undefined, '', CRM, `x:${CRM}`, `w:${CRM},w:${CRM}`, 'w:a b'])
      assert.equal(askOfLink({ ...(sites === undefined ? {} : { sites }), forMs: HOUR }), undefined, sites);
  });

  it('goes at its end, and the last of one link and device stands', () => {
    const later = { ...kept, at: NOW + MINUTE };
    assert.deepEqual(withSigned([kept], later, NOW), [later]);
    const other = { ...kept, credential: 'd'.repeat(27) };
    assert.deepEqual(withSigned([kept], other, NOW), [kept, other]);
    assert.deepEqual(withSigned([kept], { ...other, at: NOW + HOUR }, NOW + HOUR).length, 1);
    const item: PairingItem = { id: LINK, agent: 'research-bot', until: new Date(NOW + HOUR).toISOString() };
    assert.equal(listedAs(item, undefined, false, NOW), 'listed', 'one of this computer, or of a tab');
    assert.equal(listedAs(item, kept, true, NOW), 'listed');
    assert.equal(listedAs(item, kept, false, NOW), 'more');
  });
});
