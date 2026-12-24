// Help, and the skill the command prints (src/cli/help.ts): asked of any command, it says what it takes and changes
// nothing on the computer, runs nothing and reaches no one. Each run here has a home of its own, and Node keeps it from
// writing outside that folder, starting a program or opening a connection, so that a command that ran instead of
// saying its usage would fail here and never touch the computer's own Tabrika.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { helpFor, OWN_COMMANDS } from '../src/cli/help.ts';
import { NEXT_USAGE, TYPED_USAGE } from '../src/cli/pair-steps.ts';
import { AUTH, call, scoped, TOKEN, withRelay } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..');
const CLI = join(ROOT, 'src', 'cli', 'main.ts');
const SKILL = join(ROOT, 'skills', 'tabrika');

/** Ends a run that opens any connection, with a status of its own. */
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(
  'import net from "node:net"; net.Socket.prototype.connect = () => process.exit(99);',
)}`;

const top = realpathSync(mkdtempSync(join(tmpdir(), 'tabrika-help-')));
after(() => rmSync(top, { recursive: true, force: true }));

/** A new home folder with nothing in it. */
const emptyHome = (): string => mkdtempSync(join(top, 'home-'));

interface Ran {
  code: unknown;
  stdout: Buffer;
  stderr: string;
}

/** This process's environment, with nothing in it that sets Tabrika, agent-browser or Node. */
const plainEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(TABRIKA_|AGENT_BROWSER_|NODE_OPTIONS$)/i.test(name)),
  );

/** Runs `tabrika <args>` in `home`, kept to that folder: no program, no write elsewhere and, but for `network`, no
 * connection. */
function tabrika(
  args: string[],
  { home, env = {}, network = false }: { home: string; env?: NodeJS.ProcessEnv; network?: boolean },
): Promise<Ran> {
  const places = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home };
  const guard = ['--permission', '--allow-fs-read=*', `--allow-fs-write=${home}`];
  if (!network) guard.push(`--import=${NO_NETWORK}`);
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', ...guard, CLI, ...args],
      {
        cwd: home,
        encoding: 'buffer',
        env: { ...plainEnv(), ...places, TABRIKA_PORT: '9', ...env },
        timeout: 30_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr: stderr.toString() }),
    );
  });
}

/** Runs `work` on each of `all`, four at a time. */
async function each<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
  const left = [...all];
  await Promise.all(
    [0, 1, 2, 3].map(async () => {
      for (let one = left.shift(); one !== undefined; one = left.shift()) await work(one);
    }),
  );
}

describe('help', () => {
  it("prints the usage of each of Tabrika's own commands, and makes, runs and asks nothing", async () => {
    const asked = OWN_COMMANDS.flatMap((name) => [
      [name, '--help'],
      [name, '-h'],
    ]);
    // after its other words too, where a command that read them would run
    const further = [
      ['install', 'chrome', '--help'],
      ['uninstall', '--yes', '--now', '--help'],
      ['mcp', 'add', 'claude', '-h'],
      ['pair', 'my-agent', '--read', 'example.com', '--token-file', 'pairing.json', '--help'],
      ['pair', 'next', '--help'],
      ['keys', 'trust', 'x', '--help'],
      ['meeting-point', '--off', '-h'],
      ['tunnel', 'pairing.json', '--help'],
    ];
    await each([...asked, ...further], async (args) => {
      const home = emptyHome();
      const { code, stdout, stderr } = await tabrika(args, { home });
      const line = args.join(' ');
      assert.equal(code, 0, `${line}: ${stderr}`);
      assert.equal(stderr, '', line);
      assert.ok(stdout.toString().startsWith(`usage: tabrika ${args[0]}`), `${line}: ${stdout}`);
      assert.deepEqual(readdirSync(home), [], line);
    });
  });

  it('is the same for tabrika help <command>, and works beside a token file that is not there', async () => {
    const missing = join(top, 'none.json');
    for (const [args, same] of [
      [
        ['help', 'pair'],
        ['pair', '--help'],
      ],
      [
        ['--token-file', missing, 'done', '-h'],
        ['done', '--help'],
      ],
    ] as const) {
      const home = emptyHome();
      const one = await tabrika([...args], { home, env: { TABRIKA_TOKEN_FILE: missing } });
      const other = await tabrika([...same], { home });
      assert.deepEqual([one.code, one.stderr], [0, ''], args.join(' '));
      assert.equal(one.stdout.toString(), other.stdout.toString());
      assert.deepEqual(readdirSync(home), []);
    }
  });

  it('lists every command at --help, -h, help and with no command, and ends with where an agent starts', async () => {
    const said = new Set<string>();
    for (const args of [['--help'], ['-h'], ['help'], ['help', '--json'], []]) {
      const home = emptyHome();
      const { code, stdout, stderr } = await tabrika(args, { home });
      assert.deepEqual([code, stderr], [0, ''], args.join(' '));
      assert.deepEqual(readdirSync(home), [], args.join(' '));
      said.add(stdout.toString());
    }
    assert.equal(said.size, 1);
    const [all = ''] = said;
    for (const page of readdirSync(join(SKILL, 'references')))
      assert.match(all, new RegExp(`--skill ${basename(page, '.md')}:`), page);
    for (const name of OWN_COMMANDS) assert.ok(all.includes(`\n  tabrika ${name}`), name);
    assert.match(all, /\nAre you an AI agent\? Run tabrika(?:\.cmd)? --skill\n$/);
    for (const line of all.split('\n')) assert.ok(line.length <= 120, line);
  });

  it("says a page command's place in Tabrika's list, and how agent-browser says more where it is the driver", async () => {
    const line = /^ {2}fill <sel> <text> +clear a field, then put the text in it\n/;
    for (const args of [
      ['fill', '--help'],
      ['fill', '-h'],
      ['help', 'fill'],
    ]) {
      const home = emptyHome();
      const { code, stdout, stderr } = await tabrika(args, { home });
      assert.deepEqual([code, stderr], [0, ''], args.join(' '));
      assert.match(stdout.toString(), line);
      assert.match(stdout.toString(), /\nIts own help: `agent-browser(?:\.cmd)? fill --help`\n$/);
      assert.deepEqual(readdirSync(home), []);
    }
    const own = await tabrika(['fill', '--help'], { home: emptyHome(), env: { TABRIKA_DRIVER: 'own' } });
    assert.equal(own.code, 0);
    assert.match(own.stdout.toString(), line);
    assert.doesNotMatch(own.stdout.toString(), /agent-browser/);
  });

  it('is answered past the flags that come before the command, each with its value', async () => {
    const plain = async (args: string[]) => String((await helpFor(args, false))?.text);
    for (const [args, same] of [
      [['--json', '--help'], ['--help']],
      [['--headed', '-h'], ['--help']],
      [['--json', 'help'], ['--help']],
      [
        ['--json', 'status', '--help'],
        ['status', '--help'],
      ],
      [
        ['--session', 'done', '--headed', 'fill', '-h'],
        ['fill', '--help'],
      ],
      [
        ['--json', 'help', 'pair'],
        ['pair', '--help'],
      ],
    ] as const) {
      const home = emptyHome();
      const { code, stdout, stderr } = await tabrika([...args], { home });
      assert.deepEqual([code, stderr], [0, ''], args.join(' '));
      assert.equal(stdout.toString(), await plain([...same]), args.join(' '));
      assert.deepEqual(readdirSync(home), [], args.join(' '));
    }
  });

  it("says pair's options and each exit status as they are", async () => {
    const said = String((await helpFor(['pair', '--help'], false))?.text);
    const ways = said.split('\n\n');
    assert.equal(ways.length, 4);
    const flat = (way = '') => way.replace(/\s+/g, ' ');
    // one of --read and --write is enough
    for (const way of ways.slice(0, 2)) {
      assert.match(flat(way), /\[--read <site,…>\] \[--write <site,…>\]/);
      assert.match(flat(way), /at least one site/);
    }
    const statuses = (way = '') => [...flat(way).matchAll(/\bExit (\d):/g)].map(([, status]) => status);
    assert.equal(ways[2]?.split('\n')[0], NEXT_USAGE);
    assert.deepEqual(statuses(ways[2]), ['0', '2', '3', '7']);
    assert.equal(ways[3]?.split('\n')[0], TYPED_USAGE);
    assert.deepEqual(statuses(ways[3]), ['0', '1', '2', '3']);
  });

  it('says so of a command it does not know, and still runs nothing', async () => {
    const home = emptyHome();
    const { code, stdout, stderr } = await tabrika(['help', 'frobnicate'], { home });
    assert.deepEqual([code, stdout.toString()], [2, '']);
    assert.match(stderr, /^tabrika: frobnicate is not in Tabrika's list/);
    assert.deepEqual(readdirSync(home), []);
    // one that agent-browser has and Tabrika's list does not is no mistake where agent-browser runs it
    const chat = await tabrika(['chat', '--help'], { home });
    assert.equal(chat.code, 0, chat.stderr);
    assert.match(
      chat.stdout.toString(),
      /^chat is agent-browser's.*\nIts own help: `agent-browser(?:\.cmd)? chat --help`\n$/,
    );
    const own = await tabrika(['chat', '--help'], { home, env: { TABRIKA_DRIVER: 'own' } });
    assert.equal(own.code, 2);
    assert.doesNotMatch(own.stderr, /agent-browser/);
  });

  it('is asked of a page command only right after its name, or both its words, and of any only before --', async () => {
    assert.match(String((await helpFor(['get', 'text', '--help'], false))?.text), /^ {2}get text\|/);
    for (const args of [
      ['fill', '@e1', '-h'],
      ['type', '@e1', '--help'],
      ['fill', '--', '-h'],
      ['unpair', '--', '--help'],
      ['get', 'text', '@e1', '--help'],
      ['--json', 'fill', '@e1', '-h'],
      ['--session', '--help', 'close'],
      ['--json'],
      ['open', 'https://example.com/'],
      ['done'],
    ])
      assert.equal(await helpFor(args, false), undefined, args.join(' '));
  });

  it('leaves a live pairing as it is when unpair is asked for help', async () => {
    await withRelay({}, async (ctx) => {
      await scoped(ctx);
      const { port } = ctx.relay.config;
      const home = realpathSync(ctx.relay.config.home);
      writeFileSync(join(home, 'token'), TOKEN, { mode: 0o600 });
      const run = (args: string[]) =>
        tabrika(args, {
          home,
          env: { TABRIKA_HOME: home, TABRIKA_PORT: String(port) },
          network: true,
        });
      const paired = async () =>
        ((await call(ctx.relay, '/pairings', { headers: AUTH })).body.pairings as { agent: string }[]).map(
          ({ agent }) => agent,
        );
      const help = await run(['unpair', 'my-agent', '--help']);
      assert.equal(help.code, 0, help.stderr);
      assert.match(help.stdout.toString(), /^usage: tabrika unpair <agent>\n/);
      assert.deepEqual(await paired(), ['my-agent']);
      // the same line without it ends that pairing: the relay heard this command, and would have heard the other
      const ended = await run(['unpair', 'my-agent']);
      assert.match(ended.stdout.toString(), /ended my-agent's pairing/, ended.stderr);
      assert.deepEqual(await paired(), []);
    });
  });

  const posix = { skip: process.platform === 'win32' ? 'a stand-in on PATH is a shell script' : false };
  it('hands -h on to the driver where it is the text to fill in', posix, async () => {
    const folder = mkdtempSync(join(top, 'driver-'));
    const given = join(folder, 'given');
    writeFileSync(
      join(folder, 'agent-browser'),
      '#!/bin/sh\n[ "$1" = session ] && exit 0\nprintf \'%s\\n\' "$@" > "$GIVEN"\n',
      { mode: 0o755 },
    );
    await withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      const tokenFile = join(folder, 'pairing.json');
      const relay = `http://127.0.0.1:${ctx.relay.config.port}`;
      writeFileSync(tokenFile, JSON.stringify({ v: 1, relay, pairing: link.id, token, agent: 'my-agent' }), {
        mode: 0o600,
      });
      const env = {
        ...plainEnv(),
        PATH: `${folder}${delimiter}${process.env.PATH}`,
        HOME: folder,
        TABRIKA_HOME: join(folder, 'home'),
        TABRIKA_TOKEN_FILE: tokenFile,
        TABRIKA_DRIVER: 'agent-browser',
        GIVEN: given,
      };
      // async: the relay answers from this process, so a blocking spawn would starve it
      const code = await new Promise((resolve) => {
        execFile(process.execPath, [CLI, 'fill', '@e1', '-h'], { env, timeout: 20_000 }, (error) =>
          resolve(error?.code ?? 0),
        );
      });
      assert.equal(code, 0);
      assert.deepEqual(readFileSync(given, 'utf8').trimEnd().split('\n').slice(-3), ['fill', '@e1', '-h']);
    });
  });
});

