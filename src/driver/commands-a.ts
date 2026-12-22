// The commands on a page's surroundings: its log, its network, its frames, its site's data, how it sees the screen, and
// `find`. Each comes from a module of its own; commands.ts spreads this list among the driver's commands.
import { setCommand } from './emulation.ts';
import { consoleCommand, errorsCommand } from './events.ts';
import { findCommand } from './find.ts';
import { FRAME } from './frames.ts';
import { harCommand } from './har.ts';
import { NETWORK_WORDS, requestCommand, requestsCommand } from './network.ts';
import { routeCommand, unrouteCommand } from './routes.ts';
import { COOKIES, STORAGE } from './site-data.ts';
import type { Command } from './types.ts';

export const SURROUNDING_COMMANDS: Readonly<Record<string, Command>> = {
  console: consoleCommand(),
  errors: errorsCommand(),
  network: NETWORK_WORDS,
  'network requests': requestsCommand(),
  'network request': requestCommand(),
  'network route': routeCommand(),
  'network unroute': unrouteCommand(),
  'network har': harCommand(),
  set: setCommand(),
  cookies: COOKIES,
  storage: STORAGE,
  find: findCommand(),
  frame: FRAME,
};

/** What `help` says of them. */
export const SURROUNDING_HELP: readonly string[] = [
  '  find role|text|label|placeholder|alt|title|testid <value> [click|fill|check|hover|text] [<text>]',
  '       [--name <name>] [--exact]; find first|last <sel> …; find nth <n> <sel> …',
  '  frame <sel> | main                     the frame the commands act in',
  '  console [--clear]; errors [--clear]    what the pages logged, and their errors',
  '  network requests [--filter <text>] [--type <t>] [--method <m>] [--status <s>] [--clear]; network request <id>',
  '  network route <url> [--abort | --body <json> [--allow-origin <o>]] [--resource-type <t>]; network unroute [<url>]',
  '  network har start [--content all|text|none]; network har stop [<path>]',
  '  set viewport <w> <h> [<scale>] | device <name> | media [dark|light] [reduced-motion] | geo <lat> <lng>',
  '  set offline [on|off] | headers <json> | credentials <user> <password>',
  '       credentials and headers that sign in are for the site shown (or the first you open), and for no other',
  '  cookies [get]; cookies set <name> <value> [--url|--domain|--path|--expires <v>] [--http-only] [--secure]',
  "       [--same-site <s>]; cookies set --curl <file>; cookies clear       the page's own site's, no other's",
  '  storage local|session [get [<key>] | set <key> <value> | clear]',
  '  batch [--bail] [--omit-command] "<command>" …   several commands in one, or a JSON list of them on stdin',
  '  --json                                 any command: its answer as one line of JSON',
];
