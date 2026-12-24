// What `tabrika` prints when it is asked for help, and the skill it carries: always safe to ask. It is answered before
// anything else: no folder or token is made or read, no relay or browser is asked, no update is looked for.
// `tabrika <command> --help` (or -h) and `tabrika help <command>` say what one command takes: of Tabrika's own
// commands as any word before `--`, of a page command only right after its name (or both its words, `get text`), since
// `fill @e1 -h` is a text to fill in. The flags before a command (`--json`) change nothing of that.
// `tabrika --skill` prints the guide for an AI agent that ships beside this code, so it always fits this version.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandLine, forTerminal } from '../../installer/src/checks.ts';
import { asksHelp, type CommandUsage, folded, installWay, isHelp, usageText } from '../../installer/src/usage.ts';
import { commandName } from '../driver/args.ts';
import { OwnDriver } from '../driver/client.ts';
import { homeOf } from '../relay/config.ts';
import { driverOf } from './drivers.ts';

/** What was asked for, on stdout; or, with a status that is not 0, why there is none, on stderr. */
export interface Help {
  status: number;
  text: string | Buffer;
}

/** Tabrika's own commands, in the list's order; one with several uses is there once for each. */
const ways = (windows: boolean): CommandUsage[] => {
  const computer = windows ? 'PC' : 'Mac';
  return [
    {
      name: 'help',
      takes: 'help [<command>]',
      does: 'this list, or what one command takes, as `tabrika <command> --help` does: asking never runs it',
    },
    {
      name: '--skill',
      takes: '--skill [<page>]',
      does: 'the guide for an AI agent, as it ships with this version; --skill pairing: a browser on another computer, or from a sandbox; --skill qa: a check of a screen on phone, tablet and desktop',
    },
    {
      name: 'download',
      takes: 'download <selector> <path>',
      does: 'click what starts a download and copy the file to the path',
      more: "A folder, or a path that ends in /, keeps the file's name. It never replaces a file that is there. It waits up to 10 minutes for the download to end.",
    },
    {
      name: 'upload',
      takes: 'upload <selector> <file…>',
      does: 'put files in a file field (a paired agent sends them to Tabrika first)',
    },
    {
      name: 'downloads',
      takes: 'downloads',
      does: 'the downloads your tabs started, and where each file is',
    },
    { name: 'status', takes: 'status', does: 'the relay, the browsers connected, and your agent name' },
    {
      name: 'version',
      takes: 'version',
      does: "the versions of this code, the relay and each browser's extension",
    },
    installWay(windows),
    {
      name: 'update',
      takes: 'update',
      does: 'bring Tabrika to the newest version now (it also does so by itself)',
    },
    {
      name: 'mcp',
      takes: 'mcp [add claude|codex]',
      does: 'serve the same tools over MCP, or add that server to Claude Code or Codex',
    },
    { name: 'done', takes: 'done', does: 'close your tabs and end your browser session' },
    {
      name: 'pair',
      takes: 'pair <agent> [--read <site,…>] [--write <site,…>] --token-file <path> [--for 1h] [--expect <browser>]',
      does: "ask for a link that lets an agent without access to this computer's Tabrika use those sites, at least one site, each Read or Write, in the browser profile where the person opens it and clicks Allow; they may keep fewer, or less access",
    },
    {
      name: 'pair',
      takes:
        'pair <agent> --remote <meeting point> [--read <site,…>] [--write <site,…>] --token-file <path>\n[--for 1h] [--key <file> | --key-signer <socket>] [--skip-known-code] [--require-keys]',
      does: "the same, for at least one site, for an agent on another computer: run it there; the link goes through the person's meeting point, and the first time they type the code you see. Your key: agent.key in Tabrika's folder, made on first use, or the file or signer named; --skip-known-code: no code for a browser known both ways; --require-keys: refuse a browser whose Tabrika cannot prove its key",
      more: 'Run it in the background and leave it running until it ends: stopping it ends the link. `tabrika pair next` says each step.',
    },
    {
      name: 'pair',
      takes: 'pair next --token-file <path> [--after <link|code|paired>] [--json]',
      does: 'the step a remote pairing is at, in plain words, with the exact next command; --after waits up to 90 s for the step after that one',
      more: 'Exit 0: a step (link, code, paired or ready). Exit 2: a wrong option, a file it refuses, or no pairing there. Exit 3: the pairing ended, and why. Exit 7: nothing yet, so run the same command again. --json: the same as one object.',
    },
    {
      name: 'pair',
      takes: 'pair typed --token-file <path>',
      does: "trust that pairing's browser, only once the person said they typed its code",
      more: 'Exit 0: their word is recorded, and the pairing is ready. Exit 1: refused, and why: they have not allowed it yet, no code was asked, or it does not know that browser. Exit 2: a wrong option, a file it refuses or cannot write, or no pairing there. Exit 3: the pairing ended. On 1 and 3 nothing is trusted.',
    },
    {
      name: 'key',
      takes: 'key [--key <file> | --key-signer <socket>]',
      does: "your agent key's fingerprint (never the key)",
    },
    {
      name: 'keys',
      takes: 'keys trust <fingerprint> [--key <file>]',
      does: 'trust a browser key, only once the person said they typed its code',
    },
    {
      name: 'meeting-point',
      takes: 'meeting-point [<host> [--name <name>] | --off [<host>]]',
      does: 'the meeting points this computer\'s browsers take remote links from (Tabrika\'s page calls each a hub): the ones you deployed (README, "A meeting point of your own"). <host>: add one, checked before it is saved, or name a saved one again; --off: remove one, and end what was paired through it',
    },
    { name: 'pairings', takes: 'pairings', does: 'the agents paired by a link, and until when' },
    { name: 'unpair', takes: 'unpair <agent>', does: "end that agent's pairing now and close its tabs" },
    {
      name: 'tunnel',
      takes: 'tunnel <token file>',
      does: "serve a remote pairing on this computer; a command with that pairing's token file starts it by itself",
    },
    {
      name: 'uninstall',
      takes: 'uninstall [--yes [--now]]',
      does: `list what Tabrika put on this ${computer}; with --yes, remove it (--now: even while agents work)`,
    },
    { name: 'name', takes: 'name', does: 'your agent name' },
  ];
};

