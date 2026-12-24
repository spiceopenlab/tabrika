// A tab the driver is attached to: its page, its frames and workers, what they tell, and what holds the page. A dialog
// that waits for the agent holds the page, which then answers nothing: whatever asks the page is told so rather than
// left to wait. The browser tells of a dialog only as it opens, so a page that answers nothing when the driver comes to
// it is taken as held by one of before.
import { type CdpResult, CdpTimeout } from './cdp.ts';
import { DialogOpen, PageError } from './output.ts';
import { type Child, PageFrames } from './page-frames.ts';
import type { Dialog, FramePlace, Method, Tab, Wire } from './types.ts';
import type { Going } from './who-asks.ts';

/** A target as the browser lists it. */
export interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

/** How long a page may take to load before the command goes on without it. */
export const LOAD_MS = 30_000;
/** How long a page may take to answer the driver at first, before it is taken as held by a dialog of before: this long
 * from the moment the driver attaches, as the relay readies the tab first and waits for the page too; and at the least
 * this long after that. */
const HELD_MS = 5000;
const HELD_LEAST_MS = 1000;

/** What holds a page that answers nothing: the browser tells of a dialog only as it opens. */
const EARLIER: Dialog = { type: 'unknown', message: '', defaultPrompt: '', earlier: true };

/** agent-browser answers an alert and a page's "leave this page?" itself, so neither holds the agent; a confirm and a
 * prompt wait for `dialog accept` or `dialog dismiss`. In a tab of the person's own each of them waits: it is the
 * person's to read, or the agent's by a command it runs there. */
const ANSWERED: Readonly<Record<string, boolean>> = { alert: true, beforeunload: true };

type Listener = (method: string, params: Record<string, unknown>, from: string) => void;

/** A message of the driver's: a method and what it is sent with. */
export type Message = readonly [method: Method, params: Record<string, unknown>];

/** What the driver sets on the pages it acts in (page-setup.ts). */
export interface Setup {
  /** A tab whose page is to be followed, once per attachment. */
  tab(tab: Tab): Promise<void>;
  /** What a frame or a worker of a tab, with a session of its own, is sent as it starts, by its kind (`iframe`,
   * `worker`…). */
  child(type: string, tab: Tab): readonly Message[];
  /** The agent takes a tab somewhere, itself or by a link of a page of the site `by`; the function it gives says that
   * the tab got there. */
  going?(tab: Tab, where: Going, by?: string): Promise<() => void>;
  /** The agent leaves a tab of the person's: what was set there is taken back. Gives what to say of it, in lines. */
  leaving?(tab: Tab, wire: Wire): Promise<string[]>;
}

/** What was sent, or the timeout the connection itself would give; what comes later is dropped. */
function within<T>(sent: Promise<T>, ms: number, method: Method): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new CdpTimeout(`${method} got no answer in ${Math.round(ms / 100) / 10} s`, -32000, method)),
      ms,
    );
  });
  return Promise.race([sent, late]).finally(() => clearTimeout(timer));
}

/** A tab the driver is attached to. */
export class AttachedTab implements Tab {
  readonly targetId: string;
  readonly sessionId: string;
  readonly frames: PageFrames;
  readonly own: boolean;
  label: string;
  dialog: Dialog | undefined;
  /** The session the dialog was told from, which takes its answer. */
  private askedFrom: string;
  private readonly wire: Wire;
  private readonly setup: Setup | undefined;
  private watched: Promise<void> | undefined;
  private readonly listeners = new Set<Listener>();
  /** The pictures the browser still takes of the page, those a command no longer waits for too. */
  private readonly pictures = new Set<Promise<unknown>>();
  private readonly stop: () => void;

  constructor(
    wire: Wire,
    { targetId, sessionId, label, own }: { targetId: string; sessionId: string; label: string; own: boolean },
    setup?: Setup,
  ) {
    this.wire = wire;
    this.setup = setup;
    this.own = own;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.askedFrom = sessionId;
    this.label = label;
    this.frames = new PageFrames(
      sessionId,
      (to, method, params, timeoutMs) => wire.send(method, params, to, timeoutMs),
      (child) => this.started(child),
      () => this.watch(),
    );
    this.stop = wire.onEvent(({ method, params, sessionId: from }) => {
      if (from === undefined || !this.frames.owns(from)) return;
      this.frames.heard(method, params, from);
      if (method === 'Page.javascriptDialogOpening') this.opened(params, from);
      else if (method === 'Page.javascriptDialogClosed') this.dialog = undefined;
      for (const listener of [...this.listeners]) listener(method, params, from);
    });
  }

