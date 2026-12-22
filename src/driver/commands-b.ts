// The commands on a page's files and tools, and the rest of a person's input: registered in commands.ts by one line,
// with their help lines. What agent-browser has that this driver does not do is here too, each with why, or with what
// does it instead: a command that drives no page, or one the relay's policy refuses.
import { A11Y } from './a11y.ts';
import { CLIPBOARD } from './clipboard.ts';
import { DIFF } from './diff.ts';
import { REMOVE_INIT_SCRIPT } from './init-scripts.ts';
import { MEASURES } from './measure.ts';
import { MORE_INPUT } from './more-input.ts';
import { PAGE_CALLS } from './page-calls.ts';
import { PDF } from './pdf.ts';
import { RECORD } from './record.ts';
import { STATE } from './state.ts';
import { TRACE_COMMANDS } from './trace.ts';
import type { Command } from './types.ts';
import { WEBMCP } from './webmcp.ts';

export const FILE_COMMANDS: Readonly<Record<string, Command>> = {
  ...MORE_INPUT,
  ...MEASURES,
  ...PAGE_CALLS,
  ...TRACE_COMMANDS,
  pdf: PDF,
  record: RECORD,
  diff: DIFF,
  state: STATE,
  clipboard: CLIPBOARD,
  webmcp: WEBMCP,
  a11y: A11Y,
  removeinitscript: REMOVE_INIT_SCRIPT,
};

/** What `help` says of these commands. */
export const FILE_HELP: readonly string[] = [
  '  drag <sel> <sel> [--human]; tap <sel>; swipe up|down|left|right [<px>]; highlight <sel>',
  '  mouse move <x> <y> | down [<button>] | up [<button>] | wheel <dy> [<dx>]',
  '  keyboard type|inserttext <text>; keydown <key>; keyup <key>',
  '  upload <sel> <file…>                   put files in a file field',
  '  get box|styles <sel>',
  '  pdf <path>; record start <path.webm> [<url>] | stop | restart; diff snapshot|screenshot|url',
  '  trace start | stop [<path>]; profiler start [--categories <list>] | stop [<path>]',
  "  state save <path> | load <path> [<site>...]  the page's sign-in, to a file and back; another site by name",
  '  clipboard [read] | write <text> | copy | paste',
  '  webmcp list | invoke <tool> [<json>] | result <id> | cancel <id>    the tools a page offers',
  "  open <url> --init-script <path>        run a script before each page of the tab's own; removeinitscript <id>",
  "  a11y [<url>] [--selector <css>]        Tabrika's own accessibility checks; vitals [<url>]; pushstate <url>",
];

/** Commands of agent-browser's this driver does not do, and why or what does it instead. */
export const NOT_HERE: Readonly<Record<string, string | undefined>> = {
  auth: 'it keeps no sign-ins of its own; `state save` and `state load` take a file',
  chat: undefined,
  confirm: 'it holds no action for a yes',
  connect: "Tabrika connects it to the person's browser",
  dashboard: undefined,
  deny: 'it holds no action for a yes',
  device: 'it drives a browser, not a phone',
  doctor: '`tabrika status` says how Tabrika stands',
  download: '`tabrika download <selector> <path>` clicks, waits for the file and keeps it',
  flow: 'it keeps no flows',
  inspect: undefined,
  install: 'it needs nothing installed',
  mcp: '`tabrika mcp` serves its tools',
  plugin: undefined,
  profiles: "it uses the person's browser as it is",
  react: 'it needs the hook agent-browser puts in a browser it starts itself',
  skills: undefined,
  stream: undefined,
  upgrade: 'it comes with Tabrika',
  window: "Tabrika keeps an agent's tabs in the person's browser window; `tab new` opens one",
};
