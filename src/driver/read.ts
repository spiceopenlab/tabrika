// The commands that read a page or wait on it: get (text, html, value, attr, count), is (visible, enabled,
// checked), read, wait and screenshot, each in agent-browser 0.45's words. Each that takes an element finds it with
// refs.ts, as the element commands do; registered in commands.ts.
import { screenshotCommand } from './capture.ts';
import { inspectCommands } from './inspect.ts';
import { READ_PAGE } from './page-text.ts';
import { resolve } from './refs.ts';
import type { Command } from './types.ts';
import { waitCommand } from './waits.ts';

/** The read commands, by name, on elements found as refs.ts finds them. */
export function readCommands(find = resolve): Record<string, Command> {
  return {
    ...inspectCommands(find),
    read: READ_PAGE,
    wait: waitCommand(find),
    screenshot: screenshotCommand(find),
  };
}

/** The read commands, by name. */
export const READ_COMMANDS: Readonly<Record<string, Command>> = readCommands();
