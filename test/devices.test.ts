// Adding a phone or another browser to a hub (0.21.0), as the relay runs it (src/relay/relay-devices.ts): who may open an
// invite, save a device, take it in a second browser or remove it, what the computer's own check comes before, and what
// is left when a side stops halfway. The hub is broker/src/home.ts in memory, the device the test's own page
// (home-hub.ts), and the browsers stand-ins that check each proof as the extension does (device-rig.ts).
import assert from 'node:assert/strict';
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { DeviceChange, Event } from '../extension/src/protocol.ts';
import * as words from '../src/relay/device-words.ts';
import { DEVICES_MAX, devicesPath, INSTALLS_MAX, ownerOf } from '../src/relay/devices.ts';
import { GONE_WHY, removeHub, renameHub } from '../src/relay/hubs.ts';
import { HELD_MS } from '../src/relay/relay-devices.ts';
import { MeetingPointError, randomId } from '../src/relay/remote.ts';
import { VERSION } from '../src/version/version.ts';
import { A, ANA, B, Rig } from './device-rig.ts';
import { AgentClient, NO_OS_CHECK, until } from './helpers.ts';
import { facts, TestDevice } from './home-hub.ts';

let rig: Rig;
beforeEach(async () => {
  rig = await Rig.start();
});
afterEach(() => rig.stop());

const said = (why: string) => ({ why });
const quiet = assert.fail;

describe('newer code', () => {
  it('waits for a person who is adding a device, and one that must stop tells the phone first', async () => {
    let restarts = 0;
    const waiting = await Rig.start({ folderVersion: () => '99.0.0', onStale: () => restarts++, quietMs: 10 });
    try {
      const p1 = await waiting.profile('p1', VERSION); // an older one is asked to reload as it connects
      const open = await waiting.invite(p1);
      const agent = await AgentClient.connect(`ws://127.0.0.1:${waiting.test.config.port}/devtools/browser/a`);
      agent.close();
      const { page } = await waiting.knocks(open);
      await new Promise((done) => setTimeout(done, 200)); // twenty times the quiet time
      assert.equal(restarts, 0);
      assert.equal(p1.sent('reload').length, 0);
      await waiting.send(p1, { end: { hub: waiting.work.id, why: 'stopped' } });
      await until(() => restarts === 1 || undefined, 'the restart once the invite is over');
      assert.deepEqual(await page.told('over'), { t: 'over', why: 'stopped' });
      // a relay told to stop does not leave before the device and the hub heard it
      const again = await waiting.invite(p1);
      const other = await waiting.knocks(again);
      const ends = Rig.count(waiting.a, 'end');
      await waiting.relay.close();
      assert.equal(Rig.count(waiting.a, 'end'), ends + 1);
      assert.deepEqual(await other.page.told('over'), { t: 'over', why: 'stopped' });
    } finally {
      await waiting.stop();
    }
  });
});

