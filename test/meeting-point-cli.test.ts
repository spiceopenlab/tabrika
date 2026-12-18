// `tabrika meeting-point`: the person's own meeting point, checked before it is saved.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { meetingPointCommand, NO_MEETING_POINT } from '../src/cli/meeting-point.ts';
import { meetingPointPath, savedMeetingPoint } from '../src/relay/config.ts';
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

function run(args: string[], at: () => MeetingPoint = () => new MemoryMeetingPoint(), relayRuns = true) {
  const home = mkdtempSync(join(tmpdir(), 'tabrika-meeting-point-'));
  homes.push(home);
  return again(home, args, at, relayRuns);
}

async function again(
  home: string,
  args: string[],
  at: () => MeetingPoint = () => new MemoryMeetingPoint(),
  relayRuns = true,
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

describe('tabrika meeting-point', () => {
  it('saves a host that answers as a meeting point, at mode 600, and tells the relay', async () => {
    const set = await run(['Tabrika.Example.com']);
    assert.equal(set.status, 0);
    assert.deepEqual(set.asked, ['tabrika.example.com'], 'checked first, lower-cased');
    assert.equal(savedMeetingPoint(set.home), 'tabrika.example.com');
    assert.equal(statSync(meetingPointPath(set.home)).mode & 0o777, 0o600);
    assert.equal(set.told, 1, 'every browser hears it now');
    assert.deepEqual(set.out, ['Remote pairings meet at tabrika.example.com.']);
    writeFileSync(meetingPointPath(set.home), 'old.example.com\n', { mode: 0o644 });
    await again(set.home, ['tabrika.example.com']);
    assert.equal(statSync(meetingPointPath(set.home)).mode & 0o777, 0o600, 'a file that was there is made private');
    assert.deepEqual((await again(set.home, [])).out, ['Remote pairings meet at tabrika.example.com.']);
  });

  it('saves nothing when the host does not answer, and keeps the address saved before', async () => {
    const before = await run(['old.example.com']);
    const wrong = await again(before.home, ['tabrika.example.com'], () => silent);
    assert.equal(wrong.status, 4);
    assert.deepEqual(wrong.err, ['tabrika.example.com does not answer as a Tabrika meeting point: fetch failed']);
    assert.equal(savedMeetingPoint(before.home), 'old.example.com');
    assert.equal(wrong.told, 0);
  });

  it('refuses what is not a host name, before asking anything', async () => {
    for (const arg of [
      'https://tabrika.example.com',
      'tabrika.example.com/pair',
      'tabrika.example.com:443',
      'localhost',
      '--on',
    ]) {
      const refused = await run([arg]);
      assert.equal(refused.status, 2, arg);
      assert.deepEqual(refused.asked, [], arg);
      assert.match(refused.err.join(''), /is not a host name/, arg);
      assert.equal(existsSync(meetingPointPath(refused.home)), false, arg);
    }
    assert.equal((await run(['a.example.com', 'b.example.com'])).status, 2, 'one host at a time');
  });

  it('turns remote pairing off, and says when Tabrika is not running', async () => {
    assert.deepEqual((await run([])).out, [NO_MEETING_POINT]);
    const set = await run(['tabrika.example.com']);
    const off = await again(set.home, ['--off'], undefined, false);
    assert.equal(off.status, 0);
    assert.equal(existsSync(meetingPointPath(set.home)), false);
    assert.equal(off.told, 1);
    assert.deepEqual(off.out, ['(Tabrika is not running: it takes the change when it starts.)', NO_MEETING_POINT]);
    assert.deepEqual((await again(set.home, [])).out, [NO_MEETING_POINT]);
  });
});
