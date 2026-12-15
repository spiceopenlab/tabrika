import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { agentName } from '../src/cli/agent-name.ts';
import { extensionId, hostManifest, hostScript, launchAgent } from '../src/setup/files.ts';

describe('setup files', () => {
  it('gives the extension the id its key fixes, whoever loads it', () => {
    const { key } = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
    assert.equal(extensionId(key), 'kiccmdmdcjmpgmpephebbgcpliooogcp');
  });

  it('lets only the extension start the host', () => {
    const manifest = JSON.parse(hostManifest('/h/host', 'abc'));
    assert.deepEqual(manifest.allowed_origins, ['chrome-extension://abc/']);
    assert.equal(manifest.path, '/h/host');
  });

  it('quotes paths in the host script and the LaunchAgent', () => {
    assert.match(hostScript("/a b/it's/node", '/x/main.ts'), /exec '\/a b\/it'\\''s\/node' '\/x\/main.ts'/);
    assert.match(launchAgent({ node: '/n', entry: '/a&b', folder: '/f', log: '/l' }), /<string>\/a&amp;b<\/string>/);
  });
});

describe('agentName', () => {
  it('names the agent after TABRIKA_AGENT, else the Claude Code session, else the herdr pane, else the folder', () => {
    assert.equal(agentName({ TABRIKA_AGENT: 'sub 1', CLAUDE_CODE_SESSION_ID: 'abcdef1234' }, '/x'), 'tabrika-sub-1');
    assert.equal(agentName({ CLAUDE_CODE_SESSION_ID: 'abcdef1234' }, '/x'), 'tabrika-abcdef12');
    assert.match(agentName({ HERDR_PANE_ID: 'w1:p1' }, '/x'), /^tabrika-[0-9a-f]{8}$/);
    assert.notEqual(agentName({}, '/x'), agentName({}, '/y'));
    assert.equal(agentName({ TABRIKA_AGENT: 'x'.repeat(100) }, '/x').length, 64);
  });
});
