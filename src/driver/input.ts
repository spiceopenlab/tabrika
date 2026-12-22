// The input on a page's elements, as a person gives it: the pointer moved to an element, pressed and released; keys
// pressed one by one, with the modifier keys held around them; and the choices a form takes (a value, a box checked,
// an option chosen). A pointer acts only on an element it can reach: shown, enabled, in the view and not covered by
// another, after it was scrolled into the view and held still; each refusal is said in agent-browser 0.45's words. An
// action that sends the page elsewhere waits for the new page, and one that opens a dialog ends there: the dialog
// then holds the page until the agent answers it. Where the pointer lands is read in the driver's own JavaScript world,
// which the page's scripts cannot reach, so a page that rewrites getBoundingClientRect or elementFromPoint does not
// choose where a click goes.
import { orDialog } from './apart.ts';
import { inTab, showFrame } from './frame-geometry.ts';
import { asJson, dialogText, Failure, oneLine } from './output.ts';
import { ownView } from './own-world.ts';
import {
  aim,
  changed,
  checkable,
  choose,
  drawn,
  editable,
  focus,
  hearPointer,
  hit,
  pointerHeard,
  press,
  reveal,
  scrollBy,
  scrollPage,
  source,
} from './page-scripts.ts';
import { clickAt, heldKeys, isHolding, moveTo } from './pointer.ts';
import { callOn, type Resolved, release } from './refs.ts';
import type { Tab } from './types.ts';

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A key as the browser takes it: its name, the key it is on a US keyboard, its Windows key code, the text it types
 * and where it sits (a modifier's side). */
export interface Key {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  location?: number;
}

/** The modifier keys, and the bit each sets in an event's `modifiers`. */
export const MODIFIERS: Readonly<Record<string, { bit: number; key: Key }>> = {
  Alt: { bit: 1, key: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 } },
  Control: { bit: 2, key: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 } },
  Meta: { bit: 4, key: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 } },
  Shift: { bit: 8, key: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 } },
};

/** The bit of Shift, which leaves a key's text typed. */
const SHIFT = 8;

/** The keys that type nothing, or type one control character, by name. */
const NAMED: Readonly<Record<string, Key>> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  CapsLock: { key: 'CapsLock', code: 'CapsLock', keyCode: 20 },
  ContextMenu: { key: 'ContextMenu', code: 'ContextMenu', keyCode: 93 },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, at) => [`F${at + 1}`, { key: `F${at + 1}`, code: `F${at + 1}`, keyCode: 112 + at }]),
  ),
  ...Object.fromEntries(Object.entries(MODIFIERS).map(([name, { key }]) => [name, key])),
};

/** Other names agents give the same keys. */
const ALIASES: Readonly<Record<string, string>> = {
  esc: 'Escape',
  return: 'Enter',
  del: 'Delete',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  ctrl: 'Control',
  cmd: 'Meta',
  command: 'Meta',
  super: 'Meta',
  win: 'Meta',
  option: 'Alt',
  spacebar: 'Space',
  controlormeta: process.platform === 'darwin' ? 'Meta' : 'Control',
};

/** The printable keys of a US keyboard: each key's code, its Windows code, and what it types alone and shifted. */
const PRINTABLE: readonly (readonly [string, number, string, string])[] = [
  ...Array.from({ length: 26 }, (_, at) => {
    const letter = String.fromCharCode(97 + at);
    return [`Key${letter.toUpperCase()}`, 65 + at, letter, letter.toUpperCase()] as const;
  }),
  ...Array.from({ length: 10 }, (_, at) => [`Digit${at}`, 48 + at, String(at), ')!@#$%^&*('[at] ?? ''] as const),
  ['Semicolon', 186, ';', ':'],
  ['Equal', 187, '=', '+'],
  ['Comma', 188, ',', '<'],
  ['Minus', 189, '-', '_'],
  ['Period', 190, '.', '>'],
  ['Slash', 191, '/', '?'],
  ['Backquote', 192, '`', '~'],
  ['BracketLeft', 219, '[', '{'],
  ['Backslash', 220, '\\', '|'],
  ['BracketRight', 221, ']', '}'],
  ['Quote', 222, "'", '"'],
];

