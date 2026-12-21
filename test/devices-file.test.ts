// Where the relay keeps the devices of the person's hubs (0.21.0; src/relay/devices.ts): `devices.json`, which holds what
// opens this computer's room on each hub. A file it does not know whole is never guessed at, one of a later Tabrika is
// never touched, and what is written is written whole.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  browserText,
  devicesPath,
  goodEmail,
  type HeldDevice,
  type Home,
  HomeList,
  isHomeOf,
  loadHomes,
  newHome,
  ownerOf,
  shownDevice,
  writeHomes,
} from '../src/relay/devices.ts';
import { newVapid } from '../src/relay/push.ts';
import { facts } from './home-hub.ts';
import { REFUSED, Subscription } from './push-side.ts';

const folders: string[] = [];
after(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
function newFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'tabrika-devices-'));
  folders.push(folder);
  return folder;
}

const HUB = { id: 'A'.repeat(22), host: 'work.example.com' };
const quiet = assert.fail;
const device = (name = 'iPhone'): HeldDevice => ({
  ...facts(name),
  ...{ email: 'ana@example.com', added: '2026-01-02T03:04:05.678Z', used: '2026-01-02T03:04:05.678Z' },
  ...{ addedIn: 'Brave (p1)', installs: ['B'.repeat(22)] },
});
/** A home that holds a device, as the relay writes it. */
async function withDevice(hub = HUB): Promise<Home> {
  const home = await newHome(hub);
  return { ...home, owner: ownerOf(home.room, 'ana@example.com'), devices: [device()] };
}

