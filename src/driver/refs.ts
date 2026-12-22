// The one way a command finds the element it acts on: a ref a snapshot gave (`@e3`, `e3`, `ref=e3`), or a selector
// (CSS, or XPath after `xpath=`). The refs are the session's: a snapshot numbers the elements it shows, an element
// keeps its number across the snapshots of one page, a page loaded again gets new numbers, and no number is given
// twice. A ref names an element of the last snapshot's page only. When the driver itself took the tab elsewhere
// (open, back, reload) the ref is unknown, as agent-browser says it; when the page went elsewhere by itself (a link,
// a form, a script) the ref is from a document that is no longer loaded. An element the page replaced is found again
// by its role and name when one element alone has them.
import { Failure, oneLine, PageError } from './output.ts';
import { describe, query, source } from './page-scripts.ts';
import type { Tab } from './types.ts';

/** An element found: its remote object in the page, the browser's id of its node when known, and how the input
 * commands' errors name it (`<input type="checkbox">`). */
export interface Resolved {
  objectId: string;
  backendNodeId?: number;
  description: string;
}

/** What a snapshot keeps of an element it gave a ref. */
export interface RefEntry {
  backendNodeId: number;
  role: string;
  name: string;
}

/** A page's main frame, and the document loaded in it. */
export interface Frame {
  id: string;
  loaderId: string;
}

/** The refs of the last snapshot, and the page they are of. */
interface Taken {
  targetId: string;
  frame: Frame;
  entries: ReadonlyMap<number, RefEntry>;
  /** How the page left the document, once it did: by itself, or taken elsewhere by the driver. */
  left?: 'page' | 'driver';
  stop: () => void;
}

/** How a snapshot's page left its document, as the page's events last said. */
const leftOf = (taken: Taken): Taken['left'] => taken.left;

/** A ref as an agent writes it: `@e3`, `e3` or `ref=e3`; undefined for a selector. */
export function refNumber(target: string): number | undefined {
  const found = /^(?:@|ref=)?e(\d+)$/.exec(target);
  return found === null ? undefined : Number(found[1]);
}

export const unknownRef = (n: number): Failure => new Failure(`Unknown ref: e${n}`);
export const notFound = (target: string): Failure =>
  new Failure(
    `Element not found: ${target}. Verify the selector, role, or name is correct and the element exists in the DOM.`,
  );
const unloaded = (n: number): Failure =>
  new Failure(
    `Ref @e${n} is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.`,
  );

/** Runs a page script on an element and gives its value; the page's exception is thrown as a `PageError`. */
export async function callOn<T>(
  tab: Tab,
  objectId: string,
  script: (...args: never[]) => unknown,
  ...args: unknown[]
): Promise<T> {
  const { result, exceptionDetails } = (await tab.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: source(script),
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true,
  })) as { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
  if (exceptionDetails !== undefined) {
    throw new PageError(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'an exception');
  }
  return result?.value as T;
}

