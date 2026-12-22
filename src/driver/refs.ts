// The one way a command finds the element it acts on: a ref a snapshot gave (`@e3`, `e3`, `ref=e3`), or a selector
// (CSS, or XPath after `xpath=`). The refs are the session's: a snapshot numbers the elements it shows, an element
// keeps its number across the snapshots of one page, a page loaded again gets new numbers, and no number is given
// twice. A ref names an element of the last snapshot's page only. When the driver itself took the tab elsewhere
// (open, back, reload) the ref is unknown, as agent-browser says it; when the page went elsewhere by itself (a link,
// a form, a script) the ref is from a document that is no longer loaded. An element the page replaced is found again
// by its role and name when one element alone has them.
//
// What the driver finds, it finds in its own world of the page (own-world.ts), and so it holds each element there: what
// it then asks of one (where it is, whether it may be clicked, what it is called) is the browser's own answer, which a
// page that changed `JSON` or an element's own functions in its world has no part in. Only `eval`, `wait --fn` and the
// like run in the page's.
import { orDialog } from './apart.ts';
import { CdpError } from './cdp.ts';
import { Failure, oneLine, PageError } from './output.ts';
import { worldIn } from './own-world.ts';
import { chosenPlace, type Frame, mainFrame, sendIn } from './page-frames.ts';
import { describe, query, source } from './page-scripts.ts';
import type { FramePlace, Tab } from './types.ts';

/** An element found: its remote object in the page, the browser's id of its node when known, and how the input
 * commands' errors name it (`<input type="checkbox">`). */
export interface Resolved {
  objectId: string;
  backendNodeId?: number;
  description: string;
  /** The frame it is in, by its id; none for the page itself. */
  frame?: string;
}

/** What a snapshot keeps of an element it gave a ref. */
export interface RefEntry {
  backendNodeId: number;
  role: string;
  name: string;
  /** The frame it is in, and the document that frame showed; none for the page itself. */
  frame?: Frame;
}

/** The refs of the last snapshot, and the page they are of. */
interface Taken {
  targetId: string;
  frame: Frame;
  entries: Map<number, RefEntry>;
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
export const notFound = (target: string, inFrame = false): Failure =>
  new Failure(
    `Element not found${inFrame ? ' in the selected frame' : ''}: ${target}. Verify the selector, role, or name is correct and the element exists in the DOM.`,
  );
const unloaded = (n: number): Failure =>
  new Failure(
    `Ref @e${n} is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.`,
  );

/** Runs a page script on an element, in the world it is held in, and gives its value; an exception is thrown as a
 * `PageError`, and `DialogOpen` when a dialog holds the page or opens meanwhile. */
export async function callOn<T>(
  tab: Tab,
  objectId: string,
  script: (...args: never[]) => unknown,
  ...args: unknown[]
): Promise<T> {
  const { result, exceptionDetails } = (await orDialog(tab, () =>
    tab.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: source(script),
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    }),
  )) as { result?: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text?: string } };
  if (exceptionDetails !== undefined) {
    throw new PageError(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'an exception');
  }
  return result?.value as T;
}

/** Runs a page script that only reads in the driver's own world of the page, or of one frame of it, and gives the remote
 * object it answers with, or undefined for null. */
