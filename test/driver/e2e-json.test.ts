// `--json`, `batch` and the MCP server's tools end to end, on the rig's real Chrome behind the real relay, run as an
// agent runs `tabrika` (TABRIKA_DRIVER=own): each command's answer as one line of JSON, an error's and a missing
// connection's too; several commands in one, from the words or from stdin; and `browser_open`, `browser_snapshot` and
// `browser_click` through the driver (AT19). The shapes themselves are held to agent-browser's goldens in e2e.test.ts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { COMMANDS } from '../../src/driver/commands.ts';
import { Rig, withChrome } from './rig.ts';

const SRC = join(import.meta.dirname, '..', '..', 'src');

describe('answers as JSON, and several commands in one', withChrome, () => {
  let rig: Rig;
  let origin: string;
  before(async () => {
    rig = await Rig.start({ relay: { localHoldMs: 200, localAskMs: 60_000 } });
    origin = rig.fixtures.url('');
  });
  after(() => rig?.stop());

  it('gives one line of JSON for every command the driver has, whatever words it was given', async () => {
    const agent = 'drv-json';
    assert.equal((await rig.cli(['open', `${origin}/form`], agent)).code, 0);
    // help is text always, close and done end the session, batch has a list of its own, and `tabrika key` is the
    // command line's own
    const others = ['help', 'close', 'done', 'batch', 'key'];
    const names = Object.keys(COMMANDS).filter((name) => !others.includes(name));
    assert.ok(names.length > 30);
    for (const name of names) {
      const { code, stdout, stderr } = await rig.cli([...name.split(' '), '--json'], agent);
      assert.equal(stderr, '', name);
      assert.match(stdout, /^\{.*\}\n$/, name);
      const answer = JSON.parse(stdout) as { success: boolean; data?: unknown; error?: unknown };
      assert.equal(answer.success, code === 0, name);
      if (code === 0) assert.equal(typeof answer.data, 'object', name);
      else assert.equal(typeof answer.error, 'string', name);
    }
  });

  it('says as JSON what the commands on files, input and the page did', async () => {
    const agent = 'drv-data';
    const data = async (...args: string[]) => {
      const { code, stdout, stderr } = await rig.cli([...args, '--json'], agent);
      assert.deepEqual([code, stderr], [0, ''], args.join(' '));
      return (JSON.parse(stdout) as { data: Record<string, unknown> }).data;
    };
    await data('open', `${origin}/drag`);
    await data('snapshot');
    await data('eval', "document.querySelector('#zone').textContent = 'Changed'; 1");
    const { changed, diff } = await data('diff', 'snapshot');
    assert.equal(changed, true);
    assert.match(String(diff), /^\+- button "Changed"$/m);
    assert.deepEqual(await data('drag', '#knob', '#slot'), { dragged: true, source: '#knob', target: '#slot' });
    const file = join(rig.home, 'page.pdf');
    assert.deepEqual(await data('pdf', file), { path: file });
    assert.equal(readFileSync(file).subarray(0, 5).toString('latin1'), '%PDF-');
    assert.equal((await data('session', 'info')).session, `tabrika-${agent}`);
  });

  it('runs a batch, from its words and from stdin, and fails when one of them did', async () => {
    const agent = 'drv-batch';
    const ran = await rig.cli(['batch', `open ${origin}/form`, 'get title', 'get text #nope', 'get url'], agent);
    assert.equal(ran.code, 1);
    assert.equal(ran.stdout, `✓ Sign up\n  ${origin}/form\n\nSign up\n\n\n${origin}/form\n`);
    assert.match(ran.stderr, /^✗ Element not found: #nope/);
    const list = JSON.stringify([
      ['get', 'title'],
      ['eval', '1 + 1'],
    ]);
    const answers = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', join(SRC, 'cli', 'main.ts'), 'batch', '--json'],
        { cwd: rig.home, env: rig.env(agent), stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
      );
      let out = '';
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', () => resolve(out));
      child.stdin.end(list);
    });
    assert.deepEqual(
      (JSON.parse(answers) as { command: string[]; result: unknown }[]).map(({ command, result }) => [command, result]),
      [
        [['get', 'title'], { title: 'Sign up' }],
        [['eval', '1 + 1'], { origin: `${origin}/form`, result: 2 }],
      ],
    );
  });

  it("runs the MCP server's tools: a page opened, read and clicked in (AT19)", async () => {
    const env = Object.fromEntries(
      Object.entries(rig.env('drv-mcp')).filter((each): each is [string, string] => each[1] !== undefined),
    );
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['--disable-warning=ExperimentalWarning', join(SRC, 'mcp', 'main.ts')],
        env,
        cwd: rig.home,
        stderr: 'ignore',
      }),
    );
    try {
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
        const text = result.content.find((part) => part.type === 'text');
        const said = text?.type === 'text' ? text.text : '';
        assert.notEqual(result.isError, true, `${name}: ${said}`);
        return { said, result };
      };
      assert.match((await call('browser_open', { url: `${origin}/locate` })).said, /✓ Locate/);
      const { said: page } = await call('browser_snapshot');
      const ref = /button "Send" \[ref=(e\d+)\]/.exec(page)?.[1];
      assert.ok(ref !== undefined, page);
      await call('browser_click', { target: `@${ref}` });
      assert.match((await call('browser_eval', { script: 'document.title' })).said, /"sent"/);
      await call('browser_set', { device: 'iPhone 16' });
      await call('browser_fill', { target: '#email', text: 'ana@example.com' });
      await call('browser_logs', { kind: 'network', filter: 'locate' });
      const { result } = await call('browser_screenshot');
      assert.ok(result.content.some((part) => part.type === 'image'));
      await call('browser_run', { args: ['find', 'text', 'Beta', 'text', '--json'] });
      await call('browser_done');
    } finally {
      await client.close();
    }
  });
});