describe('tabrika --skill', () => {
  it('prints the skill of this copy, byte for byte, and makes, runs and asks nothing', async () => {
    const pages = readdirSync(join(SKILL, 'references'));
    assert.ok(pages.includes('pairing.md'), 'the page on pairing');
    for (const [args, file] of [
      [['--skill'], 'SKILL.md'] as const,
      ...pages.map((page) => [['--skill', basename(page, '.md')], join('references', page)] as const),
    ]) {
      const home = emptyHome();
      const { code, stdout, stderr } = await tabrika([...args], { home });
      assert.deepEqual([code, stderr], [0, ''], args.join(' '));
      assert.ok(stdout.equals(readFileSync(join(SKILL, file))), file);
      assert.deepEqual(readdirSync(home), []);
    }
  });

  it('prints it to an agent with a token file too, and names its pages for one it does not have', async () => {
    const home = emptyHome();
    mkdirSync(join(home, 'work'));
    const paired = await tabrika(['--skill'], { home, env: { TABRIKA_TOKEN_FILE: join(home, 'work', 'none.json') } });
    assert.equal(paired.code, 0, paired.stderr);
    assert.ok(paired.stdout.equals(readFileSync(join(SKILL, 'SKILL.md'))));
    for (const page of ['nothing', '../SKILL', 'references/qa']) {
      const { code, stdout, stderr } = await tabrika(['--skill', page], { home });
      assert.deepEqual([code, stdout.toString()], [2, ''], page);
      assert.match(stderr, /^tabrika: the skill has no page .*: it has .*\bpairing\b/);
    }
  });
});
