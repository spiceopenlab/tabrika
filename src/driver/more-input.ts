// The rest of a person's input, in agent-browser 0.45's words (test/driver/golden, b-*.txt): a drag from one element
// to another; the mouse itself (move, down, up, wheel), pressing where the last command left the pointer; keys typed
// where the focus is, and keys held; a finger's tap and swipe; an element outlined for the person to see; and files put
// in a form's file field. Where agent-browser says Done of something that did not happen, these say so instead: a drag
// or a tap on an element that is hidden or disabled, and more files than a field takes.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { flagValue, has } from './args.ts';
import { onThisComputer } from './files.ts';
import { boxInView } from './frame-geometry.ts';
import { acting, bits, chord, keyEvents, done as letGo, MODIFIERS, reach, typeText } from './input.ts';
import { done, Failure, oneLine, refused } from './output.ts';
import {
  type Glide,
  glide,
  heldKeys,
  holdKey,
  moveTo,
  type Point,
  pointerAt,
  pressButton,
  releaseButton,
} from './pointer.ts';
import { callOn, type Resolved, resolve } from './refs.ts';
import type { Call, Command, Output, Tab } from './types.ts';

/** A command's usage refusal when a word it needs is missing. */
const missing = (name: string, usage: string): Output =>
  refused(`Missing arguments for: ${name}`, `Usage: agent-browser ${usage}`);

/** An action that went well, and what `--json` says of it. */
const did = (data: Record<string, unknown>): Output => ({ ...done(), data });

/** How each element is reached before a drag or a tap: as for a click. */
const AS_CLICK = { refuse: true, hitTest: true, verb: 'click' } as const;
/** How many moves a drag makes from its start to its end, as agent-browser's. */
const DRAG_STEPS = 10;

/** Finds the element a target names, does something with it, and lets it go. */
async function withElement<T>(tab: Tab, target: string, act: (element: Resolved) => Promise<T>): Promise<T> {
  const element = await resolve(tab, target);
  try {
    return await act(element);
  } finally {
    letGo(tab, element);
  }
}

/** Where the tab shows the element now, the pages around its frame counted: asked of the browser, not of the page,
 * whose scripts could answer otherwise. */
async function placeOf(tab: Tab, { objectId, frame }: Resolved): Promise<Point> {
  const { x, y } = (await boxInView(tab, { objectId, ...(frame === undefined ? {} : { frame }) })) ?? { x: 0, y: 0 };
  return { x, y };
}

const samePoint = (a: Point, b: Point) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;

/** Drags one element to another: both are checked before the button goes down, so a drag that cannot arrive never
 * starts. When the target is out of the view with the source in it, the page scrolls to it with the drag under way, as
 * a person's does at the edge of the window. */
async function drag(tab: Tab, source: string, target: string, human: boolean): Promise<void> {
  await withElement(tab, source, (from) =>
    withElement(tab, target, async (to) => {
      await reach(tab, from, source, AS_CLICK);
      let end = await reach(tab, to, target, AS_CLICK);
      const seen = await placeOf(tab, to);
      const start = await reach(tab, from, source, AS_CLICK);
      // going back to the source may have scrolled the target away
      const scrolled = !samePoint(seen, await placeOf(tab, to));
      await acting(tab, async () => {
        await moveTo(tab, start.x, start.y);
        await pressButton(tab);
        try {
          if (scrolled) {
            // the drag begins where the source is; only then does the page scroll to the target
            await glide(tab, { x: start.x + 6, y: start.y + 6 }, { steps: 2 });
            end = await reach(tab, to, target, { refuse: false, hitTest: false, verb: 'click' });
          }
          await glide(tab, end, human ? { human: true } : { steps: DRAG_STEPS });
        } finally {
          await releaseButton(tab);
        }
      });
    }),
  );
}

const DRAG: Command = {
  usage: 'drag <source> <target> [--human]',
  flags: { '--human': 'switch' },
  async run(call, session) {
    const [source, target] = call.words;
    if (!source || !target) return missing('drag', 'drag <source> <target> [--human]');
    await drag(await session.tabs.current(), source, target, has(call, '--human'));
    return did({ dragged: true, source, target });
  },
};