describe('an invite', () => {
  it('is not opened on a hub that is not ready, each with who does what, and nothing is asked or made', async () => {
    const p1 = await rig.profile('p1');
    const refuse = (status: number) => async () => {
      throw new MeetingPointError(status, 'words of the hub');
    };
    const invite = { invite: { hub: rig.work.id } };
    for (const [about, why] of [
      [refuse(404), words.olderWhy('Work')],
      [refuse(0), words.silentWhy('Work')],
      [refuse(429), words.busyWhy('Work')],
      [refuse(500), words.failedWhy('Work')],
      [refuse(403), words.otherWhy('Work')],
      [async () => ({ v: 1, devices: 'no-email' }), words.noEmailWhy('Work')],
      [async () => ({ v: 1, devices: 'no-keys' }), words.noKeysWhy('Work')],
      [async () => ({ v: 1, devices: 'soon' }), words.otherWhy('Work')],
      [async () => ({ v: 2, devices: 'ready' }), words.otherWhy('Work')],
      [async () => ({ devices: 'ready' }), words.otherWhy('Work')],
      [async () => [1], words.otherWhy('Work')],
      [async () => undefined, words.otherWhy('Work')],
    ] as const) {
      rig.a.about = about;
      assert.deepEqual(await rig.send(p1, invite), said(why));
    }
    for (const why of [words.olderWhy('Work'), words.noEmailWhy('Work'), words.noKeysWhy('Work')]) {
      assert.match(why, /its owner must .*broker\/README\.md/);
    }
    assert.deepEqual(rig.verifier.asks(), [], 'the person was asked nothing');
    assert.deepEqual([rig.a.heard, rig.kept()], [[], undefined]);
  });

  it('is not opened unless the computer confirms it, whatever the setting of the check at Allow', async () => {
    const p1 = await rig.profile('p1');
    const invite = { invite: { hub: rig.work.id } };
    for (const answer of ['no', 'silent', 'fail'] as const) {
      rig.verifier.answer = answer;
      assert.deepEqual(await rig.send(p1, invite), said(words.NOT_CONFIRMED_WHY), answer);
    }
    assert.deepEqual(rig.verifier.asks(), Array(3).fill('Add a device to Work?'));
    rig.verifier.available = 'no';
    assert.deepEqual(await rig.send(p1, invite), said(words.CANNOT_ASK_WHY));
    assert.match(words.CANNOT_ASK_WHY, /cannot ask/);
    assert.equal(rig.verifier.asks().length, 3, 'and it was not asked');
    assert.deepEqual([rig.a.heard, rig.kept()], [[], undefined], 'no room was made');
  });

  it('is not opened on a computer with no check of its own', async () => {
    const linux = await Rig.start({ osCheck: NO_OS_CHECK });
    try {
      const answer = await linux.send(await linux.profile('p1'), { invite: { hub: linux.work.id } });
      assert.deepEqual([answer, linux.a.heard], [said(words.CANNOT_ASK_WHY), []]);
    } finally {
      await linux.stop();
    }
  });

  it('is asked of the person once at a time, and stops with its browser, its hub, or Cancel', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    const invite = { invite: { hub: rig.work.id } };
    const asked = (times: number) => until(() => rig.verifier.asks().length === times || undefined, 'the prompt');
    let release = rig.verifier.hold();
    const first = rig.send(p1, invite);
    await asked(1);
    assert.deepEqual(await rig.send(p2, invite), said(words.ASKING_WHY));
    assert.deepEqual(await rig.send(p2, { end: { hub: rig.work.id, why: 'stopped' } }), said(words.NO_INVITE_WHY));
    assert.deepEqual(await rig.send(p1, { end: { hub: rig.work.id, why: 'stopped' } }), {});
    assert.deepEqual(await first, said(words.STOPPED_WHY));
    release();
    release = rig.verifier.hold();
    void rig.send(p2, invite).catch(() => {});
    await asked(2);
    p2.close();
    await until(() => rig.verifier.prompts()[1]?.signal?.aborted || undefined, 'the prompt closing');
    const third = rig.send(p1, invite);
    await asked(3);
    removeHub(rig.folder, rig.work.id, quiet);
    await rig.tell();
    assert.deepEqual(await third, said(words.STOPPED_WHY));
    release();
    assert.deepEqual(rig.a.heard, [], 'and no room was made');
  });

  it('is not opened when its room cannot be made or reached, and leaves none behind', async () => {
    const p1 = await rig.profile('p1');
    const invite = { invite: { hub: rig.work.id } };
    for (const [call, status, why] of [
      ['create', 500, words.failedWhy('Work')],
      ['create', 429, words.busyWhy('Work')],
      ['control', 0, words.silentWhy('Work')],
    ] as const) {
      rig.a.refuses.clear();
      rig.a.refuses.set(call, status);
      assert.deepEqual(await rig.send(p1, invite), said(why));
    }
    await Rig.heard(rig.a, 'end', 3);
    rig.a.refuses.clear();
    await rig.invite(p1);
    const made = rig.a.heard.filter((line) => line.startsWith('create ')).map((line) => line.split(' ')[1]);
    assert.equal(new Set(made).size, 4, 'and each try is a room of its own');
  });
});