/** Each of Tabrika's own commands, by name. */
export const OWN_COMMANDS: readonly string[] = [...new Set(ways(false).map(({ name }) => name))];
/** `version` as other programs spell it. */
const VERSION_FLAGS = ['--version', '-v'];
const isOwn = (word: string): boolean => OWN_COMMANDS.includes(word) || VERSION_FLAGS.includes(word);

const WIDTH = 120;
/** Where the list says what a command does. */
const COLUMN = 43;

/** One line of the list, or a few: how a command is written, and what it does. */
function listed({ takes, does }: Omit<CommandUsage, 'name'>): string {
  const written = `  tabrika ${takes.replaceAll('\n', `\n${' '.repeat(16)}`)}`;
  const about = folded(does, WIDTH, COLUMN);
  return written.length < COLUMN ? written + about.slice(written.length) : `${written}\n${about}`;
}

const start = (windows: boolean): string =>
  `tabrika: drive your own browser (your sign-ins) in background tabs, with agent-browser.${
    windows
      ? `\nIn PowerShell: type tabrika.cmd, put a ref in quotes (tabrika.cmd click '@e3'), and set a variable first, for the
window ($env:TABRIKA_AGENT = 'research-1').`
      : ''
  }`;

const SETTINGS = `An agent sees only the tabs it opened. TABRIKA_TABS=all lets it see and use the person's open tabs too.
TABRIKA_AGENT names the agent (give each parallel subagent its own). TABRIKA_BROWSER picks the browser when several
are connected, by any part of its name: chrome, brave, edge, or a profile's account (e.g. gmail). An agent stays in the
browser it started in until \`tabrika done\`. TABRIKA_PACE=polite spaces its page loads of one site (3 s apart, shared
by every agent); every agent leaves a site alone for a while when it answers "too many requests".
TABRIKA_TOKEN_FILE=<path> (or --token-file <path> before the command) makes a paired agent use its pairing's token
file instead of this computer's Tabrika token; a remote pairing's runs through \`tabrika tunnel <path>\`, started by
itself.`;

/** Whether Tabrika's own driver runs the commands here: agent-browser cannot say its own help then. */
const onOwnDriver = (): boolean =>
  driverOf({ env: process.env, home: homeOf(), agent: '', cdpUrl: '', headers: {} }) instanceof OwnDriver;