/** `tap <selector>`: a finger down and up where a click would land. */
const TAP: Command = {
  usage: 'tap <selector>',
  async run(call, session) {
    const [target] = call.words;
    if (!target) return missing('tap', 'tap <selector>');
    const tab = await session.tabs.current();
    await withElement(tab, target, async (element) => {
      const { x, y } = await reach(tab, element, target, AS_CLICK);
      await acting(tab, async () => {
        await touch(tab, 'touchStart', { x, y });
        await touch(tab, 'touchEnd');
      });
    });
    return did({ tapped: target });
  },
};

/** One event of a finger on the page: where it is, or that it left. */
const touch = (tab: Tab, type: 'touchStart' | 'touchMove' | 'touchEnd', at?: Point) =>
  tab.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: at === undefined ? [] : [{ x: at.x, y: at.y }],
    modifiers: heldKeys(tab),
  });

/** Where a finger goes for each way of `swipe`: with the page's content, so a swipe up scrolls down. */
const SWIPES: Readonly<Record<string, Point>> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};
const SWIPE_USAGE = 'swipe <up|down|left|right> [distance]';
const SWIPE_STEPS = 10;

/** `swipe <direction> [distance]`: a finger drawn across the middle of the view, by 300 pixels unless told. */
const SWIPE: Command = {
  usage: SWIPE_USAGE,
  async run(call, session) {
    const [direction, distance] = call.words;
    if (direction === undefined) return missing('swipe', SWIPE_USAGE);
    const way = Object.hasOwn(SWIPES, direction) ? SWIPES[direction] : undefined;
    if (way === undefined)
      return refused(`Invalid swipe direction: ${direction}`, `Usage: agent-browser ${SWIPE_USAGE}`);
    const given = Number.parseInt(distance ?? '', 10);
    const by = Number.isNaN(given) ? 300 : given;
    const tab = await session.tabs.current();
    const [width, height] = (await tab.evaluate('[innerWidth, innerHeight]')) as [number, number];
    // from one side of the middle to the other, so that the whole way is inside the view when it can be
    const start = { x: width / 2 - (way.x * by) / 2, y: height / 2 - (way.y * by) / 2 };
    await acting(tab, async () => {
      await touch(tab, 'touchStart', start);
      for (let step = 1; step <= SWIPE_STEPS; step++) {
        const part = (by * step) / SWIPE_STEPS;
        await touch(tab, 'touchMove', { x: start.x + way.x * part, y: start.y + way.y * part });
        await new Promise((next) => setTimeout(next, 16));
      }
      await touch(tab, 'touchEnd');
    });
    return did({ swiped: direction });
  },
};

const MOUSE_WORDS = ['move', 'down', 'up', 'wheel'];
const MOVE_USAGE = 'mouse move <x> <y>';
const PATH_USAGE = `${MOVE_USAGE} [--duration <ms>] [--steps <n>] [--seed <n>]`;

/** A number as the mouse takes it: whole or not, `1e2` too, never `NaN`; undefined for anything else. */
const finite = (word: string): number | undefined =>
  /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(word) ? Number(word) : undefined;

/** The coordinates or distances among a mouse command's words, or the refusal of one that is no number. */
function numbers(names: readonly string[], words: readonly string[], usage: string): number[] | Output {
  const read: number[] = [];
  for (const [at, name] of names.entries()) {
    const word = words[at];
    if (word === undefined) break;
    const value = finite(word);
    if (value === undefined) {
      return refused(`${name} expects a finite number, got '${word}'`, `Usage: agent-browser ${usage}`);
    }
    read.push(value);
  }
  return read;
}

