// `snapshot`: the page as its accessibility tree shows it, one line per element, with a ref (`[ref=e3]`) on each one
// an agent may act on, printed as agent-browser 0.45 prints it (test/driver/golden). The tree comes from the browser
// (`Accessibility.getFullAXTree`); elements with no role that a person can still act on (a pointer cursor, a click
// handler, a tab stop, an editable region) are found by a scan of the page and get refs too. Refs are numbered over
// the whole tree, breadth first, whatever part of it is printed (`-i`, `-c`, `-d`, `-s`), so an element keeps its
// number across the snapshots of one page. A frame's own tree is printed under the frame, its refs numbered after the
// page's; once `frame` chose a frame, the snapshot is that frame's.
import { orDialog } from './apart.ts';
import { CdpError } from './cdp.ts';
import { asJson, Failure, oneLine, PageError } from './output.ts';
import { chosenPlace, type Frame, mainFrame, sendIn } from './page-frames.ts';
import { queryAll, scan } from './page-scripts.ts';
import { REFS, type RefEntry, type Refs, release, remoteAt } from './refs.ts';
import type { FramePlace, Tab } from './types.ts';

/** An AX node as `Accessibility.getFullAXTree` gives it, as far as the snapshot reads it. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** An element with no role that a person can act on, as the scan found it. */
export interface Cursor {
  kind: string;
  hints: string[];
  text: string;
}

/** One line of the snapshot, and the lines under it. */
export interface Line {
  role: string;
  name: string;
  value: string;
  /** What the line says of the element's state, in order: `level=1`, `checked=false`, `selected`… */
  states: string[];
  backendNodeId?: number;
  /** Whether the element gets a ref, and its number once given. */
  refable: boolean;
  ref?: number;
  /** Where a link goes, as `-u` prints it. */
  url?: string;
  cursor?: Cursor;
  children: Line[];
  /** What the frame of this line shows, its own tree. */
  framed?: Line[];
}

export interface SnapshotOptions {
  /** `-i`: only the lines with refs. */
  interactive?: boolean;
  /** `-c`: without the lines that hold neither a ref, a name, a value nor such a line under them. */
  compact?: boolean;
  /** `-d <n>`: no line deeper than this. */
  depth?: number;
  /** `-s <css>`: only the parts of the page the selector names. */
  selector?: string;
  /** `-u`: each link with where it goes. */
  urls?: boolean;
}

/** The roles an agent acts on: each gets a ref. */
const INTERACTIVE = new Set([
  'button',
  'link',
  'textbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'treeitem',
  'DisclosureTriangle',
  'cell',
  'gridcell',
  'columnheader',
  'rowheader',
  'Iframe',
]);

/** The roles that get a ref when they have a name. */
const WHEN_NAMED = new Set(['heading', 'listitem', 'article', 'region', 'main', 'navigation']);

/** The roles that hold their children only, and print nothing of their own while they have no name. */
const PLAIN = new Set(['generic', 'none', 'presentation']);

const text = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

/** What a line says of the element's state, from its AX properties. */
function statesOf(node: AxNode): string[] {
  const property = new Map((node.properties ?? []).map(({ name, value }) => [name, value?.value]));
  const states: string[] = [];
  if (property.has('level')) states.push(`level=${text(property.get('level'))}`);
  if (property.has('checked')) states.push(`checked=${text(property.get('checked'))}`);
  if (property.has('expanded')) states.push(`expanded=${text(property.get('expanded'))}`);
  if (property.get('selected') === true) states.push('selected');
  if (property.get('disabled') === true) states.push('disabled');
  if (property.get('required') === true) states.push('required');
  return states;
}

/** The snapshot's lines, from the AX tree's nodes (the root first) and the scan's elements by node id; and the
 * lines each node gave, for `-s`. A node the snapshot leaves out (ignored, the page itself, an unnamed generic,
 * blank text) gives its children's lines in its place. */
