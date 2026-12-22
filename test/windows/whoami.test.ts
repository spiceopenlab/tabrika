// Who runs this, read from the real whoami of a Windows runner: the person's SID and the integrity level, the two
// readers the relay and setup ask before they run. The runner's account is an administrator with UAC off, so it reads
// as elevated: that proves the level parser against whoami's own output. Skipped on any other system.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  currentSid,
  ELEVATED,
  elevationRefusal,
  HIGH_INTEGRITY,
  isElevated,
  parseIntegrity,
  WHOAMI_GROUPS,
  WHOAMI_USER,
  whoamiReader,
} from '../../src/platform/acl.ts';

const onWindows = { skip: process.platform !== 'win32' };

describe("whoami on Windows: the person's SID and whether this runs as administrator", onWindows, () => {
  it("gives the account's own SID, from one CSV line", (t) => {
    const printed = whoamiReader()(WHOAMI_USER);
    assert.ok(printed !== undefined, 'whoami /user ran');
    const sid = currentSid();
    assert.ok(sid !== undefined, `a SID in: ${printed.trim()}`);
    assert.match(sid, /^S-1-5-21-\d+-\d+-\d+-\d+$/);
    // The account's number in its domain: 500 is the built-in Administrator, which an access list may name as `LA`.
    t.diagnostic(`the runner's account is RID ${sid.split('-').at(-1)}`);
  });

  it('reads the runner as elevated, as a window run as administrator is', () => {
    const printed = whoamiReader()(WHOAMI_GROUPS);
    assert.ok(printed !== undefined, 'whoami /groups ran');
    const level = parseIntegrity(printed);
    assert.ok(level !== undefined && level >= HIGH_INTEGRITY, `the mandatory label's level: ${level}`);
    assert.equal(isElevated(whoamiReader()), true);
    assert.equal(elevationRefusal('win32'), ELEVATED);
  });
});