/** How `mouse move` goes, from its flags, or the refusal of one. */
function glideOf(call: Call): Glide | Output {
  const how: { steps?: number; durationMs?: number; seed?: number; human?: boolean } = {};
  for (const [flag, name] of [
    ['--duration', 'durationMs'],
    ['--steps', 'steps'],
    ['--seed', 'seed'],
  ] as const) {
    if (!has(call, flag)) continue;
    const given = flagValue(call, flag) ?? '';
    if (given === '') return missing(`mouse move ${flag}`, PATH_USAGE);
    if (!/^\d+$/.test(given)) {
      return refused(`${flag} expects a non-negative integer, got '${given}'`, `Usage: agent-browser ${PATH_USAGE}`);
    }
    how[name] = Number(given);
  }
  if (has(call, '--human')) how.human = true;
  return how;
}

/** `mouse move <x> <y>`, `mouse down|up [button]`, `mouse wheel [dy] [dx]`: the pointer itself. */
const MOUSE: Command = {
  usage: 'mouse <move|down|up|wheel> [args...]',
  flags: { '--duration': 'value', '--steps': 'value', '--seed': 'value', '--human': 'switch' },
  dashWords: true,
  async run(call, session) {
    const [word, ...rest] = call.words;
    switch (word) {
      case undefined:
        return missing('mouse', 'mouse <move|down|up|wheel> [args...]');
      case 'move': {
        if (rest.length < 2) return missing('mouse move', MOVE_USAGE);
        const at = numbers(['mouse move x', 'mouse move y'], rest, MOVE_USAGE);
        if (!Array.isArray(at)) return at;
        if (rest[2] !== undefined) {
          return refused(`unexpected argument '${rest[2]}'`, `Usage: agent-browser ${PATH_USAGE} [--human]`);
        }
        const how = glideOf(call);
        if ('status' in how) return how;
        const [x = 0, y = 0] = at;
        const tab = await session.tabs.current();
        await acting(tab, () => (Object.keys(how).length === 0 ? moveTo(tab, x, y) : glide(tab, { x, y }, how)));
        return did({ moved: true, x, y });
      }
      case 'down':
      case 'up': {
        const tab = await session.tabs.current();
        const [button = 'left'] = rest;
        if (word === 'down') await acting(tab, () => pressButton(tab, button));
        else await acting(tab, () => releaseButton(tab, button));
        return did(word === 'down' ? { pressed: true } : { released: true });
      }
      case 'wheel': {
        const by = numbers(['mouse wheel deltaY', 'mouse wheel deltaX'], rest, 'mouse wheel [deltaY] [deltaX]');
        if (!Array.isArray(by)) return by;
        const [deltaY = 100, deltaX = 0] = by;
        const tab = await session.tabs.current();
        const { x, y } = pointerAt(tab);
        await tab.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX,
          deltaY,
          modifiers: heldKeys(tab),
        });
        return did({ scrolled: true, deltaX, deltaY });
      }
      default:
        return refused(`Unknown subcommand: ${word}`, `Valid options: ${MOUSE_WORDS.join(', ')}`);
    }
  },
};

/** `keyboard type <text>`: keys pressed one by one where the focus is; `keyboard inserttext <text>`: the text put there
 * at once, with no key. agent-browser puts in both as text, though its help promises key events for `type`: a page
 * that listens to its keys hears these. */
const KEYBOARD: Command = {
  usage: 'keyboard <type|inserttext> <text>',
  dashWords: true,
  async run(call, session) {
    const [word, ...rest] = call.words;
    if (word === undefined) return missing('keyboard', 'keyboard <type|inserttext> <text>');
    if (word !== 'type' && word !== 'inserttext') {
      return refused(`Unknown subcommand: ${word}`, 'Valid options: type, inserttext');
    }
    if (rest.length === 0) return missing(`keyboard ${word}`, `keyboard ${word} <text>`);
    const text = rest.join(' ');
    const tab = await session.tabs.current();
    if (word === 'type') await acting(tab, () => typeText(tab, text));
    else await acting(tab, async () => void (await tab.send('Input.insertText', { text })));
    return did(word === 'type' ? { typed: text } : { inserted: true });
  },
};

/** `keydown <key>` and `keyup <key>`: a key goes down and stays, or comes up. A modifier held counts for every key and
 * click until `keyup`; of a chord (`Control+a`) each key goes down in order, and up in the reverse one. */