  send(method: Method, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<CdpResult> {
    const home = method === 'Page.handleJavaScriptDialog' ? this.askedFrom : this.frames.homeOf(params.objectId);
    const to = home ?? this.sessionId;
    if (method !== 'Page.captureScreenshot') return this.frames.sendTo(to, method, params, timeoutMs);
    // the browser goes on with a picture nobody waits for any more, so its answer is still heard then (`drawn`)
    const sent = this.frames.sendTo(to, method, params);
    const over = () => this.pictures.delete(sent);
    this.pictures.add(sent);
    sent.then(over, over);
    return timeoutMs === undefined ? sent : within(sent, timeoutMs, method);
  }

  async drawn(ms: number): Promise<void> {
    if (this.pictures.size === 0) return;
    const all = Promise.allSettled([...this.pictures]);
    await this.unlessHeld(within(all, ms, 'Page.captureScreenshot').catch(() => {}));
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  watch(): Promise<void> {
    this.watched ??= this.unlessHeld(this.setup?.tab(this) ?? Promise.resolve());
    return this.watched;
  }

  /** Waits for the page's first answer. A page that gives none is held by a dialog that was open before the driver came
   * (or by its own script), until it does answer: the commands say so then, rather than wait. */
  async answers(first: Promise<unknown>, since: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          this.dialog ??= EARLIER;
          resolve();
        },
        Math.max(HELD_LEAST_MS, HELD_MS - (Date.now() - since)),
      );
    });
    try {
      await Promise.race([this.unlessHeld(first), late]);
    } finally {
      clearTimeout(timer);
    }
    const free = () => {
      if (this.dialog === EARLIER) this.dialog = undefined;
    };
    if (this.dialog === EARLIER) first.then(free, free);
  }

  /** Waits for what the page was sent, until it is answered or a dialog holds the page: its answer then comes once the
   * dialog is answered, which is a later command's to do. */
  async unlessHeld(sent: Promise<unknown>): Promise<void> {
    sent.catch(() => {});
    if (this.dialog !== undefined) return;
    let off = () => {};
    const held = new Promise<void>((resolve) => {
      off = this.on((method) => {
        if (method === 'Page.javascriptDialogOpening' && this.dialog !== undefined) resolve();
      });
    });
    try {
      await Promise.race([sent, held]);
    } finally {
      off();
    }
  }

  /** Waits for what takes the page away to be answered. A page of the person's may ask first whether to leave it: that
   * is said at once, and the page goes, or stays, once it is answered. */
  async leaves(sent: Promise<CdpResult>): Promise<CdpResult> {
    sent.catch(() => {});
    let off = () => {};
    const asks = new Promise<never>((_resolve, reject) => {
      const look = () => {
        if (this.dialog?.type === 'beforeunload') reject(new DialogOpen(this.dialog));
      };
      off = this.on(look);
      look();
    });
    try {
      return await Promise.race([sent, asks]);
    } finally {
      off();
    }
  }

  async evaluate(expression: string, timeoutMs?: number, at?: FramePlace): Promise<unknown> {
    if (this.dialog !== undefined) throw new DialogOpen(this.dialog);
    let stop = () => {};
    const held = new Promise<never>((_resolve, reject) => {
      stop = this.on((method) => {
        if (method === 'Page.javascriptDialogOpening' && this.dialog !== undefined) reject(new DialogOpen(this.dialog));
      });
    });
    try {
      const evaluated = this.frames.sendTo(
        at?.sessionId ?? this.sessionId,
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
          ...(at === undefined ? {} : { contextId: at.contextId }),
        },
        timeoutMs,
      );
      const { result, exceptionDetails } = (await Promise.race([evaluated, held])) as {
        result?: { type?: string; value?: unknown };
        exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
      };
      if (exceptionDetails !== undefined) {
        const { exception, text } = exceptionDetails;
        throw new PageError(exception?.description ?? String(exception?.value ?? text ?? 'an exception'));
      }
      return result?.type === 'undefined' ? undefined : result?.value;
    } finally {
      stop();
    }
  }

  async where(): Promise<{ url: string; title: string }> {
    try {
      const at = (await this.evaluate('({ url: location.href, title: document.title })')) as {
        url?: unknown;
        title?: unknown;
      };
      return { url: String(at?.url ?? ''), title: String(at?.title ?? '') };
    } catch (error) {
      if (!(error instanceof DialogOpen)) throw error;
      // the page runs nothing while a dialog waits: the browser's list of tabs says where it is
      const { targetInfos } = (await this.wire.send('Target.getTargets', {})) as { targetInfos?: TargetInfo[] };
      const info = (targetInfos ?? []).find(({ targetId }) => targetId === this.targetId);
      return { url: String(info?.url ?? ''), title: String(info?.title ?? '') };
    }
  }

  /** The page's load: resolves once it fired, or after `LOAD_MS`, or at once when the page opens a dialog that waits
   * for the agent as it loads (its load waits for the answer). A page held by a dialog of before (`Dialog.earlier`) hears
   * the driver only once it is left, when the load of the next may have fired: the end of its loading says it too. */
  loaded(): Promise<unknown> {
    const held = this.dialog?.earlier === true;
    let off = () => {};
    const sooner = new Promise<void>((resolve) => {
      off = this.on((method) => {
        const asks = method === 'Page.javascriptDialogOpening' && this.dialog !== undefined;
        if (asks || (held && method === 'Page.frameStoppedLoading')) resolve();
      });
    });
    return Promise.race([this.wire.next('Page.loadEventFired', this.sessionId, LOAD_MS), sooner]).finally(off);
  }

  forget(): void {
    this.stop();
    this.listeners.clear();
  }

  /** A frame or a worker with a session of its own started: it is set up, and goes on. It waits for that (the browser
   * holds it until it is told), so it is told whatever became of the rest. */
  private started({ sessionId, type }: Child): void {
    for (const [method, params] of this.setup?.child(type, this) ?? []) {
      this.frames.sendTo(sessionId, method, params).catch(() => {});
    }
    this.frames.sendTo(sessionId, 'Runtime.runIfWaitingForDebugger', {}).catch(() => {});
  }

  private opened(params: Record<string, unknown>, from: string): void {
    const type = String(params.type ?? 'alert');
    // the page's own session answers for it when both it and a frame's tell of the dialog
    if (this.dialog === undefined || from === this.sessionId) this.askedFrom = from;
    if (this.own && ANSWERED[type] === true) {
      this.frames.sendTo(from, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      return;
    }
    this.dialog = { type, message: String(params.message ?? ''), defaultPrompt: String(params.defaultPrompt ?? '') };
  }
}