/** A character's key, as typed: a shifted character is the key's own (`A`), with no Shift held. */
const BY_CHARACTER: ReadonlyMap<string, Key> = new Map(
  PRINTABLE.flatMap(([code, keyCode, plain, shifted]): [string, Key][] => [
    [plain, { key: plain, code, keyCode, text: plain }],
    [shifted, { key: shifted, code, keyCode, text: shifted }],
  ]),
);

/** A key by the name `press` takes, or the character it types; undefined for a name no keyboard has. */
export function keyOf(name: string): Key | undefined {
  if (name === ' ') return NAMED.Space;
  if (name === '\n' || name === '\r') return NAMED.Enter;
  if (name === '\t') return NAMED.Tab;
  const character = BY_CHARACTER.get(name);
  if (character !== undefined) return character;
  if (Object.hasOwn(NAMED, name)) return NAMED[name];
  const lower = name.toLowerCase();
  const alias = Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : undefined;
  const named = Object.keys(NAMED).find((each) => each.toLowerCase() === (alias ?? lower).toLowerCase());
  return named === undefined ? undefined : NAMED[named];
}

/** A key and the modifiers held for it, as `press` takes them: `Enter`, `Control+a`, `Control+Shift+ArrowLeft`. A
 * name no keyboard has is sent as it is, with nothing typed. */
export function chord(spec: string): { modifiers: string[]; key: Key } {
  const parts = spec === '+' ? ['+'] : spec.endsWith('++') ? [...spec.slice(0, -2).split('+'), '+'] : spec.split('+');
  const last = parts.pop() ?? '';
  const modifiers = parts.map((part) => {
    const key = keyOf(part);
    const name = key === undefined ? undefined : Object.keys(MODIFIERS).find((each) => MODIFIERS[each]?.key === key);
    if (name === undefined) throw new Failure(`Unknown modifier: ${part}`);
    return name;
  });
  return { modifiers, key: keyOf(last) ?? { key: last, code: '', keyCode: 0 } };
}

/** The `modifiers` bits of these modifier names. */
export const bits = (modifiers: readonly string[]): number =>
  modifiers.reduce((sum, name) => sum | (MODIFIERS[name]?.bit ?? 0), 0);

/** The events of one key going down, then up, with `modifiers` held; it types its text unless Control, Alt or Meta
 * is held. */
export function keyEvents(key: Key, modifiers: number): Record<string, unknown>[] {
  const typing = key.text !== undefined && (modifiers & ~SHIFT) === 0;
  const shifted = typing && (modifiers & SHIFT) !== 0 && /^[a-z]$/.test(key.text ?? '');
  const text = shifted ? (key.text ?? '').toUpperCase() : key.text;
  const base = {
    key: shifted ? text : key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
    modifiers,
    ...(key.location === undefined ? {} : { location: key.location }),
  };
  return [
    typing ? { type: 'keyDown', ...base, text, unmodifiedText: text } : { type: 'rawKeyDown', ...base },
    { type: 'keyUp', ...base },
  ];
}

/** Presses a key, or a chord of modifiers and a key: the modifiers go down in order, the key goes down and up, and
 * the modifiers come up in the reverse order. A modifier `keydown` holds stays held throughout. */
export async function pressKeys(tab: Tab, spec: string): Promise<void> {
  const chosen = chord(spec);
  const { key } = chosen;
  let held = heldKeys(tab);
  const modifiers = chosen.modifiers.filter((name) => (held & (MODIFIERS[name]?.bit ?? 0)) === 0);
  for (const name of modifiers) {
    held |= MODIFIERS[name]?.bit ?? 0;
    const [down] = keyEvents(MODIFIERS[name]?.key ?? key, held);
    await tab.send('Input.dispatchKeyEvent', down ?? {});
  }
  for (const event of keyEvents(key, held)) await tab.send('Input.dispatchKeyEvent', event);
  for (const name of [...modifiers].reverse()) {
    held &= ~(MODIFIERS[name]?.bit ?? 0);
    const [, up] = keyEvents(MODIFIERS[name]?.key ?? key, held);
    await tab.send('Input.dispatchKeyEvent', up ?? {});
  }
}