export async function remoteAt(
  tab: Tab,
  at: FramePlace | undefined,
  script: (...args: never[]) => unknown,
  ...args: unknown[]
): Promise<string | undefined> {
  const call = `(${source(script)})(${args.map((arg) => JSON.stringify(arg)).join(', ')})`;
  const asked = async () =>
    sendIn(tab, at?.sessionId, 'Runtime.evaluate', { expression: call, contextId: await worldIn(tab, at) });
  // a page replaced meanwhile took the world with it: the one that came is asked, once
  const answer = await asked().catch((error: unknown) => {
    if (error instanceof CdpError && !error.message.startsWith('tabrika: ')) return asked();
    throw error;
  });
  const { result, exceptionDetails } = answer as {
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

  /** The number of an element of a document: the one it was given before, else the next. `frameId`: the frame that
   * shows the document, when it is not the page itself. */
  number(targetId: string, loaderId: string, backendNodeId: number, frameId?: string): number {
    const key = frameId === undefined ? targetId : `${targetId} ${frameId}`;
    let page = this.given.get(key);
    if (page?.loaderId !== loaderId) {
      page = { loaderId, numbers: new Map() };
      // a page that goes takes its frames with it
      if (frameId === undefined) {
        for (const each of this.given.keys()) if (each.startsWith(`${targetId} `)) this.given.delete(each);
      }
      this.given.set(key, page);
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
    const taken: Taken = { targetId: tab.targetId, frame, entries: new Map(entries), stop: () => {} };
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

  /** The refs an agent may use now, by number. */
  entries(): ReadonlyMap<number, RefEntry> {
    return this.taken?.entries ?? new Map();
  }

  /** Gives an element found without a snapshot (`find role`) its ref: it joins the last snapshot's of the same page. */
  add(tab: Tab, main: Frame, entry: RefEntry): number {
    const n = this.number(tab.targetId, entry.frame?.loaderId ?? main.loaderId, entry.backendNodeId, entry.frame?.id);
    const { taken } = this;
    const same = taken?.targetId === tab.targetId && taken.frame.loaderId === main.loaderId && taken.left === undefined;
    if (same) taken.entries.set(n, entry);
    else this.took(tab, main, new Map([[n, entry]]));
    return n;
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
    if (entry.frame === undefined) return (await byNode(tab, entry.backendNodeId)) ?? recovered(tab, entry);
    // a frame's element: the frame must still be there, with the document it showed
    const now = (await tab.frames?.now())?.get(entry.frame.id);
    if (now?.loaderId !== entry.frame.loaderId) throw unloaded(n);
    const at = { id: now.id, sessionId: now.sessionId };
    return (await byNode(tab, entry.backendNodeId, at)) ?? recovered(tab, entry, at);
  }
}

/** The refs of this host's session. */
export const REFS = new Refs();

/** The element a ref or a selector names, in this tab: the one way any command finds its target. */
export function resolve(tab: Tab, target: string): Promise<Resolved> {
  return REFS.resolve(tab, target);
}

/** A frame, and the session its process answers in. */
interface InFrame {
  id: string;
  sessionId: string;
}

/** An element by the browser's id of its node, while it is still in the page, or in a frame of it. */
export async function byNode(tab: Tab, backendNodeId: number, at?: InFrame): Promise<Resolved | undefined> {
  let objectId: string | undefined;
  try {
    const executionContextId = await worldIn(tab, at && { frameId: at.id, sessionId: at.sessionId });
    const { object } = (await sendIn(tab, at?.sessionId, 'DOM.resolveNode', {
      backendNodeId,
      executionContextId,
    })) as { object?: { objectId?: string } };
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
  return { objectId, backendNodeId, description: oneLine(description), ...(at === undefined ? {} : { frame: at.id }) };
}

/** The element that took the place of one the page replaced: the one element of the page, or of the frame it was in,
 * with its role and name. */
async function recovered(tab: Tab, { role, name }: RefEntry, at?: InFrame): Promise<Resolved> {
  const { nodes } = (await sendIn(
    tab,
    at?.sessionId,
    'Accessibility.getFullAXTree',
    at === undefined ? {} : { frameId: at.id },
  )) as { nodes?: Named[] };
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
  const found = backendNodeId === undefined ? undefined : await byNode(tab, backendNodeId, at);
  if (found === undefined) throw new Failure(`Could not locate element with role=${role} name=${oneLine(name)}`);
  return found;
}

/** The first element a CSS or XPath selector names, in the frame `frame` chose when it chose one. */
async function bySelector(tab: Tab, selector: string): Promise<Resolved> {
  const at = await chosenPlace(tab);
  const objectId = await remoteAt(tab, at, query, selector);
  if (objectId === undefined) throw notFound(selector, at !== undefined);
  return described(tab, objectId, at);
}

/** An element found in the page, or in a frame of it, as a remote object. */
export async function described(tab: Tab, objectId: string, at?: FramePlace): Promise<Resolved> {
  const { description } = await callOn<{ description: string }>(tab, objectId, describe);
  // the page's own script may have changed what its elements say they are
  return { objectId, description: oneLine(String(description)), ...(at === undefined ? {} : { frame: at.frameId }) };
}
