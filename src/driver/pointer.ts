// The agent's hands on each tab: where its pointer is, which of its buttons are down, and which modifier keys `keydown`
// holds. A click, a hover, a drag and `mouse move` all move the one pointer, so `mouse down` presses where the last of
// them left it; a button or a key held stays so for every command until it is let go, as on a real mouse and keyboard.
// A move goes at once, or along a path (`--steps`, `--duration`, `--human`): slow to start and to stop, as agent-browser
// 0.45 moves it.
import type { Message } from './attached-tab.ts';
import type { Tab } from './types.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The pointer's buttons, and the bit each sets in an event's `buttons`. */
export const BUTTONS: Readonly<Record<string, number>> = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };

/** A place in the tab's view, in CSS pixels from its top left corner. */
export interface Point {
  x: number;
  y: number;
}

/** What the agent holds in a tab. */
interface Hands extends Point {
  /** The buttons down, in the order they went down. */
  buttons: Set<string>;
  /** The bits of the modifier keys `keydown` holds, by the key's name. */
  keys: Map<string, number>;
}

const hands = new WeakMap<Tab, Hands>();

function handsOn(tab: Tab): Hands {
  let own = hands.get(tab);
  if (own === undefined) {
    own = { x: 0, y: 0, buttons: new Set(), keys: new Map() };
    hands.set(tab, own);
  }
  return own;
}

/** Where the pointer is: the top left corner until something moves it. */
export function pointerAt(tab: Tab): Point {
  const { x, y } = handsOn(tab);
  return { x, y };
}

/** The `modifiers` bits of the keys held. */
export function heldKeys(tab: Tab): number {
  return [...handsOn(tab).keys.values()].reduce((sum, bit) => sum | bit, 0);
}

/** Holds a modifier key, or lets it go. */
export function holdKey(tab: Tab, name: string, bit: number, down: boolean): void {
  if (down) handsOn(tab).keys.set(name, bit);
  else handsOn(tab).keys.delete(name);
}

/** The buttons held, as an event says them: the last one down, and the bits of all. */
function heldButtons(tab: Tab): { button?: string; buttons?: number } {
  const down = [...handsOn(tab).buttons];
  const last = down.at(-1);
  if (last === undefined) return {};
  return { button: last, buttons: down.reduce((sum, name) => sum | (BUTTONS[name] ?? 0), 0) };
}

/** Whether a button is held down in a tab. */
export const isHolding = (tab: Tab): boolean => handsOn(tab).buttons.size > 0;

/** The keys held, as an event says them, with those of the command itself. */
function withKeys(tab: Tab, modifiers?: number): { modifiers?: number } {
  const all = (modifiers ?? 0) | heldKeys(tab);
  return modifiers === undefined && all === 0 ? {} : { modifiers: all };
}

/** Moves the pointer to a point at once; the buttons and keys held go with it. */
export async function moveTo(tab: Tab, x: number, y: number, modifiers?: number): Promise<void> {
  Object.assign(handsOn(tab), { x, y });
  await tab.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    ...heldButtons(tab),
    ...withKeys(tab, modifiers),
  });
}

/** Presses a button where the pointer is, and holds it; `none` presses none. */
export async function pressButton(tab: Tab, button = 'left', clickCount = 1, modifiers = 0): Promise<void> {
  const own = handsOn(tab);
  if (Object.hasOwn(BUTTONS, button)) own.buttons.add(button);
  try {
    await tab.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: own.x,
      y: own.y,
      button,
      buttons: heldButtons(tab).buttons ?? 0,
      clickCount,
      modifiers: modifiers | heldKeys(tab),
    });
  } catch (error) {
    // a button the browser refused is not down
    own.buttons.delete(button);
    throw error;
  }
}

/** Lets a button go where the pointer is. */
export async function releaseButton(tab: Tab, button = 'left', clickCount = 1, modifiers = 0): Promise<void> {
  const own = handsOn(tab);
  own.buttons.delete(button);
  await tab.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: own.x,
    y: own.y,
    button,
    buttons: heldButtons(tab).buttons ?? 0,
    clickCount,
    modifiers: modifiers | heldKeys(tab),
  });
}

/** What lets go of all the agent holds in a tab: its buttons outside the page, where that is a click on nothing. */
export function lettingGo(tab: Tab): Message[] {
  const { buttons, keys } = handsOn(tab);
  const released = [...buttons].map(
    (button): Message => [
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: -1, y: -1, button, buttons: 0, clickCount: 1 },
    ],
  );
  return [...released, ...[...keys.keys()].map((key): Message => ['Input.dispatchKeyEvent', { type: 'keyUp', key }])];
}

/** Moves the pointer to a point, then presses and releases a button there, once or twice; `human` takes it there along
 * a path. */
export async function clickAt(
  tab: Tab,
  x: number,
  y: number,
  {
    button = 'left',
    count = 1,
    modifiers = 0,
    human = false,
  }: { button?: string; count?: number; modifiers?: number; human?: boolean } = {},
): Promise<void> {
  if (human) await glide(tab, { x, y }, { human: true });
  await moveTo(tab, x, y, modifiers);
  for (let clickCount = 1; clickCount <= count; clickCount++) {
    await pressButton(tab, button, clickCount, modifiers);
    await releaseButton(tab, button, clickCount, modifiers);
  }
}

/** How a move goes: in how many steps, over how long, and whether along a hand's curve, which `seed` makes the same
 * each time. */
export interface Glide {
  steps?: number;
  durationMs?: number;
  human?: boolean;
  seed?: number;
}

/** One frame of a 60 Hz screen: how long a step takes when nothing says. */
const FRAME_MS = 1000 / 60;
/** The most steps a move takes, as agent-browser caps it. */
export const MAX_STEPS = 240;

/** A row of numbers from 0 to 1 that a seed alone decides (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** The points a move goes through, the last one its end: slow at both ends, and with `random` bent to one side, as a
 * hand's is. */
export function pathOf(from: Point, to: Point, steps: number, random?: () => number): Point[] {
  const across = { x: to.x - from.x, y: to.y - from.y };
  const bend = random === undefined ? 0 : (random() - 0.5) * 0.3;
  return Array.from({ length: steps }, (_, at) => {
    const done = (at + 1) / steps;
    if (done === 1) return { x: to.x, y: to.y };
    const eased = done * done * (3 - 2 * done);
    const aside = bend * Math.sin(Math.PI * done);
    return { x: from.x + across.x * eased - across.y * aside, y: from.y + across.y * eased + across.x * aside };
  });
}

/** Moves the pointer to a point along a path. */
export async function glide(tab: Tab, to: Point, { steps, durationMs, human = false, seed }: Glide): Promise<void> {
  const from = pointerAt(tab);
  const far = Math.hypot(to.x - from.x, to.y - from.y);
  // a hand takes a little longer the farther it goes, and never more than most of a second
  const lasting = durationMs ?? (human && steps === undefined ? Math.min(800, 150 + far * 0.5) : undefined);
  const count = Math.min(MAX_STEPS, Math.max(1, steps ?? Math.round((lasting ?? 0) / FRAME_MS)));
  const each = lasting === undefined ? FRAME_MS : lasting / count;
  const random = human ? seeded(seed ?? Math.floor(Math.random() * 2 ** 32)) : undefined;
  for (const point of pathOf(from, to, count, random)) {
    await moveTo(tab, point.x, point.y);
    if (count > 1) await sleep(each);
  }
}
