// The commands on a page's elements: snapshot and its refs, and the input that acts on an element (click, dblclick,
// hover, focus, fill, type, press, select, check, uncheck, scroll, scrollintoview), with agent-browser 0.45's words,
// usage lines and refusals (test/driver/golden). Each finds its element through refs.ts, the one way a target is
// resolved; snapshot.ts and input.ts do the work. Registered in commands.ts.
import { flagValue, has } from './args.ts';
import * as input from './input.ts';
import { done, NotYet, printed, refused } from './output.ts';
import { type Resolved, refNumber, resolve } from './refs.ts';
import { snapshot } from './snapshot.ts';
import type { Call, Command, Output, Tab } from './types.ts';

/** A command's usage refusal when a word it needs is missing. */
const missing = (name: string, usage: string): Output =>
  refused(`Missing arguments for: ${name}`, `Usage: agent-browser ${usage}`);

/** The usage lines of the element commands, as agent-browser prints them. */
const USAGE = {
  snapshot: 'snapshot [options]',
  click:
    'click <selector> [--button <left|right|middle|back|forward>] [--modifiers <alt,control,meta,shift>] [--new-tab] [--human]',
  dblclick:
    'dblclick <selector> [--button <left|right|middle|back|forward>] [--modifiers <alt,control,meta,shift>] [--human]',
  fill: 'fill <selector> <text>',
  type: 'type <selector> <text> [--clear] [--delay <ms>]',
  press: 'press <key>',
  select: 'select <selector> <value...> [--by value|label]',
  scroll: 'scroll [direction] [amount] [--selector <sel>]',
} as const;

/** A command that acts on the element its first word names, with what it was given. */
function onElement(
  name: string,
  usage: string,
  flags: Readonly<Record<string, 'switch' | 'value'>>,
  act: (tab: Tab, element: Resolved, target: string, call: Call) => Promise<unknown>,
): Command {
  return {
    usage,
    flags,
    async run(call, session) {
      const [target] = call.words;
      if (target === undefined || target === '') return missing(name, usage);
      const tab = await session.tabs.current();
      const element = await resolve(tab, target);
      try {
        await act(tab, element, target, call);
        return done();
      } finally {
        input.done(tab, element);
      }
    },
  };
}

/** The modifiers `--modifiers` names (`control,shift`, `control+shift`), as the bits of an event. */
function modifiersOf(call: Call): number {
  const given = flagValue(call, '--modifiers');
  if (given === undefined || given === '') return 0;
  const names: Readonly<Record<string, string>> = {
    alt: 'Alt',
    control: 'Control',
    ctrl: 'Control',
    meta: 'Meta',
    cmd: 'Meta',
    command: 'Meta',
    shift: 'Shift',
  };
  return input.bits(
    given.split(/[,+]/).map((word) => {
      const name = names[word.trim().toLowerCase()];
      if (name === undefined) throw new NotYet(`--modifiers ${word}`, '0.26.0');
      return name;
    }),
  );
}

const CLICK_FLAGS = {
  '--button': 'value',
  '--modifiers': 'value',
  '--new-tab': 'switch',
  '--human': 'switch',
} as const;

/** `click` and `dblclick`: the pointer presses the element once or twice, where a person would. */
const clicking = (name: 'click' | 'dblclick', count: number): Command =>
  onElement(name, USAGE[name], CLICK_FLAGS, async (tab, element, target, call) => {
    if (has(call, '--new-tab')) throw new NotYet(`${name} --new-tab`, '0.26.0');
    const button = flagValue(call, '--button') ?? 'left';
    if (!Object.hasOwn(input.BUTTONS, button)) throw new NotYet(`${name} --button ${button}`, '0.26.0');
    await input.click(tab, element, target, { button, count, modifiers: modifiersOf(call) });
  });

/** The words after the target, as one text. */
const textOf = (call: Call): string => call.words.slice(1).join(' ');

/** `snapshot [-i] [-c] [-d <n>] [-s <css>]`. */
const SNAPSHOT: Command = {
  usage: USAGE.snapshot,
  flags: {
    '-i': 'switch',
    '--interactive': 'switch',
    '-c': 'switch',
    '--compact': 'switch',
    '-d': 'value',
    '--depth': 'value',
    '-s': 'value',
    '--selector': 'value',
    '-u': 'switch',
    '--urls': 'switch',
    '--delta': 'switch',
    '--full': 'switch',
  },
  async run(call, session) {
    for (const later of ['-u', '--urls', '--delta', '--full']) {
      if (has(call, later)) throw new NotYet(`snapshot ${later}`, '0.26.0');
    }
    let depth: number | undefined;
    if (has(call, '-d', '--depth')) {
      const given = flagValue(call, '-d', '--depth') ?? '';
      if (given === '') return missing('snapshot --depth', USAGE.snapshot);
      if (!/^\d+$/.test(given)) {
        return refused(`--depth expects an integer, got '${given}'`, `Usage: agent-browser ${USAGE.snapshot}`);
      }
      depth = Number(given);
    }
    const selector = flagValue(call, '-s', '--selector');
    const tab = await session.tabs.current();
    const lines = await snapshot(tab, {
      interactive: has(call, '-i', '--interactive'),
      compact: has(call, '-c', '--compact'),
      ...(depth === undefined ? {} : { depth }),
      ...(selector === undefined ? {} : { selector }),
    });
    return printed(...lines);
  },
};

