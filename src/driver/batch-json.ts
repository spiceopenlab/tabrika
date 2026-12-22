// What `--json` says of each command that prints text alone, and `batch`, which runs several commands in one. A
// command may give its `data` itself; what the others print is read back here, by the command's name, into
// agent-browser 0.45's fields (test/driver/golden/a-json.txt). A command that is not listed gives its text (`text`),
// so a new one answers `--json` from its first day.
import { flagValue, has, strange } from './args.ts';
import { type BasicSession, tabData } from './basics.ts';
import { onElement } from './element-call.ts';
import { errorOf, jsonLine, noteOf, sorted, wantsJson } from './json.ts';
import { REFS, resolve } from './refs.ts';
import type { Call, Command, Output } from './types.ts';

/** What a command printed, as it is read back. */
interface Said {
  call: Call;
  /** What it printed, without the last line's end. */
  text: string;
  session: BasicSession;
}

type Shape = (said: Said) => unknown;

const DONE = '✓ Done';

/** The address of the page the current tab shows. */
const origin = async ({ session }: Said): Promise<string> => (await (await session.tabs.current()).where()).url;

/** The first word after the command, under this name. */
const target =
  (name: string): Shape =>
  ({ call }) => ({ [name]: call.words[0] ?? '' });
/** The words after the first, as one text. */
const afterFirst = ({ call }: Said): string => call.words.slice(1).join(' ');

/** A path a command says it saved, up to a note in brackets after it. */
const savedPath = (text: string): string | undefined =>
  / saved(?: to|:)? (.+?)(?: \([^)]*\))?$/m.exec(text.split('\n')[0] ?? '')?.[1];

const number = (word: string | undefined): number => Number(word ?? 0);

/** The lines `name: value`, as fields. */
const fields = (text: string): [string, string][] =>
  text.split('\n').flatMap((line) => {
    const colon = line.indexOf(':');
    const name = line.slice(0, Math.max(0, colon)).trimStart();
    return name === '' || /\s/.test(name) ? [] : [[name, line.slice(colon + 1).trimStart()] as [string, string]];
  });

/** The value `eval` printed: `undefined` is no JSON, and is said beside. */
const evaluated: Shape = async (said) => ({
  origin: await origin(said),
  ...(said.text === 'undefined' ? { result: null, unserializable: 'undefined' } : { result: JSON.parse(said.text) }),
});

/** The tab `tab new` opened, and how many the agent has now. */
const openedTab: Shape = async (said) => {
  const { tabs } = said.session;
  const { targetId } = await tabs.current();
  return { ...tabData(tabs, targetId), total: (await tabs.list()).length, url: await origin(said) };
};

const moved = ({ text }: Said) => ({ url: text });

/** The box and the ref of each element a marked picture names (`[1] @e1 heading "Sign up"`). */
async function marks({ text, session }: Said): Promise<Record<string, unknown>[]> {
  const tab = await session.tabs.current();
  const lines = text.split('\n').flatMap((line) => {
    const found = /^\s*\[(\d+)\] @(e\d+) (\S+)(?: (.*))?$/.exec(line);
    return found === null ? [] : [found];
  });
  return Promise.all(
    lines.map(async ([, n, ref = '', role, quoted]) => {
      const box = await resolve(tab, ref)
        .then((element) =>
          onElement(
            tab,
            element,
            `function () {
              const { x, y, width, height } = this.getBoundingClientRect();
              return Object.fromEntries(Object.entries({ x, y, width, height }).map(([side, px]) => [side, Math.round(px)]));
            }`,
          ),
        )
        .catch(() => undefined);
      const name = quoted === undefined ? undefined : unquoted(quoted);
      return { number: Number(n), ref, role, ...(name === undefined ? {} : { name }), ...(box ? { box } : {}) };
    }),
  );
}

const unquoted = (text: string): string => {
  try {
    return String(JSON.parse(text));
  } catch {
    return text;
  }
};

const waited: Shape = ({ call, text }) => {
  const asked = (flag: string) => flagValue(call, flag);
  if (has(call, '--download')) return { path: savedPath(text) ?? text };
  if (asked('--text') !== undefined) return { text: asked('--text'), waited: 'text' };
  if (asked('--url') !== undefined) return { url: text };
  if (asked('--load') !== undefined) return { state: asked('--load') };
  if (asked('--fn') !== undefined) return { result: text === 'undefined' ? null : JSON.parse(text) };
  const [word = ''] = call.words;
  if (/^\d+$/.test(word)) return { ms: Number(word), waited: 'timeout' };
  return { selector: word, waited: 'selector' };
};

const read: Shape = async (said) => {
  const url = await origin(said);
  const kind = has(said.call, '--outline') ? '-outline' : has(said.call, '--filter') ? '-filtered' : '';
  return {
    content: said.text,
    contentType: 'text/html',
    finalUrl: url,
    source: `active-tab-html${kind}`,
    truncated: false,
    url,
  };
};

