// `find <locator> <value> [action] [text]`: an element by what a person sees of it (its role and name, its text, its
// label, its placeholder…), or by its place among those a selector names, and an action on it, in agent-browser 0.45's
// words (test/driver/golden/a-find.txt). It looks in the page, or in the frame `frame` chose, and takes the first that
// answers. agent-browser marks the element it found with an attribute of its own and names it by that mark; this driver
// leaves the page as it is, and names the element by what found it (`text=Send`).
import { flagValue, has } from './args.ts';
import { onElement } from './element-call.ts';
import * as input from './input.ts';
import { READERS } from './inspect.ts';
import { asJson, done, Failure, printed, refused } from './output.ts';
import { chosenPlace, mainFrame } from './page-frames.ts';
import { at as atPlace, locate } from './page-scripts.ts';
import { byNode, described, REFS, type Refs, type Resolved, remoteAt } from './refs.ts';
import { type AxNode, axNodes } from './snapshot.ts';
import type { Call, Command, FramePlace, Output, Tab } from './types.ts';

/** Each locator, and the words it takes. */
const LOCATORS: Readonly<Record<string, string>> = {
  role: '<role> [action] [--name <name>] [--exact]',
  text: '<text> [action] [value] [--exact]',
  label: '<label> [action] [text] [--exact]',
  placeholder: '<text> [action] [text] [--exact]',
  alt: '<text> [action] [value] [--exact]',
  title: '<text> [action] [value] [--exact]',
  testid: '<id> [action] [text]',
  first: '<selector> [action] [text]',
  last: '<selector> [action] [text]',
  nth: '<index> <selector> [action] [text]',
};

const ACTIONS = ['click', 'fill', 'check', 'hover', 'text'];

const none = (what: string): Failure =>
  new Failure(`${what}. Verify the selector, role, or name is correct and the element exists in the DOM.`);

/** An element found, and what the errors and `--json` call it. */
interface Found {
  element: Resolved;
  label: string;
  /** Whether it was found with a ref, as `find role` finds it. */
  byRef: boolean;
}

/** A name as a person reads it: its spaces as one. */
const plain = (name: string): string => name.replace(/\s+/g, ' ').trim();

/** The nodes of an accessibility tree in the page's order, the hidden ones left out. */
function* inOrder(nodes: readonly AxNode[]): Generator<AxNode> {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const waiting = nodes.slice(0, 1);
  for (let node = waiting.pop(); node !== undefined; node = waiting.pop()) {
    if (node.ignored !== true) yield node;
    for (const id of [...(node.childIds ?? [])].reverse()) {
      const child = byId.get(id);
      if (child !== undefined) waiting.push(child);
    }
  }
}

/** The most names of other elements an error lists. */
const NAMES = 10;

/** The first element with a role, and with a name when one is given: a part of it in any case, or, exact, all of it. */
export function byRole(nodes: readonly AxNode[], role: string, name: string, exact: boolean): AxNode {
  const same = [...inOrder(nodes)].filter(
    (node) =>
      String(node.role?.value ?? '').toLowerCase() === role.toLowerCase() && node.backendDOMNodeId !== undefined,
  );
  if (same.length === 0) throw none(`No element found: getByRole('${role}')`);
  const wanted = plain(name);
  const nameOf = (node: AxNode) => plain(String(node.name?.value ?? ''));
  const found = same.find((node) => {
    if (wanted === '') return true;
    return exact ? nameOf(node) === wanted : nameOf(node).toLowerCase().includes(wanted.toLowerCase());
  });
  if (found !== undefined) return found;
  const names = [...new Set(same.map(nameOf))].slice(0, NAMES).map((each) => asJson(each.slice(0, 80)));
  throw new Failure(
    `${same.length} element${same.length === 1 ? ' has' : 's have'} role "${role}", but none match name "${name}". Names seen: ${names.join(', ')}`,
  );
}