/** `press <key>`: a key, or a chord (`Control+Shift+ArrowLeft`), to the focused element. */
const PRESS: Command = {
  usage: USAGE.press,
  async run(call, session) {
    const [key] = call.words;
    if (key === undefined || key === '') return missing(call.name, USAGE.press);
    const tab = await session.tabs.current();
    await input.acting(tab, () => input.pressKeys(tab, key));
    return done();
  },
};

/** `select <target> <value…> [--by value|label]`. */
const SELECT: Command = {
  usage: USAGE.select,
  flags: { '--by': 'value' },
  async run(call, session) {
    const [target, ...values] = call.words;
    if (target === undefined || target === '' || values.length === 0) return missing('select', USAGE.select);
    const by = flagValue(call, '--by');
    if (by !== undefined && by !== 'value' && by !== 'label') {
      return refused(`--by must be 'value' or 'label', got '${by}'`, `Usage: agent-browser ${USAGE.select}`);
    }
    const tab = await session.tabs.current();
    const element = await resolve(tab, target);
    try {
      await input.select(tab, element, target, values, by ?? 'either');
    } finally {
      input.done(tab, element);
    }
    return done();
  },
};

/** The ways `scroll` goes, as pixels to the right and down per pixel asked. */
const DIRECTIONS: Readonly<Record<string, readonly [number, number]>> = {
  up: [0, -1],
  down: [0, 1],
  left: [-1, 0],
  right: [1, 0],
};

/** `scroll [direction] [amount] [--selector <sel>]`: the page, or an element, by 300 pixels unless told. */
const SCROLL: Command = {
  usage: USAGE.scroll,
  flags: { '-s': 'value', '--selector': 'value' },
  async run(call, session) {
    const [direction = 'down', amount] = call.words;
    const way = Object.hasOwn(DIRECTIONS, direction) ? DIRECTIONS[direction] : undefined;
    if (way === undefined) {
      return refused(`Invalid scroll direction: ${direction}`, `Usage: agent-browser ${USAGE.scroll}`);
    }
    const pixels = Number.parseInt(amount ?? '', 10);
    const by = Number.isNaN(pixels) ? 300 : pixels;
    const tab = await session.tabs.current();
    const selector = flagValue(call, '-s', '--selector');
    if (selector === undefined) {
      await input.scroll(tab, way[0] * by, way[1] * by);
      return done();
    }
    const element = await resolve(tab, selector);
    try {
      await input.scroll(tab, way[0] * by, way[1] * by, element);
    } finally {
      input.done(tab, element);
    }
    return done();
  },
};

const FILL = onElement('fill', USAGE.fill, {}, (tab, element, target, call) =>
  input.fill(tab, element, target, textOf(call)),
);

const TYPE = onElement(
  'type',
  USAGE.type,
  { '--clear': 'switch', '--delay': 'value' },
  (tab, element, target, call) => {
    const delay = Number(flagValue(call, '--delay') ?? 0);
    return input.type(tab, element, target, textOf(call), {
      clear: has(call, '--clear'),
      delayMs: Number.isFinite(delay) && delay > 0 ? delay : 0,
    });
  },
);

const HOVER = onElement('hover', 'hover <selector>', {}, (tab, element, target) =>
  input.hover(tab, element, target, refNumber(target) !== undefined),
);

const FOCUS = onElement('focus', 'focus <selector>', {}, (tab, element) => input.focusOn(tab, element));

const checking = (name: 'check' | 'uncheck', want: boolean): Command =>
  onElement(name, `${name} <selector>`, {}, (tab, element, target) => input.setChecked(tab, element, target, want));

const SCROLL_INTO_VIEW = onElement('scrollintoview', 'scrollintoview <selector>', {}, (tab, element) =>
  input.scrollIntoView(tab, element),
);

/** The element commands, by name. */
export const ELEMENT_COMMANDS: Readonly<Record<string, Command>> = {
  snapshot: SNAPSHOT,
  click: clicking('click', 1),
  dblclick: clicking('dblclick', 2),
  hover: HOVER,
  focus: FOCUS,
  fill: FILL,
  type: TYPE,
  press: PRESS,
  key: PRESS,
  select: SELECT,
  check: checking('check', true),
  uncheck: checking('uncheck', false),
  scroll: SCROLL,
  scrollintoview: SCROLL_INTO_VIEW,
  scrollinto: SCROLL_INTO_VIEW,
};
