// The access list of Tabrika's folder, set and read back with the real icacls of a Windows runner: setup's own code
// sets it, `icacls /save` writes it, and the parser the relay and the host use reads it. This proves the SDDL format
// the parser assumes (UTF-16LE, with or without a byte order mark). The folder is a new one in the runner's profile,
// never its real Tabrika folder. Skipped on any other system.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  aclCheck,
  currentSid,
  folderProblem,
  readAcl,
  savedGrants,
  savedText,
  setAcl,
} from '../../src/platform/acl.ts';
import { spawnOptions } from '../../src/platform/command.ts';
import { system32 } from '../../src/platform/system.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** The well-known Users group, which every account on the computer belongs to. */
const USERS = 'S-1-5-32-545';

/** A new folder in the profile's own temp folder, where Tabrika's folder would sit: never the real one. */
function profileFolder(prefix: string): string {
  const temp = join(homedir(), 'AppData', 'Local', 'Temp');
  mkdirSync(temp, { recursive: true });
  return mkdtempSync(join(temp, prefix));
}

/** The list line of what `icacls /save` wrote: the second of its two lines. */
const listLine = (saved: Buffer): string =>
  savedText(saved)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')[1] ?? '';

/** How `icacls /save` wrote its file, said once in the run's log. */
const encodingOf = (saved: Buffer): string => {
  if (saved[0] === 0xff && saved[1] === 0xfe) return 'UTF-16LE with a byte order mark';
  return saved.includes(0) ? 'UTF-16LE without a byte order mark' : 'one byte per character';
};

describe("the access list of Tabrika's folder, with the real icacls", onWindows, () => {
  let folder = '';
  let sid = '';

  before(() => {
    folder = profileFolder('tabrika-acl-');
    const me = currentSid();
    assert.ok(me !== undefined, 'whoami gives the SID');
    sid = me;
  });

  after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  it("reads back what setup sets: the person and SYSTEM alone, and the relay's check passes", (t) => {
    const set = setAcl(folder, sid);
    const saved = readAcl(folder);
    assert.ok(saved !== undefined, 'icacls /save wrote the list');
    // Said before any check, so a run that fails shows what icacls wrote.
    t.diagnostic(`icacls /save wrote ${encodingOf(saved)}: ${listLine(saved)}`);
    assert.equal(set, undefined);
    assert.ok(saved.includes(0), 'UTF-16LE, as the parser reads it');
    const list = listLine(saved);
    assert.match(list, /^D:P/, 'protected: nothing inherited');
    // icacls writes the person by SID, or as LA when the person is this computer's built-in Administrator (a runner's
    // account may be).
    const person = [`;${sid.toUpperCase()})`, ';LA)'];
    assert.ok(
      person.some((entry) => list.toUpperCase().includes(entry)),
      `the person by SID or as LA in ${list}`,
    );
    assert.ok(list.includes(';SY)'), `SYSTEM in ${list}`);
    assert.deepEqual(savedGrants(saved, sid), { others: [] });
    assert.equal(aclCheck(folder, sid), undefined);
    assert.equal(folderProblem(folder, { sid, profile: homedir() }), undefined);
  });

  it('fails naming Users once icacls lets them read it, and setup takes them out again', () => {
    assert.equal(setAcl(folder, sid), undefined);
    const icacls = system32(process.env, 'icacls.exe');
    const granted = spawnSync(icacls, [folder, '/grant', `*${USERS}:(R)`], spawnOptions({ stdio: 'ignore' }));
    assert.equal(granted.status, 0, 'icacls granted Users');
    const problem = aclCheck(folder, sid);
    assert.match(problem ?? '', new RegExp(`lets ${USERS} \\(Users\\) in: run \`tabrika install <browser>\` again`));
    assert.equal(folderProblem(folder, { sid, profile: homedir() }), problem);
    // Setup run again: Users' entry is removed by its SID, and the check passes.
    assert.equal(setAcl(folder, sid), undefined);
    assert.equal(aclCheck(folder, sid), undefined);
  });

  it('gives a token file written outside the folder the same list, without what a folder passes on', () => {
    const outside = profileFolder('tabrika-token-');
    try {
      const token = join(outside, 'token');
      writeFileSync(token, `${'0'.repeat(64)}\n`);
      assert.equal(setAcl(token, sid, { kind: 'file' }), undefined);
      const saved = readAcl(token);
      assert.ok(saved !== undefined, 'icacls /save wrote the list');
      assert.match(listLine(saved), /^D:P/);
      assert.ok(!listLine(saved).includes('OICI'), `a file passes nothing on: ${listLine(saved)}`);
      assert.equal(aclCheck(token, sid), undefined);
    } finally {
      rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
});
