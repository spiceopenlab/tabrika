// The registry values setup writes, through the real reg.exe of a Windows runner: the argument lists of
// src/platform/windows.ts, each pointed at a key of the test's own under HKCU\Software\TabrikaTest instead of the
// browsers' NativeMessagingHosts or the sign-in's Run key, written, read back with `reg query` and deleted. This proves
// the values' kinds, quotes, `%` and spaces reach the registry as the builders made them. Skipped on any other system.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { spawnOptions } from '../../src/platform/command.ts';
import { envValue } from '../../src/platform/system.ts';
import {
  NATIVE_HOST_BROWSERS,
  nativeHostKey,
  RUN_KEY,
  RUN_VALUE,
  regAddHostArgs,
  regAddRunArgs,
  regDeleteHostArgs,
  regDeleteRunArgs,
  regExe,
  runValue,
} from '../../src/platform/windows.ts';
import { HOST_NAME } from '../../src/setup/files.ts';

const onWindows = { skip: process.platform !== 'win32' };

/** The test's own key: every value written here lives under it, and it is deleted whole at the end. */
const TEST_KEY = 'HKCU\\Software\\TabrikaTest';

/** Runs reg.exe with no shell and no window: its exit code and what it printed. */
function reg(args: readonly string[]): { status: number | null; out: string } {
  const result = spawnSync(regExe(process.env), args, spawnOptions({ encoding: 'utf8', timeout: 20_000 }));
  return { status: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** The kind and the data of the one value `reg query` printed: a line of the name, the kind and the data, four
 * spaces between them. */
function queried(out: string): { kind: string; data: string } | undefined {
  for (const line of out.split(/\r?\n/)) {
    const match = /\s{4}(REG_[A-Z_]+)\s{4}(.*)$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) return { kind: match[1], data: match[2] };
  }
  return undefined;
}

/** `args` with its key, the second argument, moved from the real key it names to the test's own. */
function underTestKey(args: readonly string[], real: string, test: string): string[] {
  assert.equal(args[1], real, 'the builder names the real key');
  return args.with(1, test);
}

describe('the registry values setup writes, with the real reg.exe', onWindows, () => {
  const removeTestKey = (): void => void reg(['delete', TEST_KEY, '/f']);
  before(removeTestKey);
  after(removeTestKey);

  it("writes a browser's host value as a plain string, reads it back, and deletes it", () => {
    const [browser] = NATIVE_HOST_BROWSERS;
    // A manifest in a profile folder with a space and a `%`, which reg receives as one argument, untouched.
    const manifest = 'C:\\Users\\Ann Lee%b\\AppData\\Local\\Tabrika\\dev.tabrika.json';
    const key = `${TEST_KEY}\\NativeMessagingHosts\\${HOST_NAME}`;
    const added = reg(underTestKey(regAddHostArgs(browser, manifest), nativeHostKey(browser), key));
    assert.equal(added.status, 0, added.out);
    const read = reg(['query', key, '/ve']);
    assert.equal(read.status, 0, read.out);
    assert.deepEqual(queried(read.out), { kind: 'REG_SZ', data: manifest });
    const deleted = reg(underTestKey(regDeleteHostArgs(browser), nativeHostKey(browser), key));
    assert.equal(deleted.status, 0, deleted.out);
    assert.notEqual(reg(['query', key]).status, 0, 'the key is gone');
  });

  it('writes the sign-in start as an expandable string Windows takes, reads it back unexpanded, and deletes it', () => {
    const local = envValue(process.env, 'LOCALAPPDATA');
    assert.ok(local !== undefined, 'LOCALAPPDATA is set');
    const made = runValue(process.execPath, join(local, 'Tabrika', 'app', 'src', 'relay', 'start.ts'), process.env);
    assert.ok('value' in made, 'problem' in made ? made.problem : '');
    assert.match(made.value, /^".+\\node\.exe" "%LOCALAPPDATA%\\Tabrika\\app\\src\\relay\\start\.ts"$/);
    const key = `${TEST_KEY}\\Run`;
    const added = reg(underTestKey(regAddRunArgs(made.value), RUN_KEY, key));
    assert.equal(added.status, 0, added.out);
    const read = reg(['query', key, '/v', RUN_VALUE]);
    assert.equal(read.status, 0, read.out);
    assert.deepEqual(queried(read.out), { kind: 'REG_EXPAND_SZ', data: made.value });
    const deleted = reg(underTestKey(regDeleteRunArgs(), RUN_KEY, key));
    assert.equal(deleted.status, 0, deleted.out);
    assert.notEqual(reg(['query', key, '/v', RUN_VALUE]).status, 0, 'the value is gone');
  });
});