describe('a change of the devices', () => {
  it('is refused in one plain sentence when it is none, or of a hub or a device that is not there', async () => {
    const p1 = await rig.profile('p1');
    const [hub, credential] = [rig.work.id, facts().credential];
    for (const [change, why] of [
      [undefined, words.UNKNOWN_WHY],
      [null, words.UNKNOWN_WHY],
      ['invite', words.UNKNOWN_WHY],
      [{}, words.UNKNOWN_WHY],
      [{ invite: 7 }, GONE_WHY],
      [{ invite: { hub: '0' } }, GONE_WHY],
      [{ invite: { hub: { toString: 1 } } }, GONE_WHY],
      [{ end: { hub, why: 'late' } }, words.UNKNOWN_WHY],
      [{ end: { hub, why: 'stopped' } }, words.NO_INVITE_WHY],
      [{ save: { hub, knock: randomId() } }, words.NO_INVITE_WHY],
      [{ save: null }, words.NO_INVITE_WHY],
      [{ held: { hub, credential } }, words.NO_DEVICE_WHY],
      [{ trust: { hub, credential } }, words.NO_DEVICE_WHY],
      [{ remove: { hub, credential } }, words.NO_DEVICE_WHY],
      [{ remove: { hub: '0', credential } }, GONE_WHY],
    ] as [unknown, string][]) {
      assert.deepEqual(await rig.send(p1, change), said(why), JSON.stringify(change));
    }
    assert.deepEqual([rig.a.heard, rig.b.heard, rig.kept(), rig.verifier.asks()], [[], [], undefined, []]);
  });

  it('is not taken with no name of its own', async () => {
    const p1 = await rig.profile('p1');
    const change: DeviceChange = { invite: { hub: rig.work.id } };
    for (const ask of ['', 'x'.repeat(201), 7, undefined])
      p1.send({ event: 'deviceChange', ask, change } as unknown as Event);
    assert.deepEqual(await rig.send(p1, {}), said(words.UNKNOWN_WHY));
    assert.equal(p1.sent('deviceChanged').length, 1, 'the one it answers');
    assert.deepEqual(rig.verifier.asks(), []);
  });

  it('of an invite is taken from the browser that opened it alone, and for its own knocks alone', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    const [one, two] = [await rig.invite(p1), await rig.invite(p2, rig.home)];
    const device = facts();
    const { knock } = await rig.knocks(one, ANA, device);
    const other = await rig.knocks(two);
    const { credential } = device;
    const [work, home] = [rig.work.id, rig.home.id];
    for (const [extension, change, why] of [
      [p2, { save: { hub: work, knock } }, words.NO_INVITE_WHY],
      [p2, { end: { hub: work, why: 'stopped' } }, words.NO_INVITE_WHY],
      [p2, { save: { hub: home, knock } }, words.NO_KNOCK_WHY],
      [p1, { save: { hub: work, knock: other.knock } }, words.NO_KNOCK_WHY],
      [p1, { held: { hub: work, credential } }, words.NO_DEVICE_WHY],
    ] as const) {
      assert.deepEqual(await rig.send(extension, change), said(why), JSON.stringify(change));
    }
    assert.equal(rig.kept(), undefined, 'nothing was written');
    assert.deepEqual(await rig.send(p1, { save: { hub: work, knock } }), {});
    assert.deepEqual(await rig.send(p2, { held: { hub: work, credential } }), said(words.NO_INVITE_WHY));
    await rig.tell(); // every browser hears the list again
    const late = await rig.profile('p3');
    await until(() => rig.devices(p2)?.length === 0 || undefined, 'the list');
    for (const each of [p1, p2, late])
      assert.ok(!JSON.stringify(each.sent('pairings')).includes(credential), 'a device not held yet is in no list');
    assert.deepEqual(await rig.send(p1, { trust: { hub: work, credential } }), said(words.NO_DEVICE_WHY));
    assert.deepEqual(await rig.send(p1, { save: { hub: work, knock } }), {}, 'said twice, it is one');
    assert.deepEqual(await rig.send(p1, { held: { hub: work, credential } }), {});
    assert.deepEqual(await rig.send(p1, { held: { hub: work, credential } }), {});
    await rig.listed(p2, ['iPhone']);
    assert.equal(rig.kept()?.[0]?.devices.length, 1);
  });
});