async function findRole(tab: Tab, at: FramePlace | undefined, call: Call, role: string, refs: Refs): Promise<Found> {
  const main = await mainFrame(tab);
  const node = byRole(await axNodes(tab, at), role, flagValue(call, '--name') ?? '', has(call, '--exact'));
  const backendNodeId = node.backendDOMNodeId ?? 0;
  const frame = at === undefined ? undefined : (await tab.frames?.now())?.get(at.frameId);
  const where = frame === undefined ? undefined : { id: frame.id, sessionId: frame.sessionId };
  const element = await byNode(tab, backendNodeId, where);
  if (element === undefined) throw none(`No element found: getByRole('${role}')`);
  // it gets its ref as a snapshot gives it, so the agent may go on with it
  const n = refs.add(tab, main, {
    backendNodeId,
    role: String(node.role?.value ?? ''),
    name: String(node.name?.value ?? ''),
    ...(frame === undefined ? {} : { frame: { id: frame.id, loaderId: frame.loaderId } }),
  });
  return { element, label: `@e${n}`, byRef: true };
}

/** Finds the element a locator names. */
async function find(tab: Tab, call: Call, kind: string, refs: Refs): Promise<Found> {
  const at = await chosenPlace(tab);
  const [, value = ''] = call.words;
  if (kind === 'role') return findRole(tab, at, call, value, refs);
  if (kind === 'first' || kind === 'last' || kind === 'nth') {
    const place = kind === 'nth' ? Number(value) : kind === 'first' ? 0 : -1;
    const selector = kind === 'nth' ? (call.words[2] ?? '') : value;
    const objectId = await remoteAt(tab, at, atPlace, selector, place);
    if (objectId === undefined) {
      throw none(`No element at index ${kind === 'last' ? -1 : place} for selector '${selector}'`);
    }
    const element = await described(tab, objectId, at);
    return { element, label: `${selector} (${kind === 'nth' ? place : kind})`, byRef: false };
  }
  const objectId = await remoteAt(tab, at, locate, kind, value, has(call, '--exact'));
  if (objectId === undefined) throw none(`No element found by ${kind === 'alt' ? 'alttext' : kind} '${value}'`);
  return { element: await described(tab, objectId, at), label: `${kind}=${value}`, byRef: false };
}

/** `find`, with the refs of the session. */
export const findCommand = (refs: Refs = REFS): Command => ({
  flags: { '--name': 'value', '--exact': 'switch' },
  async run(call, session): Promise<Output> {
    const [kind, ...words] = call.words;
    if (kind === undefined) {
      return refused('Missing arguments for: find', 'Usage: agent-browser find <locator> <value> [action] [text]');
    }
    const takes = Object.hasOwn(LOCATORS, kind) ? LOCATORS[kind] : undefined;
    if (takes === undefined) {
      return refused(`Unknown subcommand: ${kind}`, `Valid options: ${Object.keys(LOCATORS).join(', ')}`);
    }
    const [value, selector] = words;
    if (value === undefined || (kind === 'nth' && (selector === undefined || !/^-?\d+$/.test(value)))) {
      return refused(`Missing arguments for: find ${kind}`, `Usage: agent-browser find ${kind} ${takes}`);
    }
    const [action = 'click', ...rest] = words.slice(kind === 'nth' ? 2 : 1);
    if (!ACTIONS.includes(action)) {
      throw new Failure(`Unknown action '${action}' for find. Valid actions: ${ACTIONS.join(', ')}.`);
    }
    if (action === 'fill' && rest.length === 0) throw new Failure("Missing 'value' for fill subaction");
    const tab = await session.tabs.current();
    const { element, label, byRef } = await find(tab, call, kind, refs);
    if (action === 'text') {
      const text = String(await onElement(tab, element, READERS.text));
      return { ...printed(text), data: { text } };
    }
    try {
      switch (action) {
        case 'fill':
          await input.fill(tab, element, label, rest.join(' '));
          return { ...done(), data: { filled: label } };
        case 'check':
          await input.setChecked(tab, element, label, true);
          return { ...done(), data: { checked: label } };
        case 'hover':
          await input.hover(tab, element, label, byRef);
          return { ...done(), data: { hovered: label } };
        default:
          await input.click(tab, element, label);
          return { ...done(), data: { clicked: label } };
      }
    } finally {
      input.done(tab, element);
    }
  },
});
