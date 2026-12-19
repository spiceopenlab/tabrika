// The agent's key file on a real Windows (src/cli/keys.ts): made with an access list that names the person and SYSTEM
// alone, read back with the real icacls; and a key file that Everyone can read is refused with exit 2. The folder is a
// new one in the runner's profile, standing for Tabrika's folder: never the real one. Skipped on any other system.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AGENT_KEY, KeyError, keyFingerprint, loadKey } from '../../src/cli/keys.ts';
import { othersWhoCanRead } from '../../src/cli/windows.ts';
import { spawnOptions } from '../../src/platform/command.ts';
import { system32 } from '../../src/platform/system.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** The well-known Everyone group. */
const EVERYONE = 'S-1-1-0';

describe("the agent's key file on Windows", onWindows, () => {
  let folder = '';
  const saved = process.env.TABRIKA_HOME;

  before(() => {
    const temp = join(homedir(), 'AppData', 'Local', 'Temp');
    mkdirSync(temp, { recursive: true });
    folder = mkdtempSync(join(temp, 'tabrika-keys-'));
    // the folder a key file's draft is made in: this test's, never the person's Tabrika folder
    process.env.TABRIKA_HOME = folder;
  });

  after(() => {
    if (saved === undefined) delete process.env.TABRIKA_HOME;
    else process.env.TABRIKA_HOME = saved;
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('is made with an access list that names only the person, and one Everyone can read gives exit 2', async () => {
    const key = loadKey(folder);
    const path = join(folder, AGENT_KEY);
    assert.deepEqual(key.ref, { file: path });
    assert.equal(othersWhoCanRead(path), undefined, 'the person and SYSTEM alone');
    assert.match(await keyFingerprint(loadKey(folder)), /^[A-Za-z0-9_-]{43}$/, 'it reads back as the same file');
    const granted = spawnSync(
      system32(process.env, 'icacls.exe'),
      [path, '/grant', `*${EVERYONE}:R`],
      spawnOptions({ encoding: 'utf8' }),
    );
    assert.equal(granted.status, 0, granted.stderr);
    assert.throws(
      () => loadKey(folder),
      (error: unknown) => error instanceof KeyError && error.code === 2 && /can be read by others/.test(error.message),
    );
  });
});
