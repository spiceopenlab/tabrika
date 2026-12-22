// What the driver prints, in agent-browser 0.45's shapes with colours off, as its goldens record them
// (test/driver/golden): an action's `✓ Done`, a page reached as `✓ <title>` and its address, a bare value for a read,
// and an error as `✗ <message>` on stderr with exit 1. Agents and Tabrika's CLI read this text, so it changes only
// with agent-browser's.
import type { Dialog, Output } from './types.ts';

/** A command that went well, printing these lines. */
export const printed = (...lines: string[]): Output => ({
  status: 0,
  stdout: lines.map((line) => `${line}\n`).join(''),
  stderr: '',
});

/** An action that went well. */
export const done = (): Output => printed('✓ Done');

/** Whether a character of a page's text would act in what the agent reads rather than be read: a line break, an
 * escape that would drive the terminal, a mark that turns the line's direction. */
function acts(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** A page's text as one line of a message: the characters that would act taken out, so a page writes no line of its
 * own into what the agent reads. */
export function oneLine(text: string): string {
  let kept = '';
  for (const character of text) if (!acts(character.codePointAt(0) ?? 0)) kept += character;
  return kept;
}

/** What a page threw, as its error says it, stack and all: the characters that would act taken out, and each line after
 * the first set in, so that none of them reads as a line of the driver's. */
export const thrown = (message: string): string =>
  message
    .split(/\r\n|\n/)
    .map((line, at) => (at === 0 || /^ {4}/.test(line) ? '' : '    ') + line.split('\t').map(oneLine).join('\t'))
    .join('\n');

/** Written JSON with the characters that would act and JSON leaves as they are written as escapes too (`\u2028`,
 * `\u202e`…). */
export function escaped(json: string): string {
  let written = '';
  for (const character of json) {
    const code = character.codePointAt(0) ?? 0;
    written += acts(code) ? `\\u${code.toString(16).padStart(4, '0')}` : character;
  }
  return written;
}

/** A page's text, or a value that holds it, as JSON writes it (`JSON.stringify`) and agent-browser prints it in a
 * line of its own. */
export const asJson = (value: unknown): string => escaped(JSON.stringify(value) ?? 'undefined');

/** A page reached: its title, then its address. */
export const reached = (title: string, url: string): Output => printed(`✓ ${oneLine(title)}`, `  ${oneLine(url)}`);

/** A command that failed with this message. */
export const failed = (message: string): Output => ({ status: 1, stdout: '', stderr: `✗ ${message}\n` });

/** A command agent-browser refuses before it runs, in its own unmarked lines (an unknown command, a missing word). */
export const refused = (...lines: string[]): Output => ({
  status: 1,
  stdout: '',
  stderr: lines.map((line) => `${line}\n`).join(''),
});

/** A value `eval` gives, as agent-browser prints it: JSON, two spaces deep, and `undefined` for none. */
export function valueText(value: unknown): string {
  if (value === undefined) return 'undefined';
  return JSON.stringify(value, null, 2) ?? 'undefined';
}

/** Thrown by a command to fail with `✗ <message>`. */
export class Failure extends Error {}

/** A command of agent-browser's that Tabrika's own driver does not have yet, and the release that brings it. */
export class NotYet extends Error {
  readonly command: string;
  readonly release: string;

  constructor(command: string, release: string) {
    super(`${command} is not in Tabrika's own driver yet (${release})`);
    this.command = command;
    this.release = release;
  }
}

/** A command of agent-browser's that Tabrika's own driver does not do: one that drives no page, or one the relay's
 * policy refuses; with why, or what does it instead. No release is promised. */
export class NotHere extends Error {
  constructor(command: string, why?: string) {
    super(`${command} is not in Tabrika's own driver${why === undefined ? '' : `: ${why}`}`);
  }
}

/** The page threw: its exception as the page describes it. */
export class PageError extends Error {}

/** A dialog opened and holds the page: nothing runs in it until the agent answers. */
export class DialogOpen extends Error {
  readonly dialog: Dialog;

  constructor(dialog: Dialog) {
    super(dialogText(dialog).join('\n'));
    this.dialog = dialog;
  }
}

/** A dialog that waits, as `dialog status` says it. */
export function dialogText({ type, message, defaultPrompt, earlier }: Dialog): string[] {
  if (earlier === true) {
    return [
      '⚠ The page does not answer: a dialog was open in it already when this session came to the tab, or a script keeps it busy',
      '  A dialog like that can only be answered in the browser itself; `reload`, `open <url>` and `tab close` leave the page',
    ];
  }
  return [
    `⚠ JavaScript ${type} dialog is open: ${asJson(message)}`,
    `  Default prompt text: ${asJson(defaultPrompt)}`,
    '  Use `dialog accept [text]` or `dialog dismiss` to resolve it',
  ];
}

/** The line an action adds when a dialog it opened now holds the page, as agent-browser's `click` says it. */
export const dialogBlocking = ({ type, message, earlier }: Dialog): string =>
  earlier === true
    ? '⚠ The page does not answer: see `dialog status`'
    : `⚠ A JavaScript ${type} dialog is blocking the page: ${asJson(message)} — use \`dialog accept\` or \`dialog dismiss\` to resolve it`;
