import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { askerOf, FILES } from '../src/cli/asker.ts';
import { cliEnvironment, createServer, DOWNLOADS, type Result } from '../src/mcp/server.ts';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** A server on a fake `run` that answers `result` and records each command, with a client linked to it in memory. */
async function connect(result: Result = { status: 0, stdout: 'ok\n', stderr: '' }, name = 'test') {
  const calls: string[][] = [];
  const clients: (string | undefined)[] = [];
  const read: string[] = [];
  const removed: string[] = [];
  const server = createServer({
    run: async (args, client) => {
      calls.push(args);
      clients.push(client);
      return result;
    },
    readFile: async (path) => {
      read.push(path);
      return PNG;
    },
    removeFile: async (path) => {
      removed.push(path);
    },
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { client, calls, clients, read, removed, call, close: () => client.close() };
}

function textOf(result: CallToolResult): string {
  const block = result.content.find((part) => part.type === 'text');
  return block?.type === 'text' ? block.text : '';
}

describe('mcp tools', () => {
  it('gives the word of a closed tab beside the answer, and nothing else a command says there', async () => {
    const line = 'tabrika: one of your tabs was closed in the browser, perhaps by the person. `tabrika tab list` shows';
    const text = (value: string) => ({ type: 'text', text: value });
    const { call, close } = await connect({ status: 0, stdout: 'ok\n', stderr: `another line\n${line}\n` });
    assert.deepEqual((await call('browser_run', { args: ['get', 'url'] })).content, [text('ok\n'), text(line)]);
    assert.deepEqual((await call('browser_screenshot')).content.slice(1), [text('ok\n'), text(line)]);
    await close();
    const other = await connect({ status: 0, stdout: 'ok\n', stderr: 'another line\n' });
    assert.deepEqual((await other.call('browser_run', { args: ['get', 'url'] })).content, [text('ok\n')]);
    await other.close();
  });

  it('lists the sixteen tools', async () => {
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    assert.equal(tools.length, 16);
    assert.ok(tools.every(({ name, description }) => name.startsWith('browser_') && (description ?? '').length > 0));
    await close();
  });

  const cases: [string, Record<string, unknown>, string[]][] = [
    ['browser_open', { url: 'https://example.com' }, ['open', 'https://example.com']],
    ['browser_open', { url: 'about:blank#top' }, ['open', 'about:blank#top']],
    ['browser_run', { args: ['tab', 'new', 'about:blank?x'] }, ['tab', 'new', 'about:blank?x']],
    ['browser_snapshot', {}, ['snapshot', '-i']],
    ['browser_snapshot', { interactive: false }, ['snapshot']],
    ['browser_snapshot', { interactive: false, selector: '#main' }, ['snapshot', '-s', '#main']],
    ['browser_click', { target: '@e12' }, ['click', '@e12']],
    ['browser_fill', { target: '@e3', text: '-5' }, ['fill', '@e3', '--', '-5']],
    ['browser_type', { target: '#q', text: 'hello' }, ['type', '#q', '--', 'hello']],
    ['browser_press', { key: 'Enter' }, ['press', 'Enter']],
    ['browser_select', { target: '@e7', values: ['a', 'b'] }, ['select', '@e7', '--', 'a', 'b']],
    ['browser_eval', { script: 'document.title' }, ['eval', '-b', Buffer.from('document.title').toString('base64')]],
    ['browser_wait', { ms: 500 }, ['wait', '500']],
    ['browser_wait', { selector: '@e5' }, ['wait', '@e5']],
    ['browser_wait', { text: 'Saved' }, ['wait', '--text', 'Saved']],
    ['browser_tabs', { action: 'list' }, ['tab', 'list']],
    ['browser_tabs', { action: 'new', url: 'https://example.com' }, ['tab', 'new', 'https://example.com']],
    ['browser_tabs', { action: 'switch', index: 2 }, ['tab', 't2']],
    ['browser_tabs', { action: 'close' }, ['tab', 'close']],
    ['browser_tabs', { action: 'close', index: 3 }, ['tab', 'close', 't3']],
    ['browser_set', { device: 'iPhone 16' }, ['set', 'device', 'iPhone 16']],
    ['browser_set', { viewport: { width: 1440, height: 900 } }, ['set', 'viewport', '1440', '900']],
    ['browser_set', { media: 'dark' }, ['set', 'media', 'dark']],
    ['browser_logs', { kind: 'console' }, ['console']],
    ['browser_logs', { kind: 'errors' }, ['errors']],
    ['browser_logs', { kind: 'network' }, ['network', 'requests']],
    ['browser_logs', { kind: 'network', filter: 'api' }, ['network', 'requests', '--filter', 'api']],
    ['browser_done', {}, ['done']],
    ['browser_run', { args: ['get', 'title'] }, ['get', 'title']],
    ['browser_run', { args: ['keyboard', 'type', 'Note: hi'] }, ['keyboard', 'type', 'Note: hi']],
    ['browser_run', { args: ['snapshot', '-i', '-d', '3'] }, ['snapshot', '-i', '-d', '3']],
    ['browser_run', { args: ['wait', '#x', '--state', 'visible'] }, ['wait', '#x', '--state', 'visible']],
    ['browser_run', { args: ['mouse', 'wheel', '-100'] }, ['mouse', 'wheel', '-100']],
    ['browser_run', { args: ['fill', '#n', '--', '-5 apples'] }, ['fill', '#n', '--', '-5 apples']],
    [
      'browser_run',
      { args: ['read', 'https://example.com', '--outline'] },
      ['read', 'https://example.com', '--outline'],
    ],
    [
      'browser_run',
      { args: ['read', '--timeout', '5000', 'https://a.example'] },
      ['read', '--timeout', '5000', 'https://a.example'],
    ],
    ['browser_run', { args: ['read', '--filter', 'auth'] }, ['read', '--filter', 'auth']],
    [
      'browser_run',
      { args: ['tab', 'new', '--label', 'docs', 'https://a.example'] },
      ['tab', 'new', '--label', 'docs', 'https://a.example'],
    ],
    ['browser_run', { args: ['wait', '--text', '-5%'] }, ['wait', '--text', '-5%']],
  ];
  for (const [name, args, expected] of cases) {
    it(`${name} ${JSON.stringify(args)} runs ${expected.join(' ')}`, async () => {
      const { calls, call, close } = await connect();
      const result = await call(name, args);
      assert.deepEqual(calls, [expected]);
      assert.equal(result.isError, undefined);
      assert.equal(textOf(result), 'ok\n');
      await close();
    });
  }

  it('returns stderr as an error when the command fails', async () => {
    const { call, close } = await connect({ status: 1, stdout: '', stderr: 'Unknown ref @e9\n' });
    const result = await call('browser_click', { target: '@e9' });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'Unknown ref @e9');
    await close();
  });

  const refusals: [string, Record<string, unknown>][] = [
    ['browser_wait', {}],
    ['browser_wait', { ms: 1, text: 'x' }],
    ['browser_set', { device: 'iPhone 16', media: 'dark' }],
    ['browser_tabs', { action: 'switch' }],
    ['browser_logs', { kind: 'console', filter: 'x' }],
    ['browser_run', { args: ['--session', 'other', 'tab', 'list'] }],
    ['browser_run', { args: ['tab', 'list', '--allow-file-access'] }],
    ['browser_run', { args: ['tab', 'new', 'file:///etc/hosts'] }],
    ['browser_run', { args: ['upload', '@e1', '/etc/hosts'] }],
    ['browser_run', { args: ['state', 'save', 'x.json'] }],
    ['browser_run', { args: ['cookies'] }],
    ['browser_run', { args: ['pdf', '/tmp/x.pdf'] }],
    ['browser_open', { url: 'file:///etc/hosts' }],
    ['browser_open', { url: 'chrome://settings' }],
    ['browser_open', { url: 'about:srcdoc' }],
    ['browser_tabs', { action: 'new', url: 'javascript:alert(1)' }],
    ['browser_click', { target: '--headed' }],
    // a link opened as it is, outside the address check, would show a file of the Mac
    ['browser_run', { args: ['click', '@e5', '--new-tab'] }],
    // a download saved where the page's bytes become a startup file
    ['browser_run', { args: ['wait', '--download', '/Users/someone/.zshenv'] }],
    ['browser_run', { args: ['tab', 'new', '--pin-tab', 'https://example.com'] }],
    ['browser_run', { args: ['get', 'title', '-p', 'x'] }],
    ['browser_run', { args: ['get', 'title', '--headers={"x":"y"}'] }],
    ['browser_run', { args: ['fill', '#x', '--', '--session'] }],
    ['browser_run', { args: ['read', 'ftp://example.com/x'] }],
    ['browser_run', { args: ['tab', 'new', 'mailto:someone@example.com'] }],
    ['browser_snapshot', { selector: '--auto-connect' }],
    ['browser_wait', { text: '--auto-connect' }],
    ['browser_logs', { kind: 'network', filter: '--session' }],
    // a flag's value is never taken for the address, nor the address for a flag's value
    ['browser_run', { args: ['tab', 'new', '--label', 'https://a.example', 'fi\nle:///etc/passwd'] }],
    ['browser_run', { args: ['read', '--timeout', '5000', 'file:///etc/passwd'] }],
    ['browser_run', { args: ['wait', '--text', '--session'] }],
  ];
  for (const [name, args] of refusals) {
    it(`${name} ${JSON.stringify(args)} is refused without running anything`, async () => {
      const { calls, call, close } = await connect();
      const result = await call(name, args);
      assert.equal(result.isError, true);
      assert.deepEqual(calls, []);
      await close();
    });
  }

  it('browser_download copies into a new folder of its own, never a path the client gives', async () => {
    const { calls, call, close } = await connect();
    await call('browser_download', { target: '#export', path: '/Users/someone/.zshrc' });
    await call('browser_download', { target: '#export' });
    assert.equal(calls.length, 2);
    for (const [command, target, folder] of calls) {
      assert.equal(command, 'download');
      assert.equal(target, '#export');
      assert.ok(folder?.startsWith(`${DOWNLOADS}/`) && folder.endsWith('/'), folder);
    }
    assert.notEqual(calls[0]?.[2], calls[1]?.[2]);
    await close();
  });

  it('browser_screenshot returns the picture and the legend, then deletes the file', async () => {
    const { calls, read, removed, call, close } = await connect({
      status: 0,
      stdout: '[1] @e1 button "Go"\n',
      stderr: '',
    });
    const result = await call('browser_screenshot', { full: true, annotate: true });
    const [args] = calls;
    const path = args?.at(-1) ?? '';
    assert.deepEqual(args, ['screenshot', '--full', '--annotate', path]);
    assert.match(path, /tabrika-mcp-.*\.png$/);
    assert.deepEqual(read, [path]);
    assert.deepEqual(removed, [path]);
    assert.deepEqual(result.content[0], { type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' });
    assert.equal(textOf(result), '[1] @e1 button "Go"\n');
    await close();
  });

  it('browser_screenshot reports a failed capture and still deletes the file', async () => {
    const { calls, read, removed, call, close } = await connect({ status: 1, stdout: '', stderr: 'no page\n' });
    const result = await call('browser_screenshot');
    assert.deepEqual(calls[0]?.slice(0, 1), ['screenshot']);
    assert.equal(calls[0]?.length, 2);
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'no page');
    assert.deepEqual(read, []);
    assert.equal(removed.length, 1);
    await close();
  });
});

describe("the MCP server's commands", () => {
  it('run as its own agent, on the web only, with its own tabs and none of the person agent-browser settings', () => {
    const env = cliEnvironment(
      {
        HOME: '/Users/someone',
        TABRIKA_TABS: 'all',
        TABRIKA_AGENT: 'other',
        AGENT_BROWSER_CDP: 'ws://x',
        PATH: '/bin',
      },
      'mcp-abc123',
    );
    assert.equal(env.TABRIKA_AGENT, 'mcp-abc123');
    assert.equal(env.TABRIKA_TABS, '');
    assert.equal(env.TABRIKA_WEB_ONLY, '1');
    assert.equal(env.AGENT_BROWSER_CDP, undefined);
    assert.equal(env.PATH, '/bin');
  });

  it('are told the name their client gave, the ones of a picture and a download too', async () => {
    const { clients, call, close } = await connect(undefined, 'claude-code');
    for (const [tool, args] of [
      ['browser_snapshot', {}],
      ['browser_screenshot', {}],
      ['browser_download', { target: '@e1' }],
    ] as const)
      await call(tool, args);
    assert.deepEqual(clients, ['claude-code', 'claude-code', 'claude-code']);
    await close();
  });

  it('count as the tool their client says it is, never as the one whose shell started the server', () => {
    const inherited = { CLAUDECODE: '1', PATH: '/bin' };
    // a disk with no repository on it: which tool it is, is the question
    const id = (path: string) => ({ disk: 'one', id: path });
    const files = { ...FILES, id, real: (path: string) => path, kind: () => undefined };
    const place = { system: 'darwin' as const, cwd: '/w/app', homes: ['/Users/someone'], temps: [], files };
    const toolOf = (env: NodeJS.ProcessEnv) => askerOf(env, place)?.tool;
    assert.equal(toolOf(inherited), 'Claude Code', 'in a shell of its own');
    assert.equal(toolOf(cliEnvironment(inherited, 'mcp-1', 'claude-code')), 'Claude Code');
    assert.equal(toolOf(cliEnvironment(inherited, 'mcp-1', 'codex-mcp-client')), 'Codex');
    assert.equal(toolOf(cliEnvironment({ CODEX_THREAD_ID: 't', ...inherited }, 'mcp-1', 'claude-code')), 'Claude Code');
    for (const client of ['some-editor', '', undefined, 'constructor'])
      assert.equal(toolOf(cliEnvironment(inherited, 'mcp-1', client)), undefined, `${client}`);
    assert.equal(cliEnvironment({ ClaudeCode: '1' }, 'mcp-1').ClaudeCode, undefined, 'one name in any letter case');
  });
});