const holding = (name: 'keydown' | 'keyup'): Command => ({
  usage: `${name} <key>`,
  dashWords: true,
  async run(call, session) {
    const [spec] = call.words;
    if (!spec) return missing(name, `${name} <key>`);
    const { modifiers, key } = chord(spec);
    const keys = [...modifiers.map((each) => MODIFIERS[each]?.key ?? key), key];
    const tab = await session.tabs.current();
    await acting(tab, async () => {
      for (const each of name === 'keydown' ? keys : keys.reverse()) {
        const bit = bits([each.key]);
        if (bit !== 0) holdKey(tab, each.key, bit, name === 'keydown');
        const [down, up] = keyEvents(each, heldKeys(tab));
        await tab.send('Input.dispatchKeyEvent', (name === 'keydown' ? down : up) ?? {});
      }
    });
    return did({ [name]: spec });
  },
});

/** Runs in the page: the element outlined in red for three seconds. An animation, not a style: the page's own markup
 * is never written, so nothing is left behind and a second highlight cannot keep the first one's outline. */
function outline(this: Element): void {
  const red = { outline: '2px solid red', outlineOffset: '2px' };
  this.animate([red, red], { duration: 3000 });
}

const HIGHLIGHT: Command = {
  usage: 'highlight <selector>',
  async run(call, session) {
    const [target] = call.words;
    if (!target) return missing('highlight', 'highlight <selector>');
    const tab = await session.tabs.current();
    await withElement(tab, target, (element) => callOn(tab, element.objectId, outline));
    return did({ highlighted: target });
  },
};

/** Runs in the page: whether the element is a file field, and whether it takes several files. */
function fileField(this: Element): { tag: string; type: string; file: boolean; several: boolean } {
  const input = this instanceof HTMLInputElement ? this : undefined;
  return {
    tag: this.tagName.toLowerCase(),
    type: input?.type ?? '',
    file: input?.type === 'file',
    several: input?.multiple === true || input?.webkitdirectory === true,
  };
}

/** A file's path as `upload` takes it: from the caller's folder, `~` being the caller's home; never on another
 * computer. */
export function uploadPath(word: string, cwd: string, home = homedir()): string {
  onThisComputer(word);
  const path = word === '~' ? home : /^~[\\/]/.test(word) ? join(home, word.slice(2)) : word;
  return isAbsolute(path) ? path : resolvePath(cwd, path);
}

/** `upload <selector> <files...>`: the files are the form's, as if chosen in its window; none clears the field. */
const UPLOAD: Command = {
  usage: 'upload <selector> <files...>',
  dashWords: true,
  async run(call, session) {
    const [target, ...words] = call.words;
    if (!target) return missing('upload', 'upload <selector> <files...>');
    const files = words.map((word) => uploadPath(word, call.cwd));
    for (const file of files) {
      if (statSync(file, { throwIfNoEntry: false }) === undefined) {
        throw new Failure(`file_not_found: ${file} does not exist`);
      }
    }
    const tab = await session.tabs.current();
    await withElement(tab, target, async (element) => {
      const field = await callOn<ReturnType<typeof fileField>>(tab, element.objectId, fileField);
      if (!field.file) {
        const named = field.type === '' ? field.tag : `${field.tag} type=${field.type}`;
        throw new Failure(`not_file_input: '${target}' matched <${oneLine(named)}>, not an <input type=file>`);
      }
      // agent-browser gives such a field the first file, drops the others and says Done
      if (files.length > 1 && !field.several) {
        throw new Failure(`not_multiple: ${files.length} files given but '${target}' takes one file`);
      }
      await acting(tab, async () => {
        await tab.send('DOM.setFileInputFiles', { files, objectId: element.objectId });
      });
    });
    return did({ uploaded: files.length, selector: target });
  },
};

export const MORE_INPUT: Readonly<Record<string, Command>> = {
  drag: DRAG,
  tap: TAP,
  swipe: SWIPE,
  mouse: MOUSE,
  keyboard: KEYBOARD,
  keydown: holding('keydown'),
  keyup: holding('keyup'),
  highlight: HIGHLIGHT,
  upload: UPLOAD,
};
