// What the CLI says when agent-browser, which every command runs, is not here, does not start, or is blocked by Windows'
// Smart App Control (src/cli/agent-browser.ts): the truth, and what still works.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Ran } from '../installer/src/starts.ts';
import type { ToolRun } from '../installer/src/windows.ts';
import { atInstall, BLOCKED_COMMAND, BLOCKED_INSTALL, notStarted } from '../src/cli/agent-browser.ts';
import { scoped, withRelay } from './helpers.ts';

const SCRIPT = 'C:\\npm\\node_modules\\agent-browser\\bin\\agent-browser.js';
const COMMAND = { file: 'C:\\Program Files\\nodejs\\node.exe', prefix: [SCRIPT] };
const failing = (code: string, message: string): Ran => ({
  status: null,
  stdout: null,
  stderr: null,
  error: Object.assign(new Error(message), { code }),
});
const BLOCKED: Ran[] = [
  { status: 1, stdout: '', stderr: 'Error executing binary: spawn UNKNOWN\n' },
  failing('UNKNOWN', 'spawnSync agent-browser.exe UNKNOWN'),
];

/** A PC whose Smart App Control is in `state`, as reg.exe prints it. */
const pc = (state: number) => {
  const run: ToolRun = () => ({
    status: 0,
    stdout: `    VerifiedAndReputablePolicyState    REG_DWORD    0x${state}\r\n`,
    stderr: '',
  });
  return { system: 'win32', env: {}, run } as const;
};
const unasked = { env: {}, run: () => assert.fail('the registry is not asked') } as const;