/** `tabrika --help`: every command, and where an agent starts. */
async function everything(windows: boolean): Promise<Help> {
  const page = {
    takes: '<agent-browser command> [args]',
    does: 'e.g. tabrika open https://mail.google.com; tabrika snapshot -i',
  };
  const parts = [start(windows), [page, ...ways(windows)].map(listed).join('\n'), SETTINGS];
  if (onOwnDriver()) parts.push((await import('../driver/commands.ts')).driverHelp().join('\n'));
  parts.push(`Are you an AI agent? Run ${commandLine(windows, ['--skill'])}`);
  return { status: 0, text: `${parts.join('\n\n')}\n` };
}

/** What one command takes: Tabrika's own by its usage, a page command by its place in the list of Tabrika's driver, which
 * takes agent-browser's commands, with the line that shows agent-browser's own words where that runs them. */
async function about(command: string, windows: boolean): Promise<Help> {
  const name = VERSION_FLAGS.includes(command) ? 'version' : command;
  const own = ways(windows).filter((way) => way.name === name);
  if (own.length > 0) {
    const powershell = windows ? '\n\nIn PowerShell: type tabrika.cmd.' : '';
    return { status: 0, text: forTerminal(windows, `${usageText(own)}${powershell}\n`) };
  }
  const { agentBrowserOnly, commandHelp } = await import('../driver/commands.ts');
  const lines = commandHelp(name);
  if (!onOwnDriver()) {
    if (agentBrowserOnly(name)) lines.push(`${name} is agent-browser's, and not in Tabrika's list of commands.`);
    if (lines.length > 0) lines.push(`Its own help: \`agent-browser ${name} --help\``);
  }
  if (lines.length > 0) return { status: 0, text: forTerminal(windows, `${lines.join('\n')}\n`) };
  const unknown = `tabrika: ${name} is not in Tabrika's list of commands: \`tabrika --help\` prints it.\n`;
  return { status: 2, text: forTerminal(windows, unknown) };
}

/** The skill beside this code, in a checkout as in the release an install puts on a computer. */
const SKILL = fileURLToPath(new URL('../../skills/tabrika/', import.meta.url));

/** `tabrika --skill [<page>]`: the skill, or a page of its references, as the file is. */
function skill(page: string): Help {
  try {
    if (page === '') return { status: 0, text: readFileSync(join(SKILL, 'SKILL.md')) };
    const pages = readdirSync(join(SKILL, 'references')).map((file) => basename(file, '.md'));
    if (pages.includes(page)) return { status: 0, text: readFileSync(join(SKILL, 'references', `${page}.md`)) };
    return { status: 2, text: `tabrika: the skill has no page ${page}: it has ${pages.sort().join(', ')}\n` };
  } catch (error) {
    return { status: 5, text: `tabrika: cannot read the skill beside this code: ${(error as Error).message}\n` };
  }
}

/** `argv` past the flags before its command, each with its value (`--json`, `--session <name>`): from the command, or
 * from the help or the skill it asks for; nothing when it has flags alone. */
function pastFlags(argv: readonly string[]): readonly string[] {
  if (argv[0] !== undefined && isOwn(argv[0])) return argv;
  const at = argv.findIndex(
    (word, n) =>
      (!word.startsWith('-') || isHelp(word) || word === '--skill') &&
      // where a command would be read, so no flag's value
      commandName([...argv.slice(0, n), 'here']) === 'here',
  );
  return at === -1 || argv.slice(0, at).includes('--') ? [] : argv.slice(at);
}

/** What `argv` asks to read, of a command or of the skill; undefined when it is a command to run. */
export async function helpFor(argv: readonly string[], windows: boolean): Promise<Help | undefined> {
  if (argv.length === 0) return everything(windows);
  const asked = pastFlags(argv);
  const [first, ...rest] = asked;
  if (first === undefined) return undefined;
  if (first === 'help' || isHelp(first)) {
    const command = isHelp(rest[0]) ? 'help' : rest[0];
    // a flag such as --json names no command
    const named = command !== undefined && (isOwn(command) || !command.startsWith('-'));
    return named ? about(command, windows) : everything(windows);
  }
  if (asksHelp(rest)) {
    const { helpAsked } = await import('../driver/commands.ts');
    if (isOwn(first) || helpAsked(asked)) return about(first, windows);
  }
  return first === '--skill' ? skill(rest.join(' ')) : undefined;
}
