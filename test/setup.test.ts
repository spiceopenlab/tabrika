import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { agentName } from '../src/cli/agent-name.ts';
import { extensionId, hostManifest, hostScript, launchAgent } from '../src/setup/files.ts';
import { installedParts, leftToPerson, removeParts, stateProblem } from '../src/setup/uninstall.ts';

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

describe('tabrika uninstall', () => {
  /** A home folder with Tabrika installed from `<home>/.tabrika/app`, and things of other programs' and the person's. */
  function mac(): { user: string; state: string; root: string; library: string } {
    const user = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-uninstall-')));
    const state = join(user, '.tabrika');
    const root = join(state, 'app');
    const library = join(user, 'Library');
    mkdirSync(join(root, 'src/cli'), { recursive: true });
    mkdirSync(join(root, 'src/mcp'), { recursive: true });
    mkdirSync(join(root, 'skills/tabrika'), { recursive: true });
    writeFileSync(join(root, 'src/cli/main.ts'), '');
    writeFileSync(join(state, 'token'), 'secret');
    writeFileSync(join(state, 'memory.json'), '{}');
    mkdirSync(join(state, 'agents'));
    writeFileSync(join(state, 'notes.txt'), "the person's own file");
    mkdirSync(join(library, 'LaunchAgents'), { recursive: true });
    writeFileSync(join(library, 'LaunchAgents/dev.tabrika.relay.plist'), '<plist/>');
    const chrome = join(library, 'Application Support/Google/Chrome/NativeMessagingHosts');
    const brave = join(library, 'Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts');
    mkdirSync(chrome, { recursive: true });
    mkdirSync(brave, { recursive: true });
    writeFileSync(join(chrome, 'dev.tabrika.json'), JSON.stringify({ name: 'dev.tabrika' }));
    writeFileSync(join(brave, 'dev.tabrika.json'), JSON.stringify({ name: 'someone.else' }));
    mkdirSync(join(user, '.local/bin'), { recursive: true });
    symlinkSync(join(root, 'src/cli/main.ts'), join(user, '.local/bin/tabrika'));
    mkdirSync(join(user, '.claude/skills'), { recursive: true });
    symlinkSync(join(root, 'skills/tabrika'), join(user, '.claude/skills/tabrika'));
    mkdirSync(join(user, '.codex/skills/tabrika'), { recursive: true }); // a folder of the person's own
    mkdirSync(join(user, 'other/skills/tabrika'), { recursive: true });
    mkdirSync(join(user, '.agents/skills'), { recursive: true });
    symlinkSync(join(user, 'other/skills/tabrika'), join(user, '.agents/skills/tabrika')); // another project's
    mkdirSync(join(library, 'Logs'), { recursive: true });
    writeFileSync(join(library, 'Logs/tabrika-relay.log'), '');
    return { user, state, root, library };
  }

  it("finds only Tabrika's own files and links, and keeps the code folder and everything else", () => {
    const { user, state, root, library } = mac();
    try {
      const parts = installedParts({ user, state, root });
      assert.deepEqual(parts.map(({ path }) => relative(user, path)).sort(), [
        '.claude/skills/tabrika',
        '.local/bin/tabrika',
        '.tabrika/agents',
        '.tabrika/memory.json',
        '.tabrika/token',
        'Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.tabrika.json',
        'Library/LaunchAgents/dev.tabrika.relay.plist',
        'Library/Logs/tabrika-relay.log',
      ]);
      const ran: string[] = [];
      const { done, failed } = removeParts(parts, { uid: 501, state, root }, (command, args) => {
        ran.push([command, ...args].join(' '));
        if (command === 'claude' && args[1] === 'get')
          return { ok: true, out: `tabrika: node ${root}/src/mcp/main.ts` };
        if (command === 'codex' && args[1] === 'get') return { ok: true, out: 'tabrika: npx some-other-server' };
        return { ok: true, out: '' };
      });
      assert.equal(ran[0], 'launchctl bootout gui/501/dev.tabrika.relay');
      assert.ok(ran.includes('claude mcp remove --scope user tabrika'));
      assert.ok(!ran.includes('codex mcp remove tabrika'), "another program's server named tabrika stays");
      assert.ok(done.includes('removed the tabrika MCP server from Claude Code'));
      assert.deepEqual(failed, []);
      assert.deepEqual(installedParts({ user, state, root }), []);
      assert.ok(existsSync(join(root, 'src/cli/main.ts')), 'the code folder stays');
      assert.ok(existsSync(join(state, 'notes.txt')), "the person's file in the state folder stays");
      assert.ok(existsSync(join(library, 'Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts')));
      assert.ok(existsSync(join(user, '.codex/skills/tabrika')), "the person's own folder stays");
      assert.ok(lstatSync(join(user, '.agents/skills/tabrika')).isSymbolicLink(), "another project's link stays");
      assert.match(leftToPerson(root).join('\n'), /click Remove on Tabrika's card/);
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('keeps the relay job when the relay cannot be stopped, and says so', () => {
    const { user, state, root, library } = mac();
    try {
      const { failed } = removeParts(
        installedParts({ user, state, root }),
        { uid: 501, state, root },
        (_command, args) => ({
          ok: args[0] === 'print', // loaded, and bootout fails
          out: '',
        }),
      );
      assert.match(failed.join('\n'), /could not stop the relay/);
      assert.ok(existsSync(join(library, 'LaunchAgents/dev.tabrika.relay.plist')));
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });

  it('leaves a state folder that is the home folder, holds it, is the code folder, or reaches it by a link', () => {
    const { user, state, root } = mac();
    try {
      writeFileSync(join(user, 'token'), "the person's own file named token");
      for (const odd of [user, dirname(user), root]) {
        assert.ok(stateProblem({ user, state: odd, root }) !== undefined, odd);
        assert.ok(!installedParts({ user, state: odd, root }).some(({ path }) => dirname(path) === odd), odd);
      }
      // a state folder reached through a link keeps the code folder inside it
      const linked = join(user, 'linked-state');
      symlinkSync(state, linked);
      const parts = installedParts({ user, state: linked, root }).map(({ path }) => relative(linked, path));
      assert.ok(parts.includes('token') && !parts.some((path) => path.startsWith('app')));
    } finally {
      rmSync(user, { recursive: true, force: true });
    }
  });
});
