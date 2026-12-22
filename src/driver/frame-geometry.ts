// Where a frame of the page is on the screen. The pointer acts at a point of the tab's own view, and an element of a
// frame says its place in the frame's: these carry the point through each frame around it, as the page draws it there
// (moved, scaled, turned), see that the frame is in the view, and that nothing of the pages around it covers the point.
import type { Area } from './annotate.ts';
import { CdpError } from './cdp.ts';
import { Failure, oneLine } from './output.ts';
import { ownView } from './own-world.ts';
import { sendIn } from './page-frames.ts';
import { reveal } from './page-scripts.ts';
import { callOn, type Resolved, release } from './refs.ts';
import type { FrameNow, Tab } from './types.ts';

export interface Point {
  x: number;
  y: number;
}

/** How a view is drawn in another: where its corner goes, and where one pixel to the right and one down lead there. */
interface Drawn {
  corner: Point;
  right: Point;
  down: Point;
}

/** A view drawn as itself. */
const ITSELF: Drawn = { corner: { x: 0, y: 0 }, right: { x: 1, y: 0 }, down: { x: 0, y: 1 } };

/** A step in a drawn view, as the view around it sees it. */
const step = ({ right, down }: Drawn, { x, y }: Point): Point => ({
  x: right.x * x + down.x * y,
  y: right.y * x + down.y * y,
});

/** A point of a drawn view, in the view around it. */
function outward(drawn: Drawn, at: Point): Point {
  const { x, y } = step(drawn, at);
  return { x: x + drawn.corner.x, y: y + drawn.corner.y };
}

/** A point of the view around a drawn one, in the drawn one; undefined for a view drawn flat, on a line. */
function inward({ corner, right, down }: Drawn, at: Point): Point | undefined {
  const size = right.x * down.y - right.y * down.x;
  if (Math.abs(size) < 1e-9) return undefined;
  const { x, y } = { x: at.x - corner.x, y: at.y - corner.y };
  return { x: (x * down.y - y * down.x) / size, y: (y * right.x - x * right.y) / size };
}

/** The upright box around a quad's corners. */
function around(corners: readonly Point[]): Area {
  const [across, along] = [corners.map(({ x }) => x), corners.map(({ y }) => y)];
  const [x, y] = [Math.min(...across), Math.min(...along)];
  return { x, y, width: Math.max(...across) - x, height: Math.max(...along) - y };
}

/** A quad as the browser gives it: eight numbers, its corners clockwise from the element's own top left. */
const cornersOf = (quad: readonly number[]): Point[] =>
  [0, 2, 4, 6].map((at) => ({ x: quad[at] ?? 0, y: quad[at + 1] ?? 0 }));