describe('the devices file', () => {
  it('is set aside when it is not exactly what Tabrika writes, said, and never guessed at', async () => {
    const good = await withDevice();
    const [held] = good.devices;
    const file = (...homes: unknown[]) => JSON.stringify({ v: 1, homes });
    const of = (change: object) => file({ ...good, ...change });
    const devices = (change: object) => of({ devices: [{ ...held, ...change }] });
    const other = await withDevice({ id: 'C'.repeat(22), host: 'c.example.com' });
    for (const text of [
      '',
      '{"v":1,"homes":[',
      'null',
      '[]',
      '{"v":1}',
      '{"homes":[]}',
      '{"v":0,"homes":[]}',
      '{"v":"2","homes":[]}',
      file(null),
      of({ hub: 'short' }),
      of({ host: 'Work.Example.com' }),
      of({ host: 'work.example.com/x' }),
      of({ room: good.seat }),
      of({ seat: good.room }),
      of({ key: 7 }),
      of({ secret: `${good.secret}=` }),
      of({ owner: 'ana@example.com' }),
      of({ owner: undefined }),
      of({ lost: false }),
      of({ devices: {} }),
      of({ devices: [held, held] }),
      devices({ credential: 'short' }),
      devices({ alg: -8 }),
      devices({ key: '' }),
      devices({ key: 'A'.repeat(2000) }),
      devices({ shared: 'no' }),
      devices({ name: 'i\nPhone' }),
      devices({ email: 'Ana@example.com' }),
      devices({ added: 'today' }),
      devices({ used: 7 }),
      devices({ addedIn: 'a\u0007b' }),
      devices({ installs: ['x'] }),
      devices({ installs: 'x' }),
      devices({ pending: false }),
      file(good, { ...other, hub: good.hub }),
      file(good, { ...other, room: good.room }),
    ]) {
      const folder = newFolder();
      writeFileSync(devicesPath(folder), text);
      const said: string[] = [];
      assert.deepEqual(
        loadHomes(folder, (line) => said.push(line)),
        [],
        text,
      );
      const [aside = '', ...more] = readdirSync(folder);
      assert.match(aside, /^devices\.json\.damaged-/);
      assert.deepEqual(more, []);
      assert.equal(readFileSync(join(folder, aside), 'utf8'), text, 'kept as it was');
      assert.equal(said.length, 1);
      assert.match(said[0] ?? '', /is damaged \([^)]+\).*add them again\.$/);
      assert.ok(!said[0]?.includes(good.seat) && !said[0]?.includes(good.secret), 'and nothing of it is said');
    }
    const folder = newFolder();
    writeFileSync(devicesPath(folder), file(good, other));
    assert.deepEqual(loadHomes(folder, quiet), [good, other], 'the one all these were made from is whole');
  });

  it('of a later Tabrika is not read, not set aside and not written over; nor is one that cannot be read taken for none', async () => {
    const folder = newFolder();
    const text = JSON.stringify({ v: 2, homes: 'as it likes' });
    writeFileSync(devicesPath(folder), text);
    const said: string[] = [];
    const list = new HomeList(folder, (line) => said.push(line));
    assert.equal(list.read(), false);
    assert.equal(list.read(), false);
    assert.deepEqual([list.known, said.length], [false, 1], 'said once');
    assert.match(said[0] ?? '', /a later Tabrika wrote it/);
    list.hold([]);
    const home = await withDevice();
    assert.throws(() => writeHomes(folder, [home]), /later Tabrika/);
    assert.equal(readFileSync(devicesPath(folder), 'utf8'), text);
    assert.deepEqual(readdirSync(folder), ['devices.json']);
    const other = newFolder();
    mkdirSync(devicesPath(other));
    assert.equal(
      loadHomes(other, () => {}),
      undefined,
    );
  });

  it('is written whole, for this user alone, with only the rooms that hold a device', async () => {
    const folder = newFolder();
    const [home, empty] = [await withDevice(), await newHome({ id: 'C'.repeat(22), host: 'c.example.com' })];
    const list = new HomeList(folder, quiet);
    writeFileSync(`${devicesPath(folder)}.123.0123abcd`, '{"v":1,'); // a relay stopped as it wrote
    assert.equal(list.read(), true);
    list.add(empty);
    assert.deepEqual(readdirSync(folder), [], 'an invite alone writes nothing, and the old draft went');
    list.hold([...list.all, home]);
    assert.equal(statSync(devicesPath(folder)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(folder), ['devices.json']);
    assert.deepEqual(loadHomes(folder, quiet), [home]);
    assert.deepEqual(list.all, [empty, home]);
    // what does not read back is not written
    assert.throws(() => list.change(home, { owner: 'nobody' }));
    assert.deepEqual([loadHomes(folder, quiet), list.byRoom(home.room)?.owner], [[home], home.owner]);
    // a field of a later 0.21 is dropped, and a closed list writes nothing more
    writeFileSync(devicesPath(folder), JSON.stringify({ v: 1, more: 1, homes: [{ ...home, more: 1 }] }));
    assert.deepEqual(loadHomes(folder, quiet), [home]);
    list.close();
    list.hold([]);
    assert.throws(() => list.change(home, {}), /closes/);
    assert.equal(loadHomes(folder, quiet)?.length, 1);
  });

  it('keeps where a notification goes, and what signs it; one that is wrong is left out, and costs nothing else', async () => {
    const home = await withDevice();
    const [held] = home.devices;
    assert.ok(held !== undefined);
    const [vapid, { to }] = [newVapid(), new Subscription()];
    const on: Home = { ...home, vapid, devices: [{ ...held, push: to }] };
    const read = (kept: object): Home | undefined => {
      const folder = newFolder();
      writeFileSync(devicesPath(folder), JSON.stringify({ v: 1, homes: [kept] }));
      const homes = loadHomes(folder, quiet);
      assert.deepEqual(readdirSync(folder), ['devices.json'], 'not set aside');
      return homes?.[0];
    };
    assert.deepEqual(read(on), on);
    // an address no message may go to, whoever wrote it in the file, or one no message can be sealed for
    for (const push of [
      ...Object.values(REFUSED).map((endpoint) => ({ ...to, endpoint })),
      { ...to, p256dh: `${'A'.repeat(86)}A` },
      { ...to, auth: 'x' },
      to.endpoint,
      null,
    ])
      assert.deepEqual(read({ ...on, devices: [{ ...held, push }] }), { ...home, vapid }, JSON.stringify(push));
    // a browser takes messages for its address from the key it was made with alone: with none, it is over too
    for (const wrong of [undefined, null, 'x', { ...vapid, secret: newVapid().secret }, { key: vapid.key }])
      assert.deepEqual(read({ ...on, vapid: wrong }), home, JSON.stringify(wrong));
  });

  it('gives a browser nothing that opens a room, and takes a hub at another address for another hub', async () => {
    const home = await withDevice();
    const [held] = home.devices;
    assert.ok(held !== undefined);
    const [vapid, { to }] = [newVapid(), new Subscription()];
    const shown = JSON.stringify(shownDevice({ ...home, vapid }, { ...held, push: to }, 'B'.repeat(22)));
    for (const secret of [home.seat, home.secret, home.owner ?? '', 'B'.repeat(22), vapid.key, vapid.secret])
      assert.ok(!shown.includes(secret));
    for (const secret of [to.endpoint, to.p256dh, to.auth]) assert.ok(!shown.includes(secret));
    assert.equal(isHomeOf(home, HUB), true);
    assert.equal(isHomeOf(home, { ...HUB, host: 'other.example.com' }), false);
    assert.equal(isHomeOf(home, { ...HUB, id: 'C'.repeat(22) }), false);
  });

  it('takes one plain address for an email, and one plain line for the name of a browser', () => {
    for (const email of ['ana@example.com', "o'neil+tabrika@mail.example.com", 'élodie@example.fr'])
      assert.equal(goodEmail(email), true, email);
    for (const email of ['', '@', 'a@', '@b', 'a b@c', 'a@b@c', 'a@b‮', 'A@b.co', `${'a'.repeat(260)}@b.co`, 7, null])
      assert.equal(goodEmail(email), false, String(email));
    assert.equal(browserText('  Brave\n (p1)‮ '), 'Brave (p1)');
    assert.equal(browserText('​'), 'a browser');
    assert.equal([...browserText('\u{1f3e0}'.repeat(200))].length, 120);
  });
});