/** The fields of each command's answer, by the command, or by the command and its first word. */
const SHAPES: Readonly<Record<string, Shape>> = {
  back: moved,
  forward: moved,
  reload: moved,
  pushstate: moved,
  'get url': moved,
  'get title': ({ text }) => ({ title: text }),
  'get text': async (said) => ({ origin: await origin(said), text: said.text }),
  'get html': ({ text }) => ({ html: text }),
  'get value': ({ text }) => ({ value: text }),
  // an attribute the element does not have is said as an action that went well
  'get attr': async (said) => ({ origin: await origin(said), value: said.text === DONE ? null : said.text }),
  'get count': ({ call, text }) => ({ count: Number(text), selector: call.words[1] ?? '' }),
  'get box': ({ text }) => Object.fromEntries(fields(text).map(([side, px]) => [side, Number(px)])),
  'get styles': ({ text }) => ({ styles: Object.fromEntries(fields(text)) }),
  'get cdp-url': ({ text }) => ({ cdpUrl: text }),
  is: async (said) => ({ origin: await origin(said), [said.call.words[0] ?? '']: said.text === 'true' }),
  eval: evaluated,
  'tab new': openedTab,
  snapshot: async (said) => ({
    origin: await origin(said),
    refs: Object.fromEntries([...REFS.entries()].map(([n, { role, name }]) => [`e${n}`, { role, name }])),
    removedRefs: [],
    snapshot: said.text,
  }),
  click: target('clicked'),
  dblclick: target('clicked'),
  tap: target('tapped'),
  swipe: target('swiped'),
  hover: target('hovered'),
  focus: target('focused'),
  check: target('checked'),
  uncheck: target('unchecked'),
  fill: target('filled'),
  type: (said) => ({ typed: afterFirst(said) }),
  press: target('pressed'),
  key: target('pressed'),
  keydown: target('keydown'),
  keyup: target('keyup'),
  'keyboard type': (said) => ({ typed: afterFirst(said) }),
  'keyboard inserttext': () => ({ inserted: true }),
  select: ({ call }) => ({ selected: call.words.slice(1) }),
  scroll: () => ({ scrolled: true }),
  scrollintoview: target('scrolled'),
  scrollinto: target('scrolled'),
  highlight: target('highlighted'),
  drag: ({ call }) => ({ dragged: true, source: call.words[0] ?? '', target: call.words[1] ?? '' }),
  'mouse move': ({ call }) => ({ moved: true, x: number(call.words[1]), y: number(call.words[2]) }),
  'mouse down': () => ({ pressed: true }),
  'mouse up': () => ({ released: true }),
  'mouse wheel': ({ call }) => ({ deltaX: number(call.words[2]), deltaY: number(call.words[1]), scrolled: true }),
  upload: ({ call }) => ({ selector: call.words[0] ?? '', uploaded: call.words.length - 1 }),
  download: ({ call, text }) => ({ path: savedPath(text) ?? call.words[1] ?? '' }),
  pdf: ({ call, text }) => ({ path: savedPath(text) ?? call.words[0] ?? '' }),
  screenshot: async (said) => ({
    path: savedPath(said.text),
    ...(has(said.call, '--annotate') ? { annotations: await marks(said) } : {}),
  }),
  'record start': ({ call }) => ({ path: call.words[1] ?? '', started: true }),
  'record stop': ({ text }) => {
    const frames = /(\d+) frames?/.exec(text)?.[1];
    return { path: savedPath(text), ...(frames === undefined ? {} : { frames: Number(frames) }) };
  },
  read,
  wait: waited,
};

/** What `--json` gives as a command's `data`: its own, or what its text says. An action whose page now waits on a
 * dialog says so too. */
export async function dataOf(call: Call, output: Output, session: BasicSession): Promise<unknown> {
  if (output.data !== undefined) return output.data;
  const text = output.stdout.replace(/\n$/, '');
  const key = `${call.name} ${call.words[0] ?? ''}`;
  const shape = Object.hasOwn(SHAPES, key)
    ? SHAPES[key]
    : Object.hasOwn(SHAPES, call.name)
      ? SHAPES[call.name]
      : undefined;
  const data = shape === undefined ? (text === DONE ? { done: true } : { text }) : await shape({ call, text, session });
  const asked = noteOf(output) !== undefined && session.tabs.waiting() !== undefined && /click$/.test(call.name);
  return asked ? { ...(data as Record<string, unknown>), dialogOpened: true } : data;
}