describe('a device', () => {
  it('is added once the browser holds its key, and every other browser hears of it', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    const open = await rig.invite(p1);
    const [phone, copy] = [facts('iPhone'), facts('Copy')];
    const { page, knock } = await rig.knocks(open, ANA, phone);
    const second = await rig.knocks(open, 'eve@example.com', copy); // the same link, photographed
    const [saved, held] = await rig.saves(open, knock, phone.credential);
    assert.deepEqual([saved, held], [{}, {}]);
    assert.deepEqual(
      [await page.told('added'), await second.page.told('over')],
      [{ t: 'added' }, { t: 'over', why: 'taken' }],
    );
    await rig.listed(p2, ['iPhone']);
    const [mine] = rig.devices(p1) ?? [];
    const { room, key } = open.holder.invite;
    const { added, addedIn } = mine ?? {};
    assert.deepEqual(mine, {
      ...{ hub: rig.work.id, room, relayKey: key, ...phone, email: ANA, added, used: added, addedIn },
      ...{ mine: true, lost: false },
    });
    assert.match(added ?? '', /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    assert.match(addedIn ?? '', /Brave/);
    assert.deepEqual(rig.devices(p2), [{ ...mine, mine: false }]);
    const listedAt = p1.requests.findIndex(
      ({ op, ...each }) => op === 'pairings' && JSON.stringify(each).includes('iPhone'),
    );
    const answeredAt = p1.requests.findLastIndex(({ op }) => op === 'deviceChanged');
    assert.ok(listedAt !== -1 && listedAt < answeredAt, 'the list came before the answer');
    await until(() => rig.a.rooms.get(room)?.kept?.owner === ownerOf(room, ANA) || undefined, 'the owner of the room');
    assert.deepEqual(await rig.send(p1, { save: { hub: rig.work.id, knock } }), said(words.NO_INVITE_WHY), 'over');
    assert.equal(statSync(devicesPath(rig.folder)).mode & 0o777, 0o600);
  });

  it('that this hub knows already is not asked about again', async () => {
    const p1 = await rig.profile('p1');
    const phone = facts();
    await rig.adds(p1, rig.work, ANA, phone);
    const open = await rig.invite(p1);
    for (const again of [phone, { ...facts(), key: phone.key }, { ...facts(), credential: phone.credential }]) {
      const page = await (await TestDevice.join(rig.a, open.holder.invite, ANA, again)).shake();
      await page.hello();
      await page.told('ready');
      await page.knock();
      await page.ends();
    }
    assert.equal(p1.sent('deviceKnock').length, 1, 'the first one alone');
  });

  it('whose saving stops halfway is dropped: its browser gone, a minute passed, or the relay stopped', async () => {
    let p1 = await rig.profile('p1');
    const p2 = await rig.profile('p2');
    const half = async () => {
      const open = await rig.invite(p1);
      const device = facts();
      const { page, knock } = await rig.knocks(open, ANA, device);
      assert.deepEqual(await rig.send(p1, { save: { hub: rig.work.id, knock } }), {});
      assert.equal(rig.kept()?.[0]?.devices[0]?.pending, true);
      return { open, page, knock, held: { held: { hub: rig.work.id, credential: device.credential } }, device };
    };
    // a minute: the device goes, the invite stands, and the same device can be saved again
    const slow = await half();
    rig.pass(HELD_MS);
    await until(() => rig.kept()?.length === 0 || undefined, 'the file without it, by the clock alone');
    assert.deepEqual(await rig.send(p1, slow.held), said(words.NO_DEVICE_WHY));
    assert.deepEqual(await rig.send(p1, { save: { hub: rig.work.id, knock: slow.knock } }), {});
    rig.pass(HELD_MS);
    assert.deepEqual(await rig.send(p1, slow.held), said(words.NO_DEVICE_WHY), 'nor when it says so late');
    assert.deepEqual(await rig.saves(slow.open, slow.knock, slow.device.credential), [{}, {}]);
    await rig.send(p1, { remove: { hub: rig.work.id, credential: slow.device.credential } });
    // its browser left
    const left = await half();
    p1.close();
    assert.deepEqual(await left.page.told('over'), { t: 'over', why: 'stopped' });
    await until(() => rig.kept()?.length === 0 || undefined, 'the file without it');
    assert.deepEqual(await rig.send(p2, left.held), said(words.NO_DEVICE_WHY));
    // the relay stopped after the save, before the browser said so
    p1 = await rig.profile('p1');
    const cut = await half();
    const ends = Rig.count(rig.a, 'end');
    await rig.restart(() => assert.equal(rig.kept()?.length, 1, 'as the relay left it'));
    await Rig.heard(rig.a, 'end', ends + 1);
    assert.deepEqual(rig.kept(), []);
    p1 = await rig.profile('p1');
    assert.deepEqual(rig.devices(p1), []);
    assert.deepEqual(await rig.send(p1, cut.held), said(words.NO_DEVICE_WHY));
  });

  it('is not added by a browser that says it holds it a minute late, whenever the relay looks', async () => {
    const slow = await Rig.start({ sweepMs: 3_600_000 });
    try {
      const open = await slow.invite(await slow.profile('p1'));
      const device = facts();
      const { knock } = await slow.knocks(open, ANA, device);
      assert.deepEqual(await slow.send(open.extension, { save: { hub: slow.work.id, knock } }), {});
      slow.pass(HELD_MS);
      const held = { held: { hub: slow.work.id, credential: device.credential } };
      assert.deepEqual(await slow.send(open.extension, held), said(words.NO_DEVICE_WHY));
      assert.deepEqual(slow.kept(), []);
    } finally {
      await slow.stop();
    }
  });

  it('is kept by a relay that starts again, which tells its room the owner again', async () => {
    const p1 = await rig.profile('p1');
    // cut from its room as it is added: the room never hears its owner
    const open = await rig.invite(p1);
    const device = facts();
    const { knock } = await rig.knocks(open, ANA, device);
    rig.a.controls.at(-1)?.close(4000, 'cut');
    assert.deepEqual(await rig.saves(open, knock, device.credential), [{}, {}]);
    const { room } = open.holder.invite;
    assert.equal(rig.a.rooms.get(room)?.kept?.owner, undefined);
    await rig.restart(() => {
      for (const name of readdirSync(rig.folder)) assert.ok(!/^devices\.json\../.test(name), name);
    });
    const again = await rig.profile('p1');
    assert.deepEqual(
      rig.devices(again)?.map(({ name, mine }) => [name, mine]),
      [['iPhone', true]],
    );
    await until(() => rig.a.rooms.get(room)?.kept?.owner === ownerOf(room, ANA) || undefined, 'the owner of the room');
    assert.equal(Rig.count(rig.a, 'create'), 1, 'and the room is the same');
  });

  it('is not added when the file cannot be written, and is dropped from it as soon as it can', async () => {
    const p1 = await rig.profile('p1');
    const open = await rig.invite(p1);
    const device = facts();
    const { knock } = await rig.knocks(open, ANA, device);
    const save = { save: { hub: rig.work.id, knock } };
    const held = { held: { hub: rig.work.id, credential: device.credential } };
    try {
      chmodSync(rig.folder, 0o500);
      assert.deepEqual(await rig.send(p1, save), said(words.NOT_SAVED_WHY));
      chmodSync(rig.folder, 0o700);
      assert.deepEqual(await rig.send(p1, save), {});
      chmodSync(rig.folder, 0o500);
      assert.deepEqual(await rig.send(p1, held), said(words.NOT_SAVED_WHY));
      assert.deepEqual(rig.devices(p1), []);
      assert.deepEqual(await rig.send(p1, { end: { hub: rig.work.id, why: 'stopped' } }), {});
      assert.equal(rig.kept()?.[0]?.devices.length, 1, 'still in the file');
    } finally {
      chmodSync(rig.folder, 0o700);
    }
    await until(() => rig.kept()?.length === 0 || undefined, 'the file without it');
  });

  it('is taken by a second browser once the computer confirms it, and by no other way', async () => {
    const [p1, p2, p3] = [await rig.profile('p1'), await rig.profile('p2'), await rig.profile('p3')];
    const phone = facts();
    await rig.adds(p1, rig.work, ANA, phone);
    const of = { hub: rig.work.id, credential: phone.credential };
    assert.deepEqual(await rig.send(p2, { held: of }), said(words.NO_DEVICE_WHY), 'it asked for nothing');
    rig.verifier.answer = 'no';
    assert.deepEqual(await rig.send(p2, { trust: of }), said(words.NOT_CONFIRMED_WHY));
    assert.deepEqual(await rig.send(p2, { held: of }), said(words.NO_DEVICE_WHY));
    assert.match(rig.verifier.asks().at(-1) ?? '', /^Keep iPhone in Brave.*p2.* too\?$/);
    rig.verifier.answer = 'yes';
    const { device } = await rig.send(p2, { trust: of });
    assert.deepEqual([device?.key, device?.mine], [phone.key, false]);
    assert.deepEqual(await rig.send(p3, { held: of }), said(words.NO_DEVICE_WHY), 'the yes was for the other browser');
    assert.deepEqual(await rig.send(p2, { held: of }), {});
    await until(() => rig.devices(p2)?.[0]?.mine || undefined, 'the list');
    assert.equal(rig.devices(p3)?.[0]?.mine, false);
    assert.equal(rig.kept()?.[0]?.devices[0]?.installs.length, 2);
    // a yes a minute old is over
    await rig.send(p3, { trust: of });
    rig.pass(HELD_MS);
    assert.deepEqual(await rig.send(p3, { held: of }), said(words.NO_DEVICE_WHY));
  });

  it('is one of ten at most on a hub, in forty browsers at most, and five prompts wait at most', async () => {
    const p1 = await rig.profile('p1');
    await rig.adds(p1);
    const devices = Array.from({ length: DEVICES_MAX }, (_, at) => facts(`Phone ${at}`));
    await rig.restart(() => {
      const [home] = rig.kept() ?? [];
      const { installs, ...like } = home?.devices[0] ?? assert.fail();
      const others = Array.from({ length: INSTALLS_MAX }, () => randomId());
      const list = devices.map((each, at) => ({ ...like, ...each, installs: at === 0 ? others : installs }));
      writeFileSync(devicesPath(rig.folder), JSON.stringify({ v: 1, homes: [{ ...home, devices: list }] }));
    });
    const p2 = await rig.profile('p2');
    assert.deepEqual(await rig.send(p2, { invite: { hub: rig.work.id } }), said(words.FULL_WHY));
    const trust = (at: number) =>
      rig.send(p2, { trust: { hub: rig.work.id, credential: devices[at]?.credential ?? '' } });
    assert.deepEqual(await trust(0), said(words.MANY_BROWSERS_WHY));
    const release = rig.verifier.hold();
    const waiting = [1, 2, 3, 4, 5].map(trust);
    assert.deepEqual(await trust(6), said(words.BUSY_WHY));
    release();
    for (const { device } of await Promise.all(waiting)) assert.equal(device?.mine, false);
    assert.equal(rig.kept()?.[0]?.devices.length, DEVICES_MAX, 'nothing was written');
  });

  it('removed while the computer asks about it is not given to that browser', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    const phone = facts();
    await rig.adds(p1, rig.work, ANA, phone);
    const of = { hub: rig.work.id, credential: phone.credential };
    const release = rig.verifier.hold();
    const trust = rig.send(p2, { trust: of });
    await until(() => rig.verifier.asks().length === 2 || undefined, 'the prompt');
    assert.deepEqual(await rig.send(p1, { remove: of }), {});
    assert.deepEqual(await trust, said(words.STOPPED_WHY));
    release();
    assert.deepEqual(rig.devices(p2), []);
  });

  it('is removed from any browser with no check, and the last one takes the room and its key with it', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    const [phone, laptop] = [facts('iPhone'), facts('Laptop')];
    await rig.adds(p1, rig.work, ANA, phone);
    await rig.adds(p1, rig.work, ANA, laptop);
    await rig.adds(p1, rig.home, ANA, facts('Tablet'));
    const [first] = rig.kept() ?? [];
    const asks = rig.verifier.asks().length;
    const remove = ({ credential }: { credential: string }) => ({ remove: { hub: rig.work.id, credential } });
    assert.deepEqual(await rig.send(p2, remove(phone)), {});
    await rig.listed(p1, ['Laptop', 'Tablet']);
    assert.equal(Rig.count(rig.a, 'end'), 0, 'its room holds another');
    assert.deepEqual(await rig.send(p2, remove(phone)), said(words.NO_DEVICE_WHY));
    assert.deepEqual(await rig.send(p2, remove(laptop)), {});
    await rig.listed(p1, ['Tablet']);
    await Rig.heard(rig.a, 'end');
    assert.equal(rig.verifier.asks().length, asks);
    const text = readFileSync(devicesPath(rig.folder), 'utf8');
    for (const gone of [first?.room, first?.seat, first?.secret, first?.key]) assert.ok(gone && !text.includes(gone));
    const next = await rig.invite(p1);
    assert.notEqual(next.holder.invite.room, first?.room);
    assert.notEqual(next.holder.invite.key, first?.key);
  });
});