/** Types text a character at a time, as keys; a character no key types is put in as text. */
export async function typeText(tab: Tab, text: string, delayMs = 0): Promise<void> {
  for (const character of text) {
    const key = keyOf(character);
    if (key === undefined || character.length !== 1) await tab.send('Input.insertText', { text: character });
    else for (const event of keyEvents(key, heldKeys(tab))) await tab.send('Input.dispatchKeyEvent', event);
    if (delayMs > 0) await sleep(delayMs);
  }
}

/** How long a page may take to start going elsewhere after an action, and then to load. */
const NAVIGATION_STARTS_MS = 100;
const NAVIGATION_LOADS_MS = 15_000;

/** Runs an action on the page; when it sends the page elsewhere, waits for the new page; when it opens a dialog,
 * ends at once, leaving the dialog to the agent. */
export async function acting(tab: Tab, act: () => Promise<void>): Promise<void> {
  let going: string | undefined;
  let opened = () => {};
  const dialog = new Promise<'dialog'>((resolve) => {
    opened = () => resolve('dialog');
  });
  let loaded = () => {};
  const load = new Promise<'loaded'>((resolve) => {
    loaded = () => resolve('loaded');
  });
  const off = tab.on((method, params) => {
    if (method === 'Page.javascriptDialogOpening') opened();
    else if (method === 'Page.frameRequestedNavigation' && (params.disposition ?? 'currentTab') === 'currentTab') {
      going = String(params.frameId ?? '');
    } else if (method === 'Page.frameStoppedLoading' && going !== undefined && params.frameId === going) loaded();
  });
  try {
    const acted = act();
    acted.catch(() => {});
    if ((await Promise.race([acted.then(() => 'acted' as const), dialog])) === 'dialog') return;
    await Promise.race([sleep(NAVIGATION_STARTS_MS), dialog]);
    if (going !== undefined) await Promise.race([load, dialog, sleep(NAVIGATION_LOADS_MS)]);
  } finally {
    off();
  }
}

/** Runs a send that can run the page's code (its handler of a focus, an input or a change); when that code opens a
 * dialog that waits for the agent, ends at once with undefined: the send finishes once the dialog is answered. */
export async function unlessHeld<T>(tab: Tab, send: () => Promise<T>): Promise<{ value: T } | undefined> {
  let off = () => {};
  const held = new Promise<undefined>((resolve) => {
    off = tab.on((method) => {
      if (method === 'Page.javascriptDialogOpening' && tab.dialog !== undefined) resolve(undefined);
    });
  });
  try {
    const sent = send();
    sent.catch(() => {});
    return await Promise.race([sent.then((value) => ({ value })), held]);
  } finally {
    off();
  }
}

/** Where a pointer would land on an element, and what it would hit there (page-scripts.ts `hit`). */
interface Hit {
  box: number[];
  x: number;
  y: number;
  inView: boolean;
  at: string;
  cover: string;
}

/** What a pointer action checks before it acts. */
export interface Reach {
  /** Hidden and disabled elements are refused, and so is one outside the view. */
  refuse: boolean;
  /** The element at the point must be the target: a covering one is named. */
  hitTest: boolean;
  /** The verb of the refusal: what would not reach the element. */
  verb: 'click';
}

/** What a pointer would hit on an element of a frame, at its place in the tab's own view: the frame is brought into
 * the view when that place is not in it, and an element of a page around the frame may cover it. */
async function placed(tab: Tab, frame: string, own: string, at: Hit): Promise<Hit> {
  let now = at;
  let place = await inTab(tab, frame, now);
  if (!place.inView) {
    await showFrame(tab, frame);
    await callOn(tab, own, reveal);
    await sleep(50); // a frame in another process moves a moment later
    now = await callOn<Hit>(tab, own, hit);
    place = await inTab(tab, frame, now);
  }
  const covered = place.cover === '' ? {} : { at: 'other', cover: place.cover };
  return { ...now, ...covered, x: place.x, y: place.y, inView: now.inView && place.inView };
}

