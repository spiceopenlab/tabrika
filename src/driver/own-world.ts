// The driver's own JavaScript world in a page and in its frames: what it finds and reads there (the elements of a
// snapshot, an element's box, the element at a point) is the browser's own, as the page's scripts cannot reach this
// world. One per frame and document, made when first needed.
import { orDialog } from './apart.ts';
import { Failure } from './output.ts';
import { mainFrame, sendIn } from './page-frames.ts';
import type { Resolved } from './refs.ts';
import type { FramePlace, Tab } from './types.ts';

/** The name of the driver's own world in a page. */
const WORLD = 'tabrika-driver';
/** The driver's own world in each frame of each tab, and the document it was made in: made again in a new one. */
const worlds = new WeakMap<Tab, Map<string, { loaderId: string; context: number }>>();

/** The driver's own world in the document a frame shows now, or the page itself, by its id: made there, or the one of
 * before, as the browser keeps one world to a name in each document. */
export async function worldIn(tab: Tab, at?: { frameId: string; sessionId: string }): Promise<number> {
  const { executionContextId } = (await sendIn(tab, at?.sessionId, 'Page.createIsolatedWorld', {
    frameId: at?.frameId ?? (await mainFrame(tab)).id,
    worldName: WORLD,
    grantUniversalAccess: false,
  })) as { executionContextId?: number };
  if (typeof executionContextId !== 'number') throw new Failure('Could not reach the page: no world for the driver');
  return executionContextId;
}

/** A script's value in the driver's own world of the page, or of one frame of it. */
export async function readApart(tab: Tab, script: string, at?: FramePlace): Promise<unknown> {
  const contextId = await orDialog(tab, () => worldIn(tab, at));
  return tab.evaluate(script, undefined, { frameId: '', sessionId: tab.sessionId, ...at, contextId });
}

/** The element in the driver's own world: a remote object there, which the caller lets go. */
export async function ownView(tab: Tab, element: Resolved): Promise<string> {
  const described = async (): Promise<number | undefined> => {
    const { node } = (await tab.send('DOM.describeNode', { objectId: element.objectId })) as {
      node?: { backendNodeId?: number };
    };
    return node?.backendNodeId;
  };
  const backendNodeId = element.backendNodeId ?? (await described());
  if (backendNodeId === undefined) throw new Failure('Element is no longer in the page');
  const now = element.frame === undefined ? undefined : (await tab.frames?.now())?.get(element.frame);
  if (element.frame !== undefined && now === undefined) throw new Failure('Element is no longer in the page');
  const frame = now ?? (await mainFrame(tab));
  const inWorld = async (executionContextId: number): Promise<string | undefined> => {
    const { object } = (await sendIn(tab, now?.sessionId, 'DOM.resolveNode', {
      backendNodeId,
      executionContextId,
    })) as { object?: { objectId?: string } };
    return object?.objectId;
  };
  // a world goes with its frame's document: in another one, even one the browser brings back, it is made anew
  const all = worlds.get(tab) ?? new Map<string, { loaderId: string; context: number }>();
  worlds.set(tab, all);
  const made = all.get(frame.id);
  const before = made?.loaderId === frame.loaderId ? await inWorld(made.context).catch(() => undefined) : undefined;
  if (before !== undefined) return before;
  const executionContextId = await worldIn(tab, { frameId: frame.id, sessionId: now?.sessionId ?? tab.sessionId });
  all.set(frame.id, { loaderId: frame.loaderId, context: executionContextId });
  const objectId = await inWorld(executionContextId);
  if (objectId === undefined) throw new Failure('Element is no longer in the page');
  return objectId;
}
