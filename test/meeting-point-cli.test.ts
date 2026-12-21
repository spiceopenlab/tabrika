// `tabrika meeting-point`: the person's own meeting points (hubs, on Tabrika's pages), checked before they are saved.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { Hub } from '../extension/src/protocol.ts';
import { MEETING_POINT_USAGE, meetingPointCommand, NO_MEETING_POINT } from '../src/cli/meeting-point.ts';
import { meetingPointPath } from '../src/relay/config.ts';
import { HUBS_MAX, hubsPath } from '../src/relay/hubs.ts';
import { type MeetingPoint, MeetingPointError } from '../src/relay/remote.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const homes: string[] = [];
after(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** A host that does not answer as a meeting point. */
const silent: MeetingPoint = Object.assign(new MemoryMeetingPoint(), {
  create: () => Promise.reject(new MeetingPointError(0, 'fetch failed')),
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-meeting-point-'));
  homes.push(home);
  return home;
}

const run = (args: string[], at?: () => MeetingPoint, relayRuns: boolean | 'old' = true) =>
  again(newHome(), args, at, relayRuns);

async function again(
  home: string,
  args: string[],
  at: () => MeetingPoint = () => new MemoryMeetingPoint(),
  relayRuns: boolean | 'old' = true,
) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  let told = 0;
  const status = await meetingPointCommand(args, {
    home,
    meetingPointAt: (host) => {
      asked.push(host);
      return at();
    },
    tell: async () => {
      told++;
      return relayRuns;
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { home, status, out, err, asked, told };
}

/** The hubs the file holds, as they stand on disk. */
const kept = (home: string): Hub[] =>
  existsSync(hubsPath(home)) ? (JSON.parse(readFileSync(hubsPath(home), 'utf8')) as { hubs: Hub[] }).hubs : [];
const shown = (home: string): string[] => kept(home).map(({ name, host }) => `${name} ${host}`);

describe('tabrika meeting-point', () => {
  it('saves nothing when the host does not answer, and keeps the address saved before', async () => {
    const before = await run(['old.example.com']);
    const wrong = await again(before.home, ['tabrika.example.com'], () => silent);
    assert.equal(wrong.status, 4);
    assert.deepEqual(wrong.err, ['tabrika.example.com does not answer as a Tabrika meeting point: fetch failed']);
    assert.deepEqual(shown(before.home), ['old.example.com old.example.com']);
    assert.equal(wrong.told, 0);
  });

  it('refuses what is not a host name, before asking anything', async () => {
    for (const arg of [
      'https://tabrika.example.com',
      'tabrika.example.com/pair',
      'tabrika.example.com:443',
      'tabrika.example.com..',
      'localhost',
      '--on',
    ]) {
      const refused = await run([arg]);
      assert.equal(refused.status, 2, arg);
      assert.deepEqual(refused.asked, [], arg);
      assert.match(refused.err.join(''), /is not a host name/, arg);
      assert.deepEqual(readdirSync(refused.home), [], arg);
    }
  });

  it('refuses arguments that are not its usage, and a name nobody could read, before asking anything', async () => {
    for (const args of [
      ['a.example.com', 'b.example.com'],
      ['--name', 'Work'],
      ['a.example.com', '--name'],
      ['--off', 'a.example.com', '--name', 'Work'],
      ['--off', '--off'],
      ['a.example.com', '--name', 'Work', '--name', 'Home'],
    ]) {
      const refused = await run(args);
      assert.equal(refused.status, 2, args.join(' '));
      assert.deepEqual(refused.err, [MEETING_POINT_USAGE]);
      assert.deepEqual([refused.asked, readdirSync(refused.home)], [[], []]);
    }
    for (const name of ['', '   ', '‮​', 'x'.repeat(41)]) {
      const refused = await run(['a.example.com', '--name', name]);
      assert.equal(refused.status, 2);
      assert.deepEqual(refused.err, ["tabrika: a meeting point's name has 1 to 40 characters"]);
      assert.deepEqual(refused.asked, []);
    }
  });

  it('saves a host that answers as a meeting point, at mode 600, and tells the relay', async () => {
    const set = await run(['Tabrika.Example.com']);
    assert.equal(set.status, 0);
    assert.deepEqual(set.asked, ['tabrika.example.com'], 'checked first, lower-cased');
    assert.deepEqual(shown(set.home), ['tabrika.example.com tabrika.example.com'], 'its host is its name');
    assert.equal(statSync(hubsPath(set.home)).mode & 0o777, 0o600);
    assert.equal(set.told, 1, 'every browser hears it now');
    assert.deepEqual(set.out, ['Remote pairings meet at tabrika.example.com.']);
    chmodSync(hubsPath(set.home), 0o644);
    await again(set.home, ['tabrika.example.com']);
    assert.equal(statSync(hubsPath(set.home)).mode & 0o777, 0o600, 'a file that was there is made private');
    assert.deepEqual((await again(set.home, [])).out, ['Remote pairings meet at tabrika.example.com.']);
    assert.deepEqual(readdirSync(set.home), ['hubs.json'], 'nothing else is left');
  });

  it('keeps one entry for a host however it is written, whose name alone the later one changes', async () => {
    const { home } = await run(['tabrika.example.com', '--name', 'Work']);
    const [first] = kept(home);
    for (const [arg, name, now] of [
      ['Tabrika.Example.com', 'Office', 'Office'],
      ['tabrika.example.com.', 'My‮  \toffice ', 'My office'],
      ['TABRIKA.EXAMPLE.COM.', undefined, 'My office'],
    ] as const) {
      const set = await again(home, [arg, ...(name === undefined ? [] : ['--name', name])]);
      assert.equal(set.status, 0);
      assert.deepEqual(set.asked, name === undefined ? ['tabrika.example.com'] : [], 'a new name asks no server');
      assert.deepEqual(kept(home), [{ ...first, name: now }], 'never a second entry');
    }
  });

  it('lists several with their names, and says a later one is off until it is switched on', async () => {
    const { home } = await run(['tabrika.example.com', '--name', 'Work']);
    const second = await again(home, ['--name', 'Personal', 'tabrika.example.net']);
    assert.equal(second.status, 0);
    assert.match(
      second.out.join('\n'),
      /^Remote pairings can also meet at tabrika\.example\.net \(Personal\)\. It is off/,
    );
    assert.deepEqual((await again(home, [])).out, ['Work\ttabrika.example.com', 'Personal\ttabrika.example.net']);
    assert.deepEqual(
      kept(home).map(({ everyProfile }) => everyProfile),
      [true, false],
    );
    assert.deepEqual((await again(home, ['tabrika.example.net', '--name', 'Home'])).out, [
      'Remote pairings meet at tabrika.example.net (Home).',
    ]);
  });

  it('removes the one named, and with several saved and none named removes nothing', async () => {
    const { home } = await run(['tabrika.example.com', '--name', 'Work']);
    await again(home, ['tabrika.example.net', '--name', 'Personal']);
    const both = ['Work\ttabrika.example.com', 'Personal\ttabrika.example.net'];
    const which = await again(home, ['--off']);
    assert.equal(which.status, 2);
    assert.deepEqual(which.err.slice(1), both, 'it lists them');
    assert.deepEqual([which.told, which.out, kept(home).length], [0, [], 2]);
    const wrong = await again(home, ['--off', 'other.example.com']);
    assert.equal(wrong.status, 2);
    assert.deepEqual(wrong.err, ['tabrika: other.example.com is not a saved meeting point', ...both]);
    assert.equal(kept(home).length, 2);
    const off = await again(home, ['--off', 'Tabrika.Example.com.']);
    assert.equal(off.status, 0);
    assert.equal(off.told, 1);
    assert.deepEqual(off.asked, [], 'the server is not asked, and stays');
    assert.deepEqual(off.out, [
      'Removed tabrika.example.com (Work): the pairings made through it end, and their tabs close.',
      'Remote pairings meet at tabrika.example.net.',
    ]);
    assert.deepEqual(shown(home), ['Personal tabrika.example.net']);
  });

  it('turns remote pairing off, and says when Tabrika is not running', async () => {
    assert.deepEqual((await run([])).out, [NO_MEETING_POINT]);
    assert.deepEqual((await run(['--off'])).out, [NO_MEETING_POINT]);
    const set = await run(['tabrika.example.com']);
    const off = await again(set.home, ['--off'], undefined, false);
    assert.equal(off.status, 0);
    assert.deepEqual(kept(set.home), []);
    assert.equal(off.told, 1);
    assert.deepEqual(off.out, ['(Tabrika is not running: it takes the change when it starts.)', NO_MEETING_POINT]);
    assert.deepEqual((await again(set.home, [])).out, [NO_MEETING_POINT]);
  });

  it('promises no end of a pairing that the running Tabrika, an older one, does not end yet', async () => {
    const { home } = await run(['tabrika.example.com', '--name', 'Work']);
    await again(home, ['tabrika.example.net', '--name', 'Personal']);
    const off = await again(home, ['--off', 'tabrika.example.com'], undefined, 'old');
    assert.equal(off.status, 0);
    assert.deepEqual(off.out, [
      '(An older Tabrika is running: it takes the change once it restarts. Run: tabrika update)',
      'Removed tabrika.example.com (Work).',
      'Remote pairings meet at tabrika.example.net.',
    ]);
  });

  it('gives a saved one a new name without asking its server, which may be down', async () => {
    const { home } = await run(['tabrika.example.com', '--name', 'Work']);
    const renamed = await again(home, ['tabrika.example.com', '--name', 'Office'], () => silent);
    assert.equal(renamed.status, 0);
    assert.deepEqual(renamed.asked, []);
    assert.deepEqual(shown(home), ['Office tabrika.example.com']);
  });

  it('keeps at most 20', async () => {
    const home = newHome();
    for (let at = 0; at < HUBS_MAX; at++) await again(home, [`h${at}.example.com`]);
    const over = await again(home, ['one-more.example.com']);
    assert.equal(over.status, 2);
    assert.deepEqual(over.err, ['tabrika: 20 meeting points are saved already: remove one first, with --off <host>']);
    assert.equal(over.told, 0);
    assert.equal(kept(home).length, HUBS_MAX);
    assert.equal((await again(home, ['h3.example.com', '--name', 'Three'])).status, 0, 'a saved one takes a new name');
  });

  it('moves the address saved before 0.20.0 in as it lists it', async () => {
    const home = newHome();
    writeFileSync(meetingPointPath(home), 'tabrika.example.com\n');
    assert.deepEqual((await again(home, [])).out, ['Remote pairings meet at tabrika.example.com.']);
    assert.deepEqual(shown(home), ['tabrika.example.com tabrika.example.com']);
    assert.equal(kept(home)[0]?.everyProfile, true);
    assert.equal(existsSync(meetingPointPath(home)), false);
    assert.equal((await again(home, ['--off'])).status, 0);
    assert.deepEqual((await again(home, [])).out, [NO_MEETING_POINT], 'it does not come back');
  });

  it('keeps a damaged list aside and says so, now and as long as it is there', async () => {
    const home = newHome();
    writeFileSync(hubsPath(home), '{"v":1,"hubs":[');
    const first = await again(home, []);
    assert.equal(first.status, 0);
    assert.deepEqual(first.out, [NO_MEETING_POINT]);
    const [aside = ''] = readdirSync(home);
    assert.match(aside, /^hubs\.json\.damaged-\d{4}-\d\d-\d\dT/, 'the time in its name');
    assert.equal(readFileSync(join(home, aside), 'utf8'), '{"v":1,"hubs":[', 'as it was');
    assert.equal(first.err.length, 1);
    assert.match(first.err[0] ?? '', /is damaged \(it is not JSON\), so no hub is read from it: it is kept as /);
    await again(home, ['tabrika.example.com']);
    const later = await again(home, []);
    assert.deepEqual(later.out, ['Remote pairings meet at tabrika.example.com.']);
    assert.deepEqual(later.err, [
      `tabrika: a damaged list of meeting points is kept as ${join(home, aside)}; delete it when done`,
    ]);
  });

  it('exits 1 and changes nothing when the list cannot be read', async () => {
    const home = newHome();
    mkdirSync(hubsPath(home));
    for (const args of [[], ['--off'], ['tabrika.example.com']]) {
      const failed = await again(home, args);
      assert.equal(failed.status, 1, args.join(' '));
      assert.equal(failed.told, 0);
      assert.deepEqual(failed.out, []);
    }
    assert.deepEqual(readdirSync(home), ['hubs.json'], 'no lock and no draft is left');
  });
});