/** How long the browser may take to show a frame where the page now has it: one that draws a tab in the background once
 * a second takes over one. */
const SHOWN_MS = 4000;
const ASKED_EVERY_MS = 50;

/** Moves the pointer to a point of a frame that runs in a process of its own, until that frame says it is there. The
 * browser finds which frame a point is in by what it last drew: just after a scroll that may be the page as it was, and
 * a click would land on something else. With a button held, the pointer's moves are the drag's, and the frame it began
 * in has them all: there the page is given the time to draw itself. */
export async function arrives(tab: Tab, own: string, at: Hit, label: string): Promise<void> {
  if (isHolding(tab)) {
    await tab.evaluate(`(${source(drawn)}).call(document.documentElement, ${SHOWN_MS / 2})`, SHOWN_MS);
    return;
  }
  const to = { x: at.x, y: at.y };
  const inFrame = await callOn<Hit>(tab, own, hit);
  const now = () => callOn<ReturnType<typeof pointerHeard>>(tab, own, pointerHeard);
  await callOn(tab, own, hearPointer);
  // one that is over the element from before says nothing of where it goes now
  if ((await now()).over) await orDialog(tab, () => moveTo(tab, -1, -1));
  let away = false;
  const end = performance.now() + SHOWN_MS;
  for (let tries = 0; performance.now() < end; tries++) {
    away ||= !(await now()).over;
    // the browser says nothing of a pointer that is where it was
    if (tries > 0) await orDialog(tab, () => moveTo(tab, to.x + 1, to.y));
    await orDialog(tab, () => moveTo(tab, to.x, to.y));
    if (tries > 0) await sleep(ASKED_EVERY_MS);
    const { heard, over } = await now();
    if (heard !== null && Math.abs(heard.x - inFrame.x) <= 2 && Math.abs(heard.y - inFrame.y) <= 2) return;
    // over a frame inside the element, or where the page keeps its events to itself, only the browser tells
    if (heard === null && over && away) return;
  }
  throw new Failure(
    `Element '${label}' is in a frame that the browser does not show where the page has it now, so the pointer would land on something else. Run the command again.`,
  );
}

const same = (a: readonly number[], b: readonly number[]) =>
  a.every((value, at) => Math.abs(value - (b[at] ?? 0)) < 0.5);

/** The point a pointer acts at on the element, once it is scrolled into the view and holds still for a frame (five
 * at most), and the checks pass; `label` is the target as the agent wrote it. */
export async function reach(tab: Tab, element: Resolved, label: string, how: Reach): Promise<{ x: number; y: number }> {
  const own = await ownView(tab, element);
  let at: Hit | undefined;
  try {
    const first = await callOn<{ state: string; box: number[] }>(tab, own, aim, how.refuse);
    if (first.state === 'hidden')
      throw new Failure(`Element '${label}' is not visible, so the ${how.verb} would not reach it`);
    if (first.state === 'disabled')
      throw new Failure(`Element '${label}' is disabled, so the ${how.verb} would not reach it`);
    let box = first.box;
    for (let frames = 0; frames < 5; frames++) {
      await sleep(16);
      const now: Hit = await callOn<Hit>(tab, own, hit);
      at = now;
      if (same(now.box, box)) break;
      box = now.box;
    }
    if (element.frame !== undefined && at !== undefined) at = await placed(tab, element.frame, own, at);
    checked(at, label, how);
    const home = tab.frames?.homeOf(own);
    // what a page around the frame covers is reached there, and the frame hears nothing
    if (home !== undefined && home !== tab.sessionId && at.inView && at.cover === '')
      await arrives(tab, own, at, label);
    return { x: at.x, y: at.y };
  } finally {
    release(tab, own);
  }
}