/** The part of a box in another; undefined when they do not meet. */
function shared(a: Area, b: Area): Area | undefined {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/** A frame's element in the page around it, with the session that page answers in. */
interface Owner {
  backendNodeId: number;
  sessionId: string;
  /** The frame whose page holds it, unless it is the tab's own. */
  parent: FrameNow;
}

const gone = (): Failure => new Failure('Element is no longer in the page');

/** The element of the page around a frame that shows it. */
async function ownerOf(tab: Tab, frames: ReadonlyMap<string, FrameNow>, frameId: string): Promise<Owner> {
  const parent = frames.get(frames.get(frameId)?.parentId ?? '');
  if (parent === undefined) throw gone();
  const { backendNodeId } = (await sendIn(tab, parent.sessionId, 'DOM.getFrameOwner', { frameId })) as {
    backendNodeId?: number;
  };
  if (backendNodeId === undefined) throw gone();
  return { backendNodeId, sessionId: parent.sessionId, parent };
}

/** Runs a script on the element that shows a frame, in the driver's own world of the page around it. */
async function onOwner<T>(
  tab: Tab,
  { backendNodeId, sessionId, parent }: Owner,
  script: (...args: never[]) => unknown,
  ...args: unknown[]
): Promise<T> {
  const { object } = (await sendIn(tab, sessionId, 'DOM.resolveNode', { backendNodeId })) as {
    object?: { objectId?: string };
  };
  if (object?.objectId === undefined) throw gone();
  const element: Resolved = {
    objectId: object.objectId,
    backendNodeId,
    description: '<iframe>',
    ...(parent.parentId === undefined ? {} : { frame: parent.id }),
  };
  const own = await ownView(tab, element);
  try {
    return await callOn<T>(tab, own, script, ...args);
  } finally {
    release(tab, own);
    release(tab, element.objectId);
  }
}

/** How large the page a frame shows is, in the frame's own pixels: its element without its border and its padding. */
function roomOf(this: Element): [number, number] {
  const style = getComputedStyle(this);
  const sides = (...names: string[]) =>
    names.reduce((sum, name) => sum + (Number.parseFloat(style.getPropertyValue(name)) || 0), 0);
  return [
    this.clientWidth - sides('padding-left', 'padding-right'),
    this.clientHeight - sides('padding-top', 'padding-bottom'),
  ];
}

/** Where the frames of a page are, asked of the browser once for a command that places several points or elements. */
export class FramePlaces {
  readonly frames: ReadonlyMap<string, FrameNow>;
  private readonly tab: Tab;
  private readonly drawn = new Map<string, Promise<Drawn>>();
  /** The part of the tab's view each frame shows its page in. */
  private readonly shown = new Map<string, Area>();

  private constructor(tab: Tab, frames: ReadonlyMap<string, FrameNow>) {
    this.tab = tab;
    this.frames = frames;
  }

  static async of(tab: Tab): Promise<FramePlaces> {
    return new FramePlaces(tab, (await tab.frames?.now()) ?? new Map());
  }

  /** How a frame's view is drawn in the tab's. */
  view(frameId: string): Promise<Drawn> {
    let drawn = this.drawn.get(frameId);
    if (drawn === undefined) {
      drawn = this.read(frameId);
      this.drawn.set(frameId, drawn);
    }
    return drawn;
  }

  /** How the view the browser answers in for a session is drawn in the tab's: that of the session's outermost frame,
   * which for a frame of another site is not the tab's. */
  session(sessionId: string | undefined): Promise<Drawn> {
    const root = sessionId === undefined ? undefined : this.tab.frames?.rootOf(sessionId);
    return root === undefined ? Promise.resolve(ITSELF) : this.view(root);
  }

  /** The part of a box in the tab's view that a frame shows, the frames around it held to theirs; undefined: none. */
  async inside(frameId: string, box: Area): Promise<Area | undefined> {
    let left: Area | undefined = box;
    for (let id = frameId; left !== undefined; ) {
      const parent = this.frames.get(id)?.parentId;
      if (parent === undefined) break;
      await this.view(id);
      const shown = this.shown.get(id);
      left = shown === undefined ? undefined : shared(left, shown);
      id = parent;
    }
    return left;
  }

  private async read(frameId: string): Promise<Drawn> {
    if (this.frames.get(frameId)?.parentId === undefined) return ITSELF;
    const owner = await ownerOf(this.tab, this.frames, frameId);
    const { model } = (await sendIn(this.tab, owner.sessionId, 'DOM.getBoxModel', {
      backendNodeId: owner.backendNodeId,
    })) as { model?: { content?: number[] } };
    const [width = 0, height = 0] = await onOwner<number[]>(this.tab, owner, roomOf);
    const outer = await this.session(owner.sessionId);
    const [first, second, third, fourth] = cornersOf(model?.content ?? []).map((corner) => outward(outer, corner));
    if (first === undefined || second === undefined || third === undefined || fourth === undefined) throw gone();
    this.shown.set(frameId, around([first, second, third, fourth]));
    const along = (to: Point, length: number, plain: Point): Point =>
      length > 0 ? { x: (to.x - first.x) / length, y: (to.y - first.y) / length } : plain;
    // the two sides that meet at its corner say where every point goes, unless the page draws it in perspective
    const off = Math.hypot(second.x + fourth.x - first.x - third.x, second.y + fourth.y - first.y - third.y);
    if (off > 1) {
      throw new Failure(
        'The page draws the frame around the element in perspective, so where its points are cannot be told',
      );
    }
    return {
      corner: first,
      right: along(second, width, ITSELF.right),
      down: along(fourth, height, ITSELF.down),
    };
  }
}

/** What is at a point of the page a frame's element is in, when it is not that element: named as `div#veil`. It is asked
 * of the tree the element is in, the page's own or a shadow root's, which says its own elements by themselves. */
function cover(this: Element, x: number, y: number): string {
  const tree = this.getRootNode();
  const found = (tree instanceof ShadowRoot ? tree : document).elementFromPoint(x, y);
  if (found === null || found === this || this.contains(found)) return '';
  const tag = found.tagName.toLowerCase();
  if (found.id !== '') return `${tag}#${found.id}`;
  const first = [...found.classList][0];
  return first === undefined ? tag : `${tag}.${first}`;
}

/** The tab's own view: its width and height. */
async function viewOf(tab: Tab): Promise<{ width: number; height: number }> {
  const { cssLayoutViewport } = (await tab.send('Page.getLayoutMetrics', {})) as {
    cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  };
  return { width: cssLayoutViewport?.clientWidth ?? 0, height: cssLayoutViewport?.clientHeight ?? 0 };
}

/** A point of a frame, in the tab's own view. */
export interface Placed extends Point {
  /** Whether the tab's view shows it. */
  inView: boolean;
  /** What covers it in one of the pages around the frame; empty when nothing does. */
  cover: string;
}

/** Places a point of a frame's view in the tab's. */
export async function inTab(tab: Tab, frameId: string, at: Point): Promise<Placed> {
  const places = await FramePlaces.of(tab);
  const point = outward(await places.view(frameId), at);
  const { width, height } = await viewOf(tab);
  if (!(point.x >= 0 && point.y >= 0 && point.x <= width && point.y <= height)) {
    return { ...point, inView: false, cover: '' };
  }
  for (let id = frameId; places.frames.get(id)?.parentId !== undefined; ) {
    const owner = await ownerOf(tab, places.frames, id);
    const there = inward(await places.view(owner.parent.id), point);
    if (there === undefined) return { ...point, inView: false, cover: '' };
    const covered = await onOwner<string>(tab, owner, cover, there.x, there.y);
    if (covered !== '') return { ...point, inView: true, cover: oneLine(covered) };
    id = owner.parent.id;
  }
  return { ...point, inView: true, cover: '' };
}

/** Brings a frame into the tab's view, the outermost frame around it first. */
export async function showFrame(tab: Tab, frameId: string): Promise<void> {
  const frames = (await tab.frames?.now()) ?? new Map<string, FrameNow>();
  const owners: Owner[] = [];
  for (let id = frameId; frames.get(id)?.parentId !== undefined; ) {
    const owner = await ownerOf(tab, frames, id);
    owners.unshift(owner);
    id = owner.parent.id;
  }
  for (const owner of owners) await onOwner(tab, owner, reveal);
}

/** An element's box in the tab's own view, by its remote object or the browser's id of its node, and the frame it is in;
 * undefined for one that takes no room there (the options of a closed list), or that has gone. */
export async function boxInView(
  tab: Tab,
  element: { objectId: string; frame?: string } | { backendNodeId: number; frame?: string },
  places?: FramePlaces,
): Promise<Area | undefined> {
  const { frame, ...named } = element;
  const all = places ?? (await FramePlaces.of(tab));
  const session = frame === undefined ? undefined : all.frames.get(frame)?.sessionId;
  if (frame !== undefined && session === undefined) return undefined;
  let quad: number[] | undefined;
  try {
    const { model } = (await sendIn(tab, session, 'DOM.getBoxModel', named)) as { model?: { border?: number[] } };
    quad = model?.border;
  } catch (error) {
    if (error instanceof CdpError) return undefined;
    throw error;
  }
  if (quad === undefined) return undefined;
  const drawn = await all.session(session);
  const box = around(cornersOf(quad).map((corner) => outward(drawn, corner)));
  return box.width > 0 && box.height > 0 ? box : undefined;
}

/** The part of the tab's page its view shows, in the page's own coordinates: its corner is how far it is scrolled. */
export async function shownPart(tab: Tab): Promise<Area> {
  const { cssVisualViewport: view } = (await tab.send('Page.getLayoutMetrics', {})) as {
    cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  };
  return {
    x: view?.pageX ?? 0,
    y: view?.pageY ?? 0,
    width: view?.clientWidth ?? 0,
    height: view?.clientHeight ?? 0,
  };
}

/** Whether an area holds all of another. */
export const holds = (area: Area, { x, y, width, height }: Area): boolean =>
  x >= area.x && y >= area.y && x + width <= area.x + area.width && y + height <= area.y + area.height;
