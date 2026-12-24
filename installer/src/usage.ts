// What a command takes and does, printed when it is asked for help (`--help`, `-h`, or `help <command>`) before
// anything is looked at, made or run. This package's own commands are `install` and `guide`; an installed Tabrika says
// `install` from here too, and its own commands the same way (src/cli/help.ts).
import { INSTALLABLE } from './browsers.ts';

/** One command, or one way to use it. */
export interface CommandUsage {
  name: string;
  /** Its words after `tabrika`; a line break where a long line is cut. */
  takes: string;
  does: string;
  /** What its own help says beside that. */
  more?: string;
}

export const isHelp = (word: string | undefined): boolean => word === '--help' || word === '-h';

/** Whether a command's words ask for its help: any of them, before `--`. */
export function asksHelp(words: readonly string[]): boolean {
  const end = words.indexOf('--');
  return words.slice(0, end === -1 ? undefined : end).some(isHelp);
}

/** Text in lines of at most `width` characters, the first `indent` of them blank. */
export function folded(text: string, width: number, indent: number): string {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && indent + line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line === '' ? word : `${line} ${word}`;
  }
  return [...lines, line].map((each) => `${' '.repeat(indent)}${each}`).join('\n');
}

const WIDTH = 116;

/** A command's own help: each way to use it, and what that does. */
export const usageText = (ways: readonly CommandUsage[]): string =>
  ways
    .map(({ takes, does, more }) =>
      [
        `usage: tabrika ${takes.replaceAll('\n', `\n${' '.repeat(16)}`)}`,
        folded(does, WIDTH, 2),
        ...(more === undefined ? [] : [folded(more, WIDTH, 2)]),
      ].join('\n'),
    )
    .join('\n\n');

export const installWay = (windows: boolean): CommandUsage => ({
  name: 'install',
  takes: `install [${Object.keys(INSTALLABLE).join('|')}] [--profile <folder>]`,
  does: `set Tabrika up on this ${windows ? 'PC' : 'Mac'} and in a browser (chrome by default), or in another profile of it (its folder, e.g. "Profile 1", from chrome://version)`,
  more: "It opens the browser, then waits up to 10 minutes for the person's clicks there: run it in the background or with a longer timeout, tell them the clicks it prints, and never make them yourself.",
});

const GUIDE: CommandUsage = {
  name: 'guide',
  takes: 'guide',
  does: "print the steps to install Tabrika on this computer, for an AI agent, with the clicks that stay the person's",
};

/** What this package prints when its own `install` or `guide` is asked for help; undefined for anything else. */
export function ownHelp(args: readonly string[], windows: boolean): string | undefined {
  const [first, ...rest] = args;
  const name = first === 'help' ? rest[0] : asksHelp(rest) ? first : undefined;
  const way = [installWay(windows), GUIDE].find((each) => each.name === name);
  return way === undefined ? undefined : usageText([way]);
}