/** Refuses a point a pointer would not reach the element at. */
function checked(at: Hit | undefined, label: string, how: Reach): asserts at is Hit {
  if (at === undefined) throw new Failure(`Element '${label}' did not hold still`);
  if (how.refuse && !at.inView) {
    throw new Failure(`Element '${label}' is outside the viewport, so the ${how.verb} would not reach it`);
  }
  if (how.hitTest && at.at === 'nothing') {
    throw new Failure(
      `Cannot confirm which element would receive a click at (${Math.round(at.x)}, ${Math.round(at.y)}), so the click on '${label}' was refused: CDP error (DOM.getNodeForLocation): No node found at given location`,
    );
  }
  if (how.hitTest && at.at === 'other') {
    throw new Failure(
      `Element '${label}' is covered by <${oneLine(at.cover)}> at its click point, so the input would land on that element instead. Dismiss or interact with the covering element first (it is often a dialog, banner, or sticky header).`,
    );
  }
}

/** Clicks an element, once or twice, as a person would. */
export async function click(
  tab: Tab,
  element: Resolved,
  label: string,
  options: { button?: string; count?: number; modifiers?: number; human?: boolean } = {},
): Promise<void> {
  const { x, y } = await reach(tab, element, label, { refuse: true, hitTest: true, verb: 'click' });
  await acting(tab, () => clickAt(tab, x, y, options));
}

/** Moves the pointer over an element; one found by a ref must not be covered there. */
export async function hover(tab: Tab, element: Resolved, label: string, byRef: boolean): Promise<void> {
  const { x, y } = await reach(tab, element, label, { refuse: false, hitTest: byRef, verb: 'click' });
  await acting(tab, () => moveTo(tab, x, y));
}

/** The words of a field that cannot take text, as `fill` (`filled`) or `type` (`typed into`) says them. */
function refusedText(state: string, label: string, description: string, done: string): Failure | undefined {
  const element = `Element ${label} (${oneLine(description)})`;
  switch (state) {
    case 'checkbox':
      return new Failure(`not_editable: ${element} cannot be ${done}; use check or uncheck`);
    case 'not_editable':
      return new Failure(`not_editable: ${element} cannot be ${done}`);
    case 'disabled':
      return new Failure(`disabled: ${element} is disabled and cannot be ${done}`);
    case 'read_only':
      return new Failure(`read_only: ${element} is read-only and cannot be ${done}`);
    case 'no_focus':
      return new Failure(
        `not_editable: ${element} cannot be ${done}: focusing it does not move focus, so the text would go to whatever was focused before`,
      );
    default:
      return undefined;
  }
}

/** A field that opened a dialog as it took focus: none of the text went in, and the dialog waits for the agent. */
function notTyped(tab: Tab): Failure {
  const asked = tab.dialog === undefined ? [] : dialogText(tab.dialog);
  return new Failure(
    [
      'The text was not typed: a dialog opened as the field took focus. Answer it, then run this command again.',
      ...asked,
    ].join('\n'),
  );
}

/** Fills a field: what it held goes, and the text takes its place. Date, time, colour and range fields are set at
 * once. */
export async function fill(tab: Tab, element: Resolved, label: string, text: string): Promise<void> {
  // focusing the field, or setting a date's value, runs the page's handlers, which may open a dialog
  const ready = await unlessHeld(tab, () =>
    callOn<{ state: string; description: string }>(tab, element.objectId, editable, 'fill', text, false),
  );
  if (ready === undefined) throw notTyped(tab);
  const { state, description } = ready.value;
  const refused = refusedText(state, label, description, 'filled');
  if (refused !== undefined) throw refused;
  // the value is in: a dialog the page opens as it hears of it ends the command, which is done
  if (state === 'set') {
    await unlessHeld(tab, () => callOn(tab, element.objectId, changed));
    return;
  }
  await unlessHeld(tab, async () => {
    if (text === '') await pressKeys(tab, 'Backspace');
    else await tab.send('Input.insertText', { text });
  });
}

/** Types text into a field after what it holds (`clear`: in its place), a key at a time. */
export async function type(
  tab: Tab,
  element: Resolved,
  label: string,
  text: string,
  { clear = false, delayMs = 0 }: { clear?: boolean; delayMs?: number } = {},
): Promise<void> {
  const ready = await unlessHeld(tab, () =>
    callOn<{ state: string; description: string }>(tab, element.objectId, editable, 'type', text, clear),
  );
  if (ready === undefined) throw notTyped(tab);
  const { state, description } = ready.value;
  const refused = refusedText(state, label, description, 'typed into');
  if (refused !== undefined) throw refused;
  await acting(tab, async () => {
    if (clear) await pressKeys(tab, 'Backspace');
    await typeText(tab, text, delayMs);
  });
}

