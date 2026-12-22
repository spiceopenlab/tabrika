// What `help`, `--help` and `-h` print on Tabrika's own driver, where agent-browser's own help cannot run: its commands,
// each with its words and flags, in agent-browser 0.45's grammar. Small on purpose: the commands work as agent-browser's
// do, so its documentation holds for them. commands.ts adds the line of what comes later.

/** The driver's commands and flags, a line or two each. */
export const HELP_LINES: readonly string[] = [
  "Tabrika's own driver: agent-browser 0.45's commands and text, run by Node where agent-browser cannot run.",
  '',
  '  open <url>                             go to a page (also goto, navigate); back, forward, reload',
  '  snapshot [-i] [-c] [-d <n>] [-s <css>] the page as a tree, a ref (@e1) on each element to act on',
  '  click <sel> [--button <b>] [--modifiers <m>]; dblclick <sel>; hover <sel>; focus <sel>',
  '  fill <sel> <text>                      clear a field, then put the text in it',
  '  type <sel> <text> [--clear] [--delay <ms>]',
  '  press <key>                            a key or a chord: Enter, Control+a (also key)',
  '  select <sel> <value…> [--by value|label]; check <sel>; uncheck <sel>',
  '  scroll [up|down|left|right] [<px>] [--selector <sel>]; scrollintoview <sel> (also scrollinto)',
  '  get text|html|value|count <sel>; get attr <sel> <name>; get title; get url',
  '  is visible|enabled|checked <sel>',
  "  read [--outline] [--filter <text>]     the page's text",
  '  wait <sel> [--state <s>] | <ms> | --text <t> | --url <u> | --load <l> | --fn <js>  [--timeout <ms>]',
  '  eval <js> [-b] [--stdin]               run JavaScript in the page, print its value',
  '  screenshot [<sel>] [<path>] [--full]',
  '  tab [list]; tab new [<url>] [--label <name>]; tab <tN>; tab close [<tN>]; tab keep live',
  '  dialog accept [<text>] | dismiss | status',
  '  session list; close; done; help',
  '',
  '<sel>: a ref of the last snapshot (@e3, e3, ref=e3) or a CSS selector (xpath=… too). `--` ends the flags.',
];

/** Words as lines of at most `width` characters, the first after `lead`. */
export function wrapped(lead: string, words: readonly string[], width = 116): string[] {
  const lines: string[] = [];
  let line = lead;
  for (const word of words) {
    if (line.length + word.length + 1 > width && line.trim() !== '') {
      lines.push(line.trimEnd());
      line = '  ';
    }
    line += `${line.endsWith(' ') ? '' : ' '}${word}`;
  }
  lines.push(line.trimEnd());
  return lines;
}