describe('a hub', () => {
  it('removed takes its room and its devices with it, and no other hub hears of it', async () => {
    const [p1, p2] = [await rig.profile('p1'), await rig.profile('p2')];
    await rig.adds(p1, rig.work, ANA, facts('iPhone'));
    await rig.adds(p1, rig.home, ANA, facts('Tablet'));
    const open = await rig.invite(p2);
    const { page } = await rig.knocks(open);
    removeHub(rig.folder, rig.work.id, quiet);
    await rig.tell();
    await rig.listed(p2, ['Tablet']);
    assert.deepEqual(await page.told('over'), { t: 'over', why: 'stopped' });
    const { hub, why } = await until(() => p2.sent('inviteOver')[0], 'the end of the invite');
    assert.deepEqual([hub, why], [rig.work.id, words.HUB_GONE_WHY]);
    await Rig.heard(rig.a, 'end');
    assert.deepEqual(
      rig.kept()?.map(({ host }) => host),
      [B],
    );
    const all = (memory: typeof rig.a) =>
      `${memory.heard.join('\n')}${Buffer.concat(memory.passed).toString('latin1')}`;
    for (const word of [A, 'Work', rig.work.id, 'iPhone', ANA, 'Brave']) assert.ok(!all(rig.b).includes(word), word);
    for (const word of [B, 'Home', rig.home.id, 'iPhone', ANA, 'Brave']) assert.ok(!all(rig.a).includes(word), word);
  });

  it('renamed keeps its devices, and one at another address is another hub', async () => {
    const p1 = await rig.profile('p1');
    await rig.adds(p1);
    renameHub(rig.folder, rig.work.id, 'Office', quiet);
    await rig.tell();
    await until(
      () =>
        p1
          .sent('pairings')
          .at(-1)
          ?.hubs?.some(({ name }) => name === 'Office') || undefined,
      'the name',
    );
    await rig.listed(p1, ['iPhone']);
    // removed while no relay ran: its room ends as one starts
    await rig.restart(() => removeHub(rig.folder, rig.work.id, quiet));
    await Rig.heard(rig.a, 'end');
    assert.deepEqual([rig.devices(await rig.profile('p1')), rig.kept()], [[], []]);
  });

  it('that lost its room is asked for it no more, and its devices are to be removed', async () => {
    const p1 = await rig.profile('p1');
    const phone = facts();
    await rig.adds(p1, rig.work, ANA, phone);
    const room = rig.kept()?.[0]?.room ?? '';
    await rig.a.lose(room);
    await until(() => rig.devices(p1)?.[0]?.lost || undefined, 'the device marked so');
    assert.equal(rig.kept()?.[0]?.lost, true);
    const heard = rig.a.heard.length;
    rig.pass(3_600_000);
    assert.deepEqual(await rig.send(p1, { invite: { hub: rig.work.id } }), said(words.lostWhy('Work')));
    await rig.restart();
    const again = await rig.profile('p1');
    assert.equal(rig.devices(again)?.[0]?.lost, true);
    await rig.send(again, { remove: { hub: rig.work.id, credential: phone.credential } });
    assert.equal(rig.a.heard.length, heard, 'never asked again, nor made again');
    assert.deepEqual(rig.kept(), []);
    assert.notEqual((await rig.invite(again)).holder.invite.room, room);
  });

  it('that answers 404 for a room of the file is the same, and one that only fails is not', async () => {
    const p1 = await rig.profile('p1');
    await rig.adds(p1);
    rig.a.refuses.set('control', 503);
    await rig.restart();
    const later = await rig.profile('p1');
    assert.equal(rig.devices(later)?.[0]?.lost, false);
    rig.a.refuses.set('control', 404);
    assert.deepEqual(await rig.send(later, { invite: { hub: rig.work.id } }), said(words.lostWhy('Work')));
    await rig.restart();
    const again = await rig.profile('p1');
    await until(() => rig.devices(again)?.[0]?.lost || undefined, 'the device marked so');
  });
});