/** Runs a page script on the page and gives the remote object it answers with, or undefined for null. */
export async function remote(
  tab: Tab,
  script: (...args: never[]) => unknown,
  ...args: unknown[]
): Promise<string | undefined> {
  const call = `(${source(script)})(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;
  const { result, exceptionDetails } = (await tab.send('Runtime.evaluate', { expression: call })) as {
    result?: { objectId?: string; subtype?: string };
    exceptionDetails?: { exception?: { description?: string }; text?: string };
  };
  if (exceptionDetails !== undefined) {
    throw new PageError(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'an exception');
  }
  return result?.subtype === 'null' ? undefined : result?.objectId;
}

/** Lets a remote object go; one already gone is no matter. */
export function release(tab: Tab, objectId: string): void {
  tab.send('Runtime.releaseObject', { objectId }).catch(() => {});
}

/** The page's main frame and its document now. */
export async function mainFrame(tab: Tab): Promise<Frame> {
  const { frameTree } = (await tab.send('Page.getFrameTree', {})) as {
    frameTree?: { frame?: { id?: string; loaderId?: string } };
  };
  return { id: String(frameTree?.frame?.id ?? ''), loaderId: String(frameTree?.frame?.loaderId ?? '') };
}

/** An AX node as `Accessibility.getFullAXTree` gives it, as far as refs read it. */
interface Named {
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  backendDOMNodeId?: number;
}

/** The session's refs. One host serves one agent's session, so the host's one `Refs` is the session's. */
export class Refs {
  private next = 1;
  /** The numbers given, by tab and document, then by element. A tab keeps only its current document's. */
  private readonly given = new Map<string, { loaderId: string; numbers: Map<number, number> }>();
  private taken: Taken | undefined;

  /** The number of an element of a document: the one it was given before, else the next. */
  number(targetId: string, loaderId: string, backendNodeId: number): number {
    let page = this.given.get(targetId);
    if (page?.loaderId !== loaderId) {
      page = { loaderId, numbers: new Map() };
      this.given.set(targetId, page);
    }
    let n = page.numbers.get(backendNodeId);
    if (n === undefined) {
      n = this.next++;
      page.numbers.set(backendNodeId, n);
    }
    return n;
  }

  /** A snapshot's refs replace the last one's; how the page then leaves this document is watched. */
  took(tab: Tab, frame: Frame, entries: ReadonlyMap<number, RefEntry>): void {
    this.taken?.stop();
    let asked = false;
    const taken: Taken = { targetId: tab.targetId, frame, entries, stop: () => {} };
    taken.stop = tab.on((method, params) => {
      if (method === 'Page.frameRequestedNavigation') {
        // the page asks to go elsewhere itself: a link, a form, a script
        if (params.frameId === frame.id && (params.disposition ?? 'currentTab') === 'currentTab') asked = true;
      } else if (method === 'Page.frameNavigated') {
        const now = params.frame as { id?: unknown; parentId?: unknown; loaderId?: unknown } | undefined;
        if (now?.id !== frame.id || now.parentId !== undefined || now.loaderId === frame.loaderId) return;
        if (taken.left !== 'driver') taken.left = asked ? 'page' : 'driver';
        asked = false;
      }
    });
    this.taken = taken;
  }

  /** Forgets every ref, as a new session starts with none. */
  clear(): void {
    this.taken?.stop();
    this.taken = undefined;
    this.given.clear();
    this.next = 1;
  }

  /** The element a ref or a selector names, in this tab. */
  async resolve(tab: Tab, target: string): Promise<Resolved> {
    const n = refNumber(target);
    if (n === undefined) return bySelector(tab, target);
    const taken = this.taken;
    const entry = taken?.entries.get(n);
    if (taken === undefined || entry === undefined || taken.targetId !== tab.targetId || taken.left === 'driver') {
      throw unknownRef(n);
    }
    if ((await mainFrame(tab)).loaderId !== taken.frame.loaderId) {
      // read again: the page's events, heard while the frame was asked for, may have said how it left
      if (leftOf(taken) === 'driver') throw unknownRef(n);
      throw unloaded(n);
    }
    const found = await byNode(tab, entry.backendNodeId);
    if (found !== undefined) return found;
    return recovered(tab, entry);
  }
}

/** The refs of this host's session. */
export const REFS = new Refs();

/** The element a ref or a selector names, in this tab: the one way any command finds its target. */
export function resolve(tab: Tab, target: string): Promise<Resolved> {
  return REFS.resolve(tab, target);
}

/** An element by the browser's id of its node, while it is still in the page. */
async function byNode(tab: Tab, backendNodeId: number): Promise<Resolved | undefined> {
  let objectId: string | undefined;
  try {
    const { object } = (await tab.send('DOM.resolveNode', { backendNodeId })) as { object?: { objectId?: string } };
    objectId = object?.objectId;
  } catch {
    return undefined;
  }
  if (objectId === undefined) return undefined;
  const { connected, description } = await callOn<{ connected: boolean; description: string }>(tab, objectId, describe);
  if (!connected) {
    release(tab, objectId);
    return undefined;
  }
  return { objectId, backendNodeId, description };
}

/** The element that took the place of one the page replaced: the one element of the page with its role and name. */
async function recovered(tab: Tab, { role, name }: RefEntry): Promise<Resolved> {
  const { nodes } = (await tab.send('Accessibility.getFullAXTree', {})) as { nodes?: Named[] };
  const same = (nodes ?? []).filter(
    (node) =>
      node.ignored !== true &&
      node.backendDOMNodeId !== undefined &&
      String(node.role?.value ?? '') === role &&
      String(node.name?.value ?? '') === name,
  );
  if (same.length > 1) {
    throw new Failure(
      `Stale ref for role=${role} name=${oneLine(name)} cannot be recovered: several elements now match. Run snapshot again and use a fresh ref.`,
    );
  }
  const backendNodeId = same[0]?.backendDOMNodeId;
  const found = backendNodeId === undefined ? undefined : await byNode(tab, backendNodeId);
  if (found === undefined) throw new Failure(`Could not locate element with role=${role} name=${oneLine(name)}`);
  return found;
}

/** The first element a CSS or XPath selector names. */
async function bySelector(tab: Tab, selector: string): Promise<Resolved> {
  const objectId = await remote(tab, query, selector);
  if (objectId === undefined) throw notFound(selector);
  const { description } = await callOn<{ description: string }>(tab, objectId, describe);
  return { objectId, description };
}