describe('an agent-browser that does not run', () => {
  it('lets an install go on when Smart App Control blocks it, and says so in one line for a command', () => {
    for (const ran of BLOCKED) {
      assert.deepEqual(atInstall(ran, COMMAND, pc(1)), { blocked: true });
      assert.equal(notStarted(ran, COMMAND, pc(1)), BLOCKED_COMMAND);
    }
    for (const line of [BLOCKED_INSTALL, BLOCKED_COMMAND]) {
      assert.match(line, /Windows' Smart App Control blocks agent-browser, which its makers do not sign yet/);
      assert.match(line, /agents on this PC browse with Tabrika's own driver/i);
      assert.doesNotMatch(line, /cannot browse/);
      assert.ok(!line.includes('\n'));
      assert.doesNotMatch(line, /turn|disable|switch|unblock|administrator|antivirus|install /i);
    }
    // the install says the browser also serves agents elsewhere; a command says what keeps the own driver away
    assert.match(BLOCKED_INSTALL, /agents on another computer, by a remote link/);
    assert.match(BLOCKED_COMMAND, /^tabrika: .*TABRIKA_DRIVER=agent-browser/);
  });

  it('stops an install when it did not start for another reason: what it said, and how to install it again', () => {
    for (const state of [0, 2])
      for (const ran of BLOCKED) {
        const { blocked, problem = '' } = atInstall(ran, COMMAND, pc(state));
        assert.equal(blocked, false);
        assert.match(
          problem,
          /^agent-browser is installed \(C:\\npm\\.+agent-browser\.js\) and did not start: .*UNKNOWN/,
        );
        assert.match(problem, /UNKNOWN\. Install it again: npm\.cmd install --global agent-browser@latest$/);
        assert.doesNotMatch(problem, /not installed|Smart App Control/);
        assert.equal(notStarted(ran, COMMAND, pc(state)), `tabrika: ${problem}`);
      }
  });

  it('asks for it when it is not here, or too old, as before', () => {
    const absent = failing('ENOENT', 'spawnSync agent-browser ENOENT');
    const mac = { system: 'darwin', ...unasked } as const;
    const windows = { system: 'win32', ...unasked } as const;
    const plain = { file: 'agent-browser', prefix: [] };
    assert.equal(
      notStarted(absent, plain, mac),
      'tabrika: agent-browser is not installed: brew install agent-browser (or: npm install -g agent-browser)',
    );
    assert.equal(
      notStarted(absent, COMMAND, windows),
      'tabrika: agent-browser is not installed: npm.cmd install --global agent-browser',
    );
    const old = { status: 0, stdout: 'agent-browser 0.40.0\n', stderr: '' };
    assert.match(atInstall(old, COMMAND, windows).problem ?? '', /0\.40\.0 is older than/);
    assert.deepEqual(atInstall({ ...old, stdout: 'agent-browser 0.45.1\n' }, COMMAND, windows), { blocked: false });
  });

  it('is not a command it ran that failed, nor one that ran too long', () => {
    const windows = { system: 'win32', ...unasked } as const;
    assert.equal(notStarted({ status: 1, stdout: '', stderr: '✗ No element\n' }, COMMAND, windows), undefined);
    assert.equal(notStarted({ status: 0, stdout: 'ok\n', stderr: '' }, COMMAND, windows), undefined);
    assert.equal(
      notStarted(failing('ENOBUFS', 'spawnSync node ENOBUFS'), COMMAND, windows),
      'tabrika: cannot run agent-browser: spawnSync node ENOBUFS',
    );
  });
});

describe('a tabrika command whose agent-browser fails', () => {
  const posix = { skip: process.platform === 'win32' ? 'a stand-in on PATH is a shell script' : false };

  /** Runs `tabrika open` as a paired agent, against a relay of the test's own, with this script as agent-browser. */
  async function opening(script: string): Promise<{ code: unknown; stdout: string; stderr: string }> {
    const folder = mkdtempSync(join(tmpdir(), 'tabrika-browser-'));
    try {
      let result = { code: undefined as unknown, stdout: '', stderr: '' };
      await withRelay({}, async (ctx) => {
        const { link, token } = await scoped(ctx);
        const tokenFile = join(folder, 'pairing.json');
        const relay = `http://127.0.0.1:${ctx.relay.config.port}`;
        writeFileSync(tokenFile, JSON.stringify({ v: 1, relay, pairing: link.id, token, agent: 'my-agent' }), {
          mode: 0o600,
        });
        writeFileSync(join(folder, 'agent-browser'), `#!/bin/sh\n[ "$1" = session ] && exit 0\n${script}\n`, {
          mode: 0o755,
        });
        const env = {
          ...process.env,
          PATH: `${folder}:${process.env.PATH}`,
          TABRIKA_TOKEN_FILE: tokenFile,
          TABRIKA_HOME: join(folder, 'home'),
        };
        const cli = join(import.meta.dirname, '..', 'src', 'cli', 'main.ts');
        // async: the relay answers from this process, so a blocking spawn would starve it
        result = await new Promise((resolve) => {
          execFile(
            process.execPath,
            [cli, 'open', 'https://crm.example.com/'],
            { encoding: 'utf8', env, timeout: 20_000 },
            (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }),
          );
        });
      });
      return result;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  it('stops with one line, and 5, when it does not start', posix, async () => {
    const result = await opening("echo 'Error executing binary: spawn UNKNOWN' >&2\nexit 1");
    assert.equal(result.code, 5, result.stderr);
    assert.match(
      result.stderr,
      /^tabrika: agent-browser is installed and did not start: Error executing binary: spawn UNKNOWN\. Install .*\n$/,
    );
    assert.equal(result.stdout, '');
  });

  it("ends with agent-browser's own exit code when a page does not load, and says what it said", posix, async () => {
    const timedOut = 'Timed out after 25000ms waiting for the page to start navigating';
    for (const code of [1, 7]) {
      const failing = `case "$*" in *" open "*) echo '${timedOut}' >&2; exit ${code};; esac`;
      const result = await opening(failing);
      assert.equal(result.code, code, 'a script sees that the page did not load');
      assert.match(result.stderr, new RegExp(timedOut));
    }
    assert.equal((await opening('exit 0')).code, 0);
  });
});