export function linesOf(
  nodes: readonly AxNode[],
  cursors: ReadonlyMap<number, Cursor> = new Map(),
): { roots: Line[]; byBackend: Map<number, Line[]> } {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const byBackend = new Map<number, Line[]>();
  const children = (node: AxNode): Line[] =>
    (node.childIds ?? []).flatMap((id) => {
      const child = byId.get(id);
      return child === undefined ? [] : build(child);
    });
  const build = (node: AxNode): Line[] => {
    const lines = made(node);
    if (node.backendDOMNodeId !== undefined && !byBackend.has(node.backendDOMNodeId)) {
      byBackend.set(node.backendDOMNodeId, lines);
    }
    return lines;
  };
  const made = (node: AxNode): Line[] => {
    const role = text(node.role?.value);
    const name = text(node.name?.value);
    if (role === 'InlineTextBox') return [];
    if (node.ignored === true || role === 'RootWebArea' || role === 'WebArea') return children(node);
    const cursor = node.backendDOMNodeId === undefined ? undefined : cursors.get(node.backendDOMNodeId);
    if (role === 'StaticText') {
      return name.trim() === '' ? [] : [{ role, name, value: '', states: [], refable: false, children: [] }];
    }
    if (PLAIN.has(role) && name === '' && cursor === undefined) return children(node);
    const refable = INTERACTIVE.has(role) || (WHEN_NAMED.has(role) && name !== '') || cursor !== undefined;
    const value = text(node.value?.value);
    // an element whose one child is its own name as text prints the name once
    const only = node.childIds?.length === 1 ? byId.get(node.childIds[0] ?? '') : undefined;
    const echoed = only !== undefined && text(only.role?.value) === 'StaticText' && text(only.name?.value) === name;
    const url = role === 'link' ? node.properties?.find((each) => each.name === 'url')?.value?.value : undefined;
    const line: Line = {
      role,
      name,
      value: value === name ? '' : value,
      states: statesOf(node),
      refable,
      children: echoed ? [] : children(node),
      ...(node.backendDOMNodeId === undefined ? {} : { backendNodeId: node.backendDOMNodeId }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(typeof url === 'string' && url !== '' ? { url } : {}),
    };
    return [line];
  };
  const root = nodes[0];
  return { roots: root === undefined ? [] : build(root), byBackend };
}

/** Gives each line that gets a ref its number, breadth first over the whole tree, and says what each ref is; the
 * document is the one `frame` shows when it is not the page's own. */
export function numbered(
  roots: readonly Line[],
  number: (backendNodeId: number) => number,
  frame?: Frame,
): Map<number, RefEntry> {
  const entries = new Map<number, RefEntry>();
  for (let level: readonly Line[] = roots; level.length > 0; level = level.flatMap(({ children }) => children)) {
    for (const line of level) {
      if (!line.refable || line.backendNodeId === undefined) continue;
      line.ref = number(line.backendNodeId);
      entries.set(line.ref, {
        backendNodeId: line.backendNodeId,
        role: line.role,
        name: line.name,
        ...(frame === undefined ? {} : { frame }),
      });
    }
  }
  return entries;
}

/** One line as it is printed, `depth` levels in. */
function printed(line: Line, depth: number, interactive: boolean, urls: boolean): string {
  const name = line.name !== '' ? line.name : interactive && line.cursor !== undefined ? line.cursor.text : '';
  const marks = [
    ...line.states,
    ...(line.ref === undefined ? [] : [`ref=e${line.ref}`]),
    ...(urls && line.url !== undefined ? [`url=${oneLine(line.url)}`] : []),
  ];
  return [
    `${'  '.repeat(depth)}- ${line.role}`,
    name === '' ? '' : ` ${asJson(name)}`,
    marks.length === 0 ? '' : ` [${marks.join(', ')}]`,
    line.cursor === undefined ? '' : ` ${line.cursor.kind} [${line.cursor.hints.join(', ')}]`,
    line.value === '' ? '' : `: ${oneLine(line.value)}`,
  ].join('');
}

/** The lines no deeper than `depth`; a frame's own tree is as deep again. */
function cut(lines: readonly Line[], depth: number, most = depth): Line[] {
  return lines.map((line) => ({
    ...line,
    children: depth <= 0 ? [] : cut(line.children, depth - 1, most),
    ...(line.framed === undefined ? {} : { framed: cut(line.framed, most) }),
  }));
}

/** The lines that hold a ref, a name or a value, or such a line under them. */
function compacted(lines: readonly Line[]): Line[] {
  return lines.flatMap((line) => {
    const children = compacted(line.children);
    const keep = line.ref !== undefined || line.name !== '' || line.value !== '' || children.length > 0;
    const framed = line.framed === undefined ? {} : { framed: compacted(line.framed) };
    return keep ? [{ ...line, children, ...framed }] : [];
  });
}

/** The snapshot's text, from its numbered lines. */
export function rendered(roots: readonly Line[], options: SnapshotOptions = {}): string[] {
  let lines: readonly Line[] = roots;
  if (options.depth !== undefined) lines = cut(lines, options.depth);
  if (options.compact === true && options.interactive !== true) lines = compacted(lines);
  const out: string[] = [];
  const walk = (each: readonly Line[], depth: number) => {
    for (const line of each) {
      const shown = options.interactive !== true || line.ref !== undefined;
      if (shown) out.push(printed(line, depth, options.interactive === true, options.urls === true));
      walk([...line.children, ...(line.framed ?? [])], shown ? depth + 1 : depth);
    }
  };
  walk(lines, 0);
  if (out.length > 0) return out;
  return [options.interactive === true ? '(no interactive elements)' : '(empty page)'];
}

/** The elements of a list the page gave, as the browser's ids of their nodes, and what the list says of them. */
async function nodesOf(tab: Tab, listId: string): Promise<{ backendNodeIds: (number | undefined)[]; info: string }> {
  const { result } = (await tab.send('Runtime.getProperties', { objectId: listId, ownProperties: true })) as {
    result?: { name: string; value?: { objectId?: string; value?: unknown } }[];
  };
  const items = (result ?? []).filter(({ name }) => /^\d+$/.test(name)).sort((a, b) => Number(a.name) - Number(b.name));
  const info = text((result ?? []).find(({ name }) => name === 'info')?.value?.value);
  const backendNodeIds = await Promise.all(
    items.map(async ({ value }) => {
      const objectId = value?.objectId;
      if (objectId === undefined) return undefined;
      try {
        const { node } = (await tab.send('DOM.describeNode', { objectId })) as { node?: { backendNodeId?: number } };
        return node?.backendNodeId;
      } finally {
        release(tab, objectId);
      }
    }),
  );
  release(tab, listId);
  return { backendNodeIds, info };
}

/** The elements with no role a person can act on, by the browser's id of their nodes. */
async function cursorsOf(tab: Tab, at: FramePlace | undefined): Promise<Map<number, Cursor>> {
  const listId = await remoteAt(tab, at, scan);
  if (listId === undefined) return new Map();
  const { backendNodeIds, info } = await nodesOf(tab, listId);
  const each = (info === '' ? [] : JSON.parse(info)) as Cursor[];
  const cursors = new Map<number, Cursor>();
  backendNodeIds.forEach((backendNodeId, n) => {
    const cursor = each[n];
    if (backendNodeId !== undefined && cursor !== undefined) cursors.set(backendNodeId, cursor);
  });
  return cursors;
}

/** The sessions of each tab whose DOM and accessibility domains are on. */
const enabled = new WeakMap<Tab, Set<string>>();

/** The nodes of the page's accessibility tree, or of one frame's, the root first. */
export async function axNodes(tab: Tab, at?: FramePlace): Promise<AxNode[]> {
  const session = at?.sessionId ?? tab.sessionId;
  const on = enabled.get(tab) ?? new Set<string>();
  enabled.set(tab, on);
  if (!on.has(session)) {
    await sendIn(tab, at?.sessionId, 'DOM.enable');
    await sendIn(tab, at?.sessionId, 'Accessibility.enable');
    on.add(session);
  }
  const { nodes } = (await sendIn(
    tab,
    at?.sessionId,
    'Accessibility.getFullAXTree',
    at === undefined ? {} : { frameId: at.frameId },
  )) as { nodes?: AxNode[] };
  return nodes ?? [];
}

/** How many frames deep a snapshot goes. */
const DEEPEST = 5;

/** The document of a frame, by the frame's id and its document's. */
const frameOf = async (tab: Tab, at: FramePlace): Promise<Frame | undefined> => {
  const now = (await tab.frames?.now())?.get(at.frameId);
  return now === undefined ? undefined : { id: now.id, loaderId: now.loaderId };
};

/** Puts under each frame's line of a tree what the frame shows, numbered after what came before, and gives the refs
 * of them all. A frame that goes meanwhile, or that the driver may not reach, keeps its line alone. */
async function framesUnder(
  tab: Tab,
  roots: readonly Line[],
  session: string | undefined,
  refs: Refs,
  deep = 0,
): Promise<Map<number, RefEntry>> {
  const entries = new Map<number, RefEntry>();
  if (tab.frames === undefined || deep >= DEEPEST) return entries;
  const lines: Line[] = [];
  for (let level = roots; level.length > 0; level = level.flatMap(({ children }) => children)) {
    lines.push(...level.filter(({ role, backendNodeId }) => role === 'Iframe' && backendNodeId !== undefined));
  }
  for (const line of lines) {
    try {
      const { node } = (await sendIn(tab, session, 'DOM.describeNode', { backendNodeId: line.backendNodeId })) as {
        node?: { frameId?: string };
      };
      const at = node?.frameId === undefined ? undefined : await tab.frames.place(node.frameId);
      const frame = at === undefined ? undefined : await frameOf(tab, at);
      if (at === undefined || frame === undefined) continue;
      const tree = linesOf(await axNodes(tab, at), await cursorsOf(tab, at)).roots;
      const own = numbered(tree, (id) => refs.number(tab.targetId, frame.loaderId, id, frame.id), frame);
      line.framed = tree;
      for (const [n, entry] of [...own, ...(await framesUnder(tab, tree, at.sessionId, refs, deep + 1))]) {
        entries.set(n, entry);
      }
    } catch (error) {
      if (!(error instanceof CdpError || error instanceof PageError)) throw error;
    }
  }
  return entries;
}

/** A snapshot read from the page: its text and what each of its refs is. `keep` makes its refs the session's; until
 * then the last snapshot's stand. */
export interface Read {
  lines: string[];
  entries: ReadonlyMap<number, RefEntry>;
  /** The document it is of. */
  loaderId: string;
  keep(): void;
}

/** Reads the tab's page as a snapshot, or the frame `frame` chose; `DialogOpen` when a dialog holds the page or opens
 * meanwhile, as a page that asks once it loaded does. */
export function readPage(tab: Tab, options: SnapshotOptions = {}, refs: Refs = REFS): Promise<Read> {
  return orDialog(tab, () => readNow(tab, options, refs));
}

async function readNow(tab: Tab, options: SnapshotOptions, refs: Refs): Promise<Read> {
  const at = await chosenPlace(tab);
  const before: Frame = await mainFrame(tab);
  const frame = at === undefined ? undefined : await frameOf(tab, at);
  let scope: number[] | undefined;
  if (options.selector !== undefined) {
    const listId = await remoteAt(tab, at, queryAll, options.selector);
    const found = listId === undefined ? [] : (await nodesOf(tab, listId)).backendNodeIds;
    scope = found.filter((id): id is number => id !== undefined);
    if (scope.length === 0) throw new Failure(`Selector '${options.selector}' did not match any element`);
  }
  const cursors = await cursorsOf(tab, at);
  const nodes = await axNodes(tab, at);
  const { roots, byBackend } = linesOf(nodes, cursors);
  const loaderId = frame?.loaderId ?? before.loaderId;
  const entries = numbered(roots, (id) => refs.number(tab.targetId, loaderId, id, frame?.id), frame);
  for (const [n, entry] of await framesUnder(tab, roots, at?.sessionId, refs)) entries.set(n, entry);
  if ((await mainFrame(tab)).loaderId !== before.loaderId) {
    throw new Failure('The document changed while the snapshot was being captured');
  }
  const shown = scope === undefined ? roots : scope.flatMap((id) => byBackend.get(id) ?? []);
  return {
    lines: rendered(shown, options),
    entries,
    loaderId: before.loaderId,
    keep: () => refs.took(tab, before, entries),
  };
}

/** Takes a snapshot of the tab's page, or of the frame `frame` chose: its text, and its refs kept as the session's. */
export async function snapshot(tab: Tab, options: SnapshotOptions = {}, refs: Refs = REFS): Promise<string[]> {
  const read = await readPage(tab, options, refs);
  read.keep();
  return read.lines;
}