/** Checks or unchecks a checkbox, a radio or an element with a checkbox's role; one already so is left as it is. */
export async function setChecked(tab: Tab, element: Resolved, label: string, want: boolean): Promise<void> {
  const verb = want ? 'checked' : 'unchecked';
  const now = await callOn<{ state: string; radio: boolean; checked: boolean; description: string }>(
    tab,
    element.objectId,
    checkable,
  );
  if (now.state === 'not_checkable') {
    throw new Failure(
      `not_checkable: Element ${oneLine(now.description)} is not a checkbox, radio or element with a checkbox-like role, so it cannot be ${verb}`,
    );
  }
  if (!want && now.radio && now.checked) {
    throw new Failure(
      'not_checkable: A checked radio cannot be unchecked by clicking; select another radio in its group instead',
    );
  }
  if (now.checked === want) return;
  if (now.state === 'disabled') {
    throw new Failure(`disabled: Element ${label} (${oneLine(now.description)}) is disabled and cannot be ${verb}`);
  }
  try {
    await click(tab, element, label);
  } catch (error) {
    // a control the pointer cannot reach (a native box under its styled label) is clicked as the page would
    if (!(error instanceof Failure)) throw error;
    await unlessHeld(tab, () => callOn(tab, element.objectId, press));
  }
}

/** Chooses options of a `<select>`, by value, by label, or by either when one option alone answers. */
export async function select(
  tab: Tab,
  element: Resolved,
  label: string,
  values: string[],
  by: 'value' | 'label' | 'either',
): Promise<void> {
  // the page hears the choice (input, then change), and its handler may open a dialog
  const chosen = await unlessHeld(tab, () =>
    callOn<{ state: string; options: { label: string; value: string }[]; matched: number }>(
      tab,
      element.objectId,
      choose,
      values,
      by,
    ),
  );
  if (chosen === undefined) return;
  const { state, options, matched } = chosen.value;
  const listed = () => ['Available options:', ...options.map((option) => asJson(option))].join('\n');
  switch (state) {
    case 'ok':
      return;
    case 'not_select':
      throw new Failure('not_editable: select target is not a <select> or a role=combobox/listbox element');
    case 'disabled':
      throw new Failure(`disabled: Element ${label} (${element.description}) is disabled and cannot be selected`);
    case 'not_multiple':
      throw new Failure(
        `not_multiple: ${values.length} values requested but <select> does not allow multiple selection`,
      );
    case 'ambiguous':
      throw new Failure(
        `ambiguous: ${JSON.stringify(values)} matched ${matched} options with different values; pass --by value or --by label\n${listed()}`,
      );
    default:
      throw new Failure(
        `option_not_found: No option matched ${JSON.stringify(values)}${by === 'either' ? '' : ` by ${by}`}. The select has ${options.length} options\n${listed()}`,
      );
  }
}

/** Focuses an element. */
export async function focusOn(tab: Tab, element: Resolved): Promise<void> {
  await unlessHeld(tab, () => callOn(tab, element.objectId, focus));
}

/** Scrolls an element into the middle of the view. */
export async function scrollIntoView(tab: Tab, element: Resolved): Promise<void> {
  await callOn(tab, element.objectId, reveal);
}

/** Scrolls an element, or the page, by this many pixels. */
export async function scroll(tab: Tab, left: number, top: number, element?: Resolved): Promise<void> {
  if (element !== undefined) {
    await callOn(tab, element.objectId, scrollBy, left, top);
    return;
  }
  await tab.send('Runtime.evaluate', { expression: `(${source(scrollPage)})(${left}, ${top})` });
}

/** Lets the element's remote object go once the command is done with it. */
export const done = (tab: Tab, element: Resolved): void => release(tab, element.objectId);
