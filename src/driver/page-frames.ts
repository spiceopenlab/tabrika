// The frames of one tab's page, as the browser tells of them: which session each frame's process answers in (a frame of
// another site runs in a process of its own, attached as a session of its own under the tab's), the main JavaScript
// world of each frame, and the frame the commands act in once `frame` chose one. A remote object lives in the session
// that gave it, so the objects a frame's session gave are kept with it, and what names one later is sent there: the
// commands that act on an element need not know which frame it is in.
import { orDialog } from './apart.ts';
import type { CdpResult } from './cdp.ts';
import { Failure } from './output.ts';
import type { FrameNow, FramePlace, Frames, Method, Tab } from './types.ts';

/** A frame or a worker of the page with a session of its own. */
export interface Child {
  readonly sessionId: string;
  /** `iframe`, `worker`, `shared_worker`… */
  readonly type: string;
  /** The target's id: a frame's own id. */
  readonly targetId: string;
  /** The session it was attached under. */
  readonly parent: string;
}

type Send = (
  sessionId: string,
  method: Method,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<CdpResult>;

/** How long a frame that just loaded may take to say its JavaScript world. */
const WORLD_MS = 2000;

interface TreeNode {
  frame?: { id?: string; parentId?: string; loaderId?: string; name?: string; url?: string; securityOrigin?: string };
  childFrames?: TreeNode[];
}

export class PageFrames implements Frames {
  chosen: string | undefined;
  private readonly own: string;
  private readonly send: Send;
  /** What a new child is sent as it starts, before it runs anything of the page's. */
  private readonly started: (child: Child) => void;
  /** Has the page's frames followed, when they are not yet. */
  private readonly followed: () => Promise<void>;
  private readonly children = new Map<string, Child>();
  /** Each frame's main world, by frame id. */
  private readonly worlds = new Map<string, FramePlace>();
  /** The session of each remote object a child gave, by object id. */
  private readonly homes = new Map<string, string>();

  constructor(
    own: string,
    send: Send,
    started: (child: Child) => void,
    followed: () => Promise<void> = async () => {},
  ) {
    this.own = own;
    this.send = send;
    this.started = started;
    this.followed = followed;
  }

  /** Whether a session is the tab's or one of its page's frames' or workers'. */
  owns(sessionId: string | undefined): boolean {
    return sessionId !== undefined && (sessionId === this.own || this.children.has(sessionId));
  }

  /** The session a remote object lives in, when it is not the tab's own. */
  homeOf(objectId: unknown): string | undefined {
    return typeof objectId === 'string' ? this.homes.get(objectId) : undefined;
  }

  sessions(): string[] {
    return [this.own, ...this.children.keys()];
  }

  rootOf(sessionId: string): string | undefined {
    return this.children.get(sessionId)?.targetId;
  }

  /** Keeps what an event of the page says of its frames, sessions and worlds. */
  heard(method: string, params: Record<string, unknown>, from: string): void {
    switch (method) {
      case 'Target.attachedToTarget': {
        const { sessionId, targetInfo } = params as {
          sessionId?: string;
          targetInfo?: { type?: string; targetId?: string };
        };
        if (sessionId === undefined || this.children.has(sessionId)) return;
        const child = {
          sessionId,
          type: String(targetInfo?.type ?? ''),
          targetId: String(targetInfo?.targetId ?? ''),
          parent: from,
        };
        this.children.set(sessionId, child);
        this.started(child);
        return;
      }
      case 'Target.detachedFromTarget':
        this.gone(String(params.sessionId ?? ''));
        return;
      case 'Runtime.executionContextCreated': {
        const { context } = params as {
          context?: { id?: number; auxData?: { frameId?: string; isDefault?: boolean } };
        };
        const frameId = context?.auxData?.frameId;
        if (context?.id === undefined || frameId === undefined || context.auxData?.isDefault !== true) return;
        this.worlds.set(frameId, { frameId, sessionId: from, contextId: context.id });
        return;
      }
      case 'Runtime.executionContextDestroyed':
        this.forget((place) => place.sessionId === from && place.contextId === params.executionContextId);
        return;
      case 'Runtime.executionContextsCleared':
        this.forget((place) => place.sessionId === from);
        return;
      case 'Page.frameNavigated': {
        // the page went elsewhere: its frames went with it, and the commands act in the page again. A chosen frame that
        // goes while the page stays is still the chosen one: a command meant for it says it is gone (`chosenPlace`)
        const { frame } = params as { frame?: { parentId?: string } };
        if (from === this.own && frame?.parentId === undefined) this.chosen = undefined;
        return;
      }
      default:
    }
  }

  async sendTo(
    sessionId: string,
    method: Method,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<CdpResult> {
    const result = await this.send(sessionId, method, params, timeoutMs);
    if (sessionId !== this.own) this.keep(sessionId, result);
    if (method === 'Runtime.releaseObject') this.homes.delete(String(params.objectId));
    return result;
  }

  async place(frameId: string): Promise<FramePlace | undefined> {
    await this.followed();
    // a frame's world may be told a moment after the frame: a frame the page no longer has is waited for no more
    for (const until = Date.now() + WORLD_MS; ; ) {
      const place = this.worlds.get(frameId);
      if (place !== undefined) return place;
      if (Date.now() >= until || !(await this.now()).has(frameId)) return this.worlds.get(frameId);
      await new Promise((done) => setTimeout(done, 25));
    }
  }

  async now(): Promise<Map<string, FrameNow>> {
    const frames = new Map<string, FrameNow>();
    const read = async (sessionId: string): Promise<void> => {
      const { frameTree } = (await this.send(sessionId, 'Page.getFrameTree', {})) as { frameTree?: TreeNode };
      const walk = ({ frame, childFrames }: TreeNode): void => {
        if (frame?.id !== undefined) {
          frames.set(frame.id, {
            id: frame.id,
            parentId: frame.parentId,
            loaderId: String(frame.loaderId ?? ''),
            name: String(frame.name ?? ''),
            url: String(frame.url ?? ''),
            origin: String(frame.securityOrigin ?? ''),
            sessionId,
          });
        }
        for (const child of childFrames ?? []) walk(child);
      };
      if (frameTree !== undefined) walk(frameTree);
    };
    await read(this.own);
    for (const { sessionId, type } of [...this.children.values()]) {
      // one that goes as it is asked is no frame of the page's any more
      if (type === 'iframe') await read(sessionId).catch(() => {});
    }
    return frames;
  }

  private forget(match: (place: FramePlace) => boolean): void {
    for (const [frameId, place] of this.worlds) if (match(place)) this.worlds.delete(frameId);
  }

  /** A child's session ended: what was kept of it, and of those under it, goes. */
  private gone(sessionId: string): void {
    if (!this.children.delete(sessionId)) return;
    this.forget((place) => place.sessionId === sessionId);
    for (const [objectId, home] of this.homes) if (home === sessionId) this.homes.delete(objectId);
    for (const child of [...this.children.values()]) if (child.parent === sessionId) this.gone(child.sessionId);
  }

  /** Keeps the remote objects in a child's answer with the child: an object itself, a node's, or a list's items. */
  private keep(sessionId: string, answer: CdpResult): void {
    const { result, object } = answer as { result?: unknown; object?: unknown };
    const items = Array.isArray(result) ? result.map((item: { value?: unknown }) => item?.value) : [result, object];
    for (const item of items) {
      const objectId = (item as { objectId?: unknown } | undefined | null)?.objectId;
      if (typeof objectId === 'string') this.homes.set(objectId, sessionId);
    }
  }
}

/** A page's main frame, or one of its frames, and the document loaded in it. */
export interface Frame {
  id: string;
  loaderId: string;
}

/** The page's main frame and its document now. */
export async function mainFrame(tab: Tab): Promise<Frame> {
  const { frameTree } = (await tab.send('Page.getFrameTree', {})) as { frameTree?: TreeNode };
  return { id: String(frameTree?.frame?.id ?? ''), loaderId: String(frameTree?.frame?.loaderId ?? '') };
}

/** Sends a method to one of a tab's sessions; undefined: the tab's own, or the one of the object it names. `DialogOpen` when
 * a dialog holds the page or opens meanwhile. */
export function sendIn(
  tab: Tab,
  sessionId: string | undefined,
  method: Method,
  params: Record<string, unknown> = {},
): Promise<CdpResult> {
  const { frames } = tab;
  return orDialog(tab, () =>
    sessionId === undefined || frames === undefined
      ? tab.send(method, params)
      : frames.sendTo(sessionId, method, params),
  );
}

/** Where the commands act when `frame` chose a frame; undefined for the page itself. */
export async function chosenPlace(tab: Tab): Promise<FramePlace | undefined> {
  const frameId = tab.frames?.chosen;
  if (frameId === undefined) return undefined;
  const place = await tab.frames?.place(frameId);
  if (place === undefined) {
    throw new Failure('The selected frame is not in the page any more. Run `frame main`, then select one again.');
  }
  return place;
}