/** The words of a command written on one line, as a shell reads them: by spaces, a text in quotes whole, a character
 * after `\` as itself. A quote that is not closed runs to the end. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote = '';
  for (let at = 0; at < line.length; at++) {
    const character = line[at] ?? '';
    if (character === '\\' && quote !== "'" && at + 1 < line.length) {
      const next = line[++at] ?? '';
      // within double quotes, a `\` stays before a character it does not protect
      word = `${word ?? ''}${quote === '"' && !/["\\$`]/.test(next) ? '\\' : ''}${next}`;
    } else if (quote !== '') {
      if (character === quote) quote = '';
      else word = `${word ?? ''}${character}`;
    } else if (character === '"' || character === "'") {
      quote = character;
      word ??= '';
    } else if (/\s/.test(character)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = `${word ?? ''}${character}`;
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** The commands stdin holds, a JSON list of lists of words; or why it is none. */
function commandsIn(stdin: string): string[][] | string {
  let given: unknown;
  try {
    given = JSON.parse(stdin);
  } catch (error) {
    return `Invalid JSON input: ${(error as Error).message}. Expected an array of string arrays`;
  }
  const lists = Array.isArray(given) ? given : [undefined];
  if (!lists.every((list) => Array.isArray(list) && list.every((word) => typeof word === 'string'))) {
    return 'Invalid JSON input: not a list of commands. Expected an array of string arrays';
  }
  return lists as string[][];
}

/** Runs one command and gives what it printed, with its `data` when it is asked for. */
export type RunOne = (argv: readonly string[], call: Call, session: BasicSession, withData: boolean) => Promise<Output>;

/** The names of `close`, which ends the session: in a batch, this session alone. */
const CLOSES = new Set(['close', 'quit', 'exit']);
/** What `tabrika` or this driver answers outside the browser, and a batch does not take. */
const OUTSIDE = new Set(['session', 'skills', 'help', 'done']);

const BATCH_FLAGS = { '--bail': 'switch', '--omit-command': 'switch' } as const;

/** `batch [--bail] [--json] [--omit-command] "<command>" …`: the commands in turn, each one's answer after a blank line;
 * without a command, those of a JSON list on stdin. It fails when one of them did, and with `--bail` stops there. */
export const batchCommand = (runOne: RunOne): Command => ({
  flags: BATCH_FLAGS,
  whileDialog: true,
  async run(call, session) {
    const json = wantsJson(call.flags);
    // a flag it does not take is a command to agent-browser, and one it does not know
    const unknown = strange(call, BATCH_FLAGS);
    const typed = [...(unknown === undefined ? [] : [unknown]), ...call.words];
    const given = typed.length > 0 ? typed.map(shellWords) : commandsIn(call.stdin ?? '');
    if (typeof given === 'string') {
      return json
        ? {
            status: 1,
            stdout: jsonLine({
              error: `${given}, e.g. [["open", "https://example.com"], ["snapshot"]]`,
              success: false,
            }),
            stderr: '',
          }
        : { status: 1, stdout: '', stderr: `✗ ${given}.\n` };
    }
    let status = 0;
    const [stdout, stderr]: [string[], string[]] = [[], []];
    const answers: Record<string, unknown>[] = [];
    for (const [index, command] of given.entries()) {
      if (command.length === 0) continue; // a blank one runs nothing, and keeps its place
      const output = refusal(command) ?? (await runOne(command, call, session as BasicSession, json));
      if (output.status !== 0) status = 1;
      if (json) {
        const said = has(call, '--omit-command') ? { index } : { command };
        answers.push({ ...said, ...answerOf(output) });
      } else {
        // a command it would not run at all is named by its place, and has no answer to set apart
        const refusedLine = output.status !== 0 && !output.stderr.startsWith('✗ ');
        stdout.push(index === 0 || refusedLine ? '' : '\n', output.stdout);
        stderr.push(refusedLine ? `✗ Command ${index + 1}: ${output.stderr}` : output.stderr);
      }
      if (output.status !== 0 && has(call, '--bail')) break;
    }
    if (json) return { status, stdout: jsonLine(answers.map(sorted)), stderr: '' };
    return { status, stdout: stdout.join(''), stderr: stderr.join('') };
  },
});

/** What a batch does not run: itself, the session's own commands, and an end to every session. */
function refusal(command: readonly string[]): Output | undefined {
  const [name = ''] = command;
  const no = (...lines: string[]): Output => ({ status: 1, stdout: '', stderr: `${lines.join('\n')}\n` });
  if (name === 'batch') return no('✗ Not yet implemented: batch');
  if (OUTSIDE.has(name) || name.startsWith('-')) return no(`Unknown command: ${name}`);
  if (CLOSES.has(name) && command.includes('--all')) {
    return no(`${name} --all is only supported outside a batch`, 'Usage: agent-browser close [--all]');
  }
  return undefined;
}

function answerOf(output: Output): Record<string, unknown> {
  if (output.status !== 0) {
    const { error, type } = errorOf(output);
    return type === undefined ? { error, result: null, success: false } : { error, success: false };
  }
  const warning = noteOf(output);
  return { error: null, result: output.data ?? {}, success: true, ...(warning === undefined ? {} : { warning }) };
}
