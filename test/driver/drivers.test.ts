// Which program runs an agent's commands (src/cli/drivers.ts, AT16): agent-browser as before, with its session, the
// relay's address and the token in its environment; on a PC whose Smart App Control blocks it, Tabrika's own driver
// from that first command on, said in Tabrika's home so that agent-browser is not started again; and TABRIKA_DRIVER
// over both.
import assert from 'node:assert/strict';
import type { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ToolRun } from '../../installer/src/windows.ts';
import { type AgentBrowserParts, type Driver, driverFile, driverOf, useOwnDriver } from '../../src/cli/drivers.ts';

const CDP = 'ws://127.0.0.1:47321/devtools/browser/drv-1';
const HEADERS = { authorization: 'Bearer t' };
const SAC_ON: ToolRun = () => ({
  status: 0,
  stdout: '    VerifiedAndReputablePolicyState    REG_DWORD    0x1\r\n',
  stderr: '',
});
type Spawned = { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined };

/** agent-browser as a stand-in: what it was started with, and what it answers. */
function standIn(answer: (args: string[]) => Partial<ReturnType<typeof spawnSync>>) {
  const started: Spawned[] = [];
  const spawn: NonNullable<AgentBrowserParts['spawn']> = (file, args, options) => {
    started.push({ file, args, env: options.env as NodeJS.ProcessEnv | undefined });
    return { pid: 0, output: [], status: 0, signal: null, stdout: '', stderr: '', ...answer(args) } as ReturnType<
      typeof spawnSync
    >;
  };
  return { started, spawn };
}

/** The own driver as a stand-in: the commands it ran. */
function ownStandIn() {
  const ran: string[][] = [];
  const own = (): Driver => ({
    run: async (args) => {
      ran.push(args);
      return { status: 0, stdout: 'about:blank\n', stderr: '' };
    },
    isRunning: async () => ran.length > 0,
    begin: async () => {},
    end: async () => {},
  });
  return { ran, own };
}

describe('the driver of an agent', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'tabrika-drivers-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const fails = (code: number, message: string): never => {
    throw new Error(`failed ${code}: ${message}`);
  };

  it('switches to its own for good on a PC that blocks agent-browser, which starts once', async () => {
    const blocked = standIn(() => ({ status: 1, stderr: 'Error executing binary: spawn UNKNOWN\n' }));
    const own = ownStandIn();
    const choose = () =>
      driverOf({
        env: {},
        home,
        agent: 'drv-1',
        cdpUrl: CDP,
        headers: HEADERS,
        system: 'win32',
        own: own.own,
        agentBrowser: {
          find: () => ({ file: 'C:\\Program Files\\nodejs\\node.exe', prefix: ['C:\\npm\\agent-browser.js'] }),
          spawn: blocked.spawn,
          reg: SAC_ON,
          fail: fails,
        },
      });
    const driver = choose();
    for (let n = 0; n < 2; n++)
      assert.deepEqual(await driver.run(['get', 'url']), {
        status: 0,
        stdout: 'about:blank\n',
        stderr: '',
      });
    assert.equal(blocked.started.length, 1);
    assert.equal(readFileSync(driverFile(home), 'utf8').trim(), 'own');
    assert.deepEqual(own.ran, [
      ['get', 'url'],
      ['get', 'url'],
    ]);
    // the next command, in a new process, starts no agent-browser at all
    assert.equal(await choose().isRunning(), true);
    assert.equal(blocked.started.length, 1);
  });

  it('runs agent-browser with its session and the relay, the token in its environment alone', async () => {
    const plain = standIn(() => ({ stdout: 'about:blank\n' }));
    const driver = driverOf({
      env: { PATH: '/usr/bin' },
      home,
      agent: 'drv-1',
      cdpUrl: CDP,
      headers: HEADERS,
      system: 'darwin',
      own: () => assert.fail('the own driver is not chosen'),
      agentBrowser: { find: () => ({ file: 'agent-browser', prefix: [] }), spawn: plain.spawn, fail: fails },
    });
    assert.deepEqual(await driver.run(['get', 'url']), { status: 0, stdout: 'about:blank\n', stderr: '' });
    const [first] = plain.started;
    assert.equal(first?.file, 'agent-browser');
    assert.deepEqual(first?.args, ['--session', 'drv-1', '--cdp', CDP, 'get', 'url']);
    assert.equal(first?.env?.AGENT_BROWSER_CDP_HEADERS, JSON.stringify(HEADERS));
    assert.ok(!first.args.join(' ').includes('Bearer'));
  });

  it('is written for a computer whose agent-browser is blocked, for its person alone, and removed where it runs', () => {
    useOwnDriver(home, true);
    assert.equal(readFileSync(driverFile(home), 'utf8'), 'own\n');
    if (process.platform !== 'win32') assert.equal(statSync(driverFile(home)).mode & 0o777, 0o600);
    useOwnDriver(home, false);
    assert.ok(!existsSync(driverFile(home)), 'agent-browser again');
  });

  it('takes TABRIKA_DRIVER over the file, and the file over agent-browser', async () => {
    const plain = standIn(() => ({ stdout: 'ok\n' }));
    const own = ownStandIn();
    const parts = { find: () => ({ file: 'agent-browser', prefix: [] }), spawn: plain.spawn, fail: fails };
    const choice = { home, agent: 'drv-1', cdpUrl: CDP, headers: HEADERS, system: 'darwin' as const, own: own.own };
    useOwnDriver(home, true);
    await driverOf({ ...choice, env: {}, agentBrowser: parts }).run(['get', 'url']);
    assert.equal(own.ran.length, 1);
    await driverOf({ ...choice, env: { TABRIKA_DRIVER: 'agent-browser' }, agentBrowser: parts }).run(['get', 'url']);
    assert.equal(plain.started.length, 1);
    useOwnDriver(home, false);
    await driverOf({ ...choice, env: { TABRIKA_DRIVER: 'own' }, agentBrowser: parts }).run(['get', 'url']);
    assert.equal(own.ran.length, 2);
    writeFileSync(driverFile(home), 'something else\n');
    await driverOf({ ...choice, env: {}, agentBrowser: parts }).run(['get', 'url']);
    assert.equal(plain.started.length, 2);
  });

  it('fails as before where agent-browser is chosen and blocked', () => {
    const blocked = standIn(() => ({ status: 1, stderr: 'Error executing binary: spawn UNKNOWN\n' }));
    const driver = driverOf({
      env: { TABRIKA_DRIVER: 'agent-browser' },
      home,
      agent: 'drv-1',
      cdpUrl: CDP,
      headers: HEADERS,
      system: 'win32',
      agentBrowser: {
        find: () => ({ file: 'C:\\Program Files\\nodejs\\node.exe', prefix: ['C:\\npm\\agent-browser.js'] }),
        spawn: blocked.spawn,
        reg: SAC_ON,
        fail: fails,
      },
    });
    assert.throws(() => driver.run(['get', 'url']), /failed 5: .*Smart App Control blocks agent-browser/);
  });
});
