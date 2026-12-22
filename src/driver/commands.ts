// The driver's commands, and what runs one: its name looked up (with its first word, for `get url` and the like), its
// words read with its flags (args.ts), refused while a dialog holds the page unless it answers dialogs, and every error
// it throws said in agent-browser's words. A command of agent-browser's that the driver does not have yet says so,
// with the release that brings it and what the driver has; one it does not do says so, and why. `help`, `--help` and
// `-h` list what it has (help.ts). Each module of commands is registered here by one line.
import { commandName, has, parse, strange } from './args.ts';
import { BASIC_COMMANDS, type BasicSession } from './basics.ts';
import { batchCommand, dataOf } from './batch-json.ts';
import { CdpClosed, CdpError } from './cdp.ts';
import { SURROUNDING_COMMANDS } from './commands-a.ts';
import { FILE_COMMANDS, NOT_HERE } from './commands-b.ts';
import { ELEMENT_COMMANDS } from './elements.ts';
import { HELP_LINES, wrapped } from './help.ts';
import { asAnswer, wantsJson } from './json.ts';
import {
  DialogOpen,
  dialogBlocking,
  Failure,
  failed,
  NotHere,
  NotYet,
  oneLine,
  PageError,
  printed,
  refused,
  thrown,
} from './output.ts';
import { READ_COMMANDS } from './read.ts';
import type { Command, Output } from './types.ts';

/** `help`: the driver's commands and flags, and what comes later. */
const HELP: Command = {
  whileDialog: true,
  async run() {
    return printed(...driverHelp());
  },
};

/** Every command the driver has, by name, or by name and first word (`get url`). */
export const COMMANDS: Readonly<Record<string, Command>> = {
  ...BASIC_COMMANDS,
  ...ELEMENT_COMMANDS,
  ...READ_COMMANDS,
  ...SURROUNDING_COMMANDS,
  ...FILE_COMMANDS,
  batch: batchCommand((argv, { cwd, env }, session, withData) =>
    ran(argv, { session, cwd, ...(env === undefined ? {} : { env }) }, withData),
  ),
  help: HELP,
};

/** agent-browser 0.45's commands that Tabrika's driver does not have yet, and the release that brings each: none now,
 * as it has the others or says why it does not do them (commands-b.ts `NOT_HERE`). */
const LATER: Readonly<Record<string, string>> = {};

/** The commands agent-browser has and Tabrika's driver does not have yet, by name. */
export const laterNames = (): string[] => Object.keys(LATER).sort();

/** The commands the driver has, by name, for the line that names them. */
export function commandNames(): string[] {
  return [...new Set(Object.keys(COMMANDS).map((key) => key.split(' ')[0] ?? key))].sort();
}

/** What `help` prints: the driver's commands and flags, then agent-browser's commands that come later, if any. */
export function driverHelp(): string[] {
  const later = laterNames().map((name, at, all) => `${name}${at === all.length - 1 ? '.' : ','}`);
  if (later.length === 0) return [...HELP_LINES];
  return [...HELP_LINES, ...wrapped("agent-browser's other commands come in 0.26.0:", later)];
}

/** What a command the driver does not have yet prints. */
export function notYet(command: string, release: string): Output {
  return failed(`${command} is not in Tabrika's own driver yet (${release}); it has: ${commandNames().join(', ')}`);
}

/** What the host's session gives the dispatcher, beside what a command reaches. */
export interface Dispatch {
  session: BasicSession;
  cwd: string;
  stdin?: string;
  /** The caller's variables a command reads (types.ts `CALLER_VARIABLES`). */
  env?: Readonly<Record<string, string>>;
}

/** The command in `argv`, and its key among the commands. */
function lookup(argv: readonly string[]): { name: string; key?: string; command?: Command } {
  const name = commandName(argv) ?? '';
  const first = parse(argv.slice(argv.indexOf(name) + 1)).name;
  for (const key of [`${name} ${first}`, name]) {
    const command = Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : undefined;
    if (command !== undefined) return { name, key, command };
  }
  return { name };
}

/** Runs one command, as agent-browser would: what to print, and the exit status; with `--json`, as one line of JSON. */
export async function dispatch(argv: readonly string[], given: Dispatch): Promise<Output> {
  const { name, command } = lookup(argv);
  const json = wantsJson(parse(argv, command?.flags).flags);
  const { data, ...said } = await ran(argv, given, json);
  // a batch writes its own list, and help is text whatever is asked
  if (!json || name === 'batch' || name === 'help') return said;
  return asAnswer({ ...said, ...(data === undefined ? {} : { data }) }, name === 'session');
}

/** Runs one command and gives what it printed; `withData`: with what `--json` says of it. */
async function ran(
  argv: readonly string[],
  { session, cwd, stdin, env }: Dispatch,
  withData: boolean,
): Promise<Output> {
  const { name, command } = lookup(argv);
  if (command === undefined) {
    if (name === '' && has(parse(argv), '--help', '-h')) return printed(...driverHelp());
    if (name === '') return refused('Missing command');
    if (Object.hasOwn(NOT_HERE, name)) return failed(new NotHere(name, NOT_HERE[name]).message);
    const release = Object.hasOwn(LATER, name) ? LATER[name] : undefined;
    return release === undefined ? refused(`Unknown command: ${name}`) : notYet(name, release);
  }
  const call = {
    ...parse(argv, command.flags, cwd, command.dashWords),
    ...(stdin === undefined ? {} : { stdin }),
    ...(env === undefined ? {} : { env }),
  };
  // flags only before `--`: `fill @e5 -- --json` fills in that text
  if (has(call, '--help', '-h')) return printed(...driverHelp());
  const unknown = command.usage === undefined ? undefined : strange(call, command.flags);
  if (unknown !== undefined) {
    return refused(`unknown flag '${unknown}' for ${call.name}`, `Usage: agent-browser ${command.usage}`);
  }
  const waiting = session.tabs.waiting();
  // a dialog of before cannot be answered here, so what leaves its page may run
  const goesOn = command.whileDialog === true || (waiting?.earlier === true && command.leavesPage === true);
  if (waiting !== undefined && !goesOn) return failed(new DialogOpen(waiting).message);
  let output: Output;
  try {
    output = await command.run(call, session);
  } catch (error) {
    return said(error);
  }
  // an action that opened a dialog ended at once: the dialog now holds the page until the agent answers it
  const opened = command.whileDialog !== true && output.status === 0 ? session.tabs.waiting() : undefined;
  const noted = opened === undefined ? output : { ...output, stderr: `${output.stderr}${dialogBlocking(opened)}\n` };
  if (!withData || noted.status !== 0) return noted;
  try {
    return { ...noted, data: await dataOf(call, noted, session) };
  } catch (error) {
    return said(error);
  }
}

/** An error, as agent-browser says it. */
export function said(error: unknown): Output {
  if (error instanceof NotYet) return notYet(error.command, error.release);
  if (error instanceof PageError) return failed(thrown(error.message));
  if (error instanceof Failure || error instanceof DialogOpen) return failed(error.message);
  if (error instanceof CdpClosed) return failed(error.message);
  if (error instanceof CdpError) {
    // the relay's own refusals are said as it says them
    if (error.message.startsWith('tabrika: ') || error.method === '') return failed(error.message);
    return failed(`CDP error (${error.method}): ${oneLine(error.message)}`);
  }
  return failed(error instanceof Error ? error.message : String(error));
}
