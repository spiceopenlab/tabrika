// The commands on a page's elements: snapshot and its refs, and the input that acts on an element (click, dblclick,
// hover, focus, fill, type, press, select, check, uncheck, scroll, scrollintoview), with agent-browser 0.45's words,
// usage lines and refusals (test/driver/golden). Each finds its element through refs.ts, the one way a target is
// resolved; snapshot.ts and input.ts do the work. Registered in commands.ts.
import { flagValue, has } from './args.ts';
import type { BasicSession } from './basics.ts';
import { deltaOf, keepLast } from './delta.ts';
import * as input from './input.ts';
import { done, Failure, oneLine, printed, refused } from './output.ts';
import { BUTTONS } from './pointer.ts';
import { callOn, type Resolved, refNumber, resolve } from './refs.ts';
import { readPage } from './snapshot.ts';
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
  dashWords = false,
): Command {
  return {
    usage,
    flags,
    dashWords,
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

/** The modifiers `--modifiers` takes, by the names agents give them. */
const MODIFIER_NAMES: Readonly<Record<string, string>> = {
  alt: 'Alt',
  control: 'Control',
  ctrl: 'Control',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  shift: 'Shift',
};

/** What `--modifiers` names (`control,shift`, `control+shift`). */
const modifierWords = (call: Call): string[] => {
  const given = flagValue(call, '--modifiers') ?? '';
  return given === '' ? [] : given.split(/[,+]/).map((word) => word.trim().toLowerCase());
};

const DBLCLICK_FLAGS = { '--button': 'value', '--modifiers': 'value', '--human': 'switch' } as const;
const CLICK_FLAGS = { ...DBLCLICK_FLAGS, '--new-tab': 'switch' } as const;

/** Runs in the page: where a link goes; null for any other element. */
function linkOf(this: Element): string | null {
  return this.hasAttribute('href') ? String((this as HTMLAnchorElement).href ?? '') || null : null;
}

/** Where a link may take a new tab: a page of the web, or an empty one. The address is the page's to choose, so a file
 * of the person's, a script or a page of the browser's own is refused. */
const OPENS = /^(https?:\/\/|about:blank$)/i;

/** `click <link> --new-tab`: its page opens in a new tab, which becomes the current one; it says the page's address. */
async function openedLink(call: Call, session: BasicSession): Promise<Output> {
  const [target = ''] = call.words;
  const from = await session.tabs.current();
  const element = await resolve(from, target);
  // the page chose the address: who it is decides whether a sign-in goes with it
  const frames = await from.frames?.now();
  const by = (element.frame === undefined ? frames?.values().next().value : frames?.get(element.frame))?.origin ?? '';
  let href: string | null;
  try {
    href = await callOn<string | null>(from, element.objectId, linkOf);
  } finally {
    input.done(from, element);
  }
  if (href === null) {
    throw new Failure(`Element '${target}' does not have an href attribute. --new-tab only works on links.`);
  }
  if (!OPENS.test(href)) {
    const kind = oneLine(href.split(':', 1)[0] ?? '').slice(0, 40);
    throw new Failure(`Element '${target}' links to a ${kind}: address. --new-tab only opens http and https ones.`);
  }
  const tab = await session.tabs.go(href, await session.tabs.opened(), by);
  const { url } = await tab.where();
  return { ...printed(oneLine(url)), data: { clicked: target, newTab: true, url } };
}

/** `click` and `dblclick`: the pointer presses the element once or twice, where a person would. */
function clicking(name: 'click' | 'dblclick', count: number): Command {
  const flags = name === 'click' ? CLICK_FLAGS : DBLCLICK_FLAGS;
  const pointed = onElement(name, USAGE[name], flags, async (tab, element, target, call) => {
    const modifiers = input.bits(modifierWords(call).map((word) => MODIFIER_NAMES[word] ?? ''));
    const button = flagValue(call, '--button') ?? 'left';
    await input.click(tab, element, target, { button, count, modifiers, human: has(call, '--human') });
  });
  return {
    ...pointed,
    async run(call, session) {
      const usage = `Usage: agent-browser ${USAGE[name]}`;
      const button = flagValue(call, '--button') ?? 'left';
      if (!Object.hasOwn(BUTTONS, button)) {
        return refused(`Unknown mouse button '${button}'. Use left, right, middle, back, or forward`, usage);
      }
      const unknown = modifierWords(call).find((word) => !Object.hasOwn(MODIFIER_NAMES, word));
      if (unknown !== undefined) {
        return refused(`Unknown modifier '${unknown}'. Use alt, control, meta, or shift`, usage);
      }
      if (has(call, '--new-tab') && call.words[0]) return openedLink(call, session as BasicSession);
      return pointed.run(call, session);
    },
  };
}

/** The words after the target, as one text. */
const textOf = (call: Call): string => call.words.slice(1).join(' ');

/** `snapshot [-i] [-c] [-d <n>] [-s <css>] [-u] [--delta] [--full]`. */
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
    const options = {
      interactive: has(call, '-i', '--interactive'),
      compact: has(call, '-c', '--compact'),
      urls: has(call, '-u', '--urls'),
      ...(depth === undefined ? {} : { depth }),
      ...(selector === undefined ? {} : { selector }),
    };
    const read = await readPage(tab, options);
    read.keep();
    const { now, before } = keepLast(tab, read, options);
    if (!has(call, '--delta')) return printed(...read.lines);
    const { lines, data } = deltaOf(now, before, has(call, '--full'));
    return { ...printed(...lines), data: { origin: (await tab.where()).url, snapshot: data } };
  },
};

/** `press <key>`: a key, or a chord (`Control+Shift+ArrowLeft`), to the focused element. */
const PRESS: Command = {
  usage: USAGE.press,
  dashWords: true,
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
  dashWords: true,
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

const FILL = onElement(
  'fill',
  USAGE.fill,
  {},
  (tab, element, target, call) => input.fill(tab, element, target, textOf(call)),
  true,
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
  true,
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
