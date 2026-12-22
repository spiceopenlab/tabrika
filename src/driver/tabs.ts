// The agent's tabs, as the driver keeps them: which one commands run in, each tab's `tN` label, the session it is
// attached by, and the dialog its page waits on. The current tab and the labels are saved beside the host's file, so a
// new host goes on in the same tab under the same labels. A host with nothing saved takes a tab of the agent's own or
// opens one: with `TABRIKA_TABS=all` the agent sees the person's tabs too, and only the tabs it opened itself count as
// its own, so it never takes one of theirs.
import type { CdpResult } from './cdp.ts';
import { DialogOpen, Failure, PageError } from './output.ts';
import type { Dialog, Method, Tab, Tabs, Wire } from './types.ts';

/** What is saved of the tabs between hosts (`<agent>.driver-tabs.json`). */
export interface SavedTabs {
  v: 1;
  /** The tab commands run in, by its target id. */
  current?: string;
  /** Each tab's `tN`, by target id; `next` is the number the next tab gets, so a label is never given twice. */
  labels: Record<string, string>;
  next: number;
  /** The tabs the agent opened. */
  own: string[];
  /** The tabs kept at full speed in the background (`tab keep live`). */
  live: string[];
  /** The names given with `tab new --label <name>`, by target id. */
  names: Record<string, string>;
}

export const NOTHING_SAVED: SavedTabs = { v: 1, labels: {}, next: 1, own: [], live: [], names: {} };

/** A target as the browser lists it. */
export interface TargetInfo {
  targetId: string;
  type: string;
  url: string;
  title: string;
}

/** How long a page may take to load before the command goes on without it. */
export const LOAD_MS = 30_000;
/** How long `back` and `forward` wait for a navigation to start: none starts when there is no page to go to. */
const START_MS = 1000;
/** How long a closed tab may stay in the browser's list. */
const CLOSE_MS = 2000;

/** agent-browser answers an alert and a page's "leave this page?" itself, so neither holds the agent; a confirm and a
 * prompt wait for `dialog accept` or `dialog dismiss`. */
const ANSWERED: Readonly<Record<string, boolean>> = { alert: true, beforeunload: true };

/** Waits for a tab's event that `match` accepts: `heard` is true once one came, false after `ms`. */
function seen(
  tab: AttachedTab,
  ms: number,
  match: (method: string, params: Record<string, unknown>) => boolean,
): { heard: Promise<boolean>; stop: () => void } {
  let stop = () => {};
  const heard = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, ms);
    const off = tab.on((method, params) => {
      if (!match(method, params)) return;
      stop();
      resolve(true);
    });
    stop = () => {
      clearTimeout(timer);
      off();
      resolve(false);
    };
  });
  return { heard, stop };
}

/** A tab the driver is attached to. */
class AttachedTab implements Tab {
  readonly targetId: string;
  readonly sessionId: string;
  label: string;
  dialog: Dialog | undefined;
  private readonly wire: Wire;
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private readonly stop: () => void;

  constructor(wire: Wire, targetId: string, sessionId: string, label: string) {
    this.wire = wire;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.label = label;
    this.stop = wire.onEvent(({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === 'Page.javascriptDialogOpening') this.opened(params);
      else if (method === 'Page.javascriptDialogClosed') this.dialog = undefined;
      for (const listener of [...this.listeners]) listener(method, params);
    });
  }

  send(method: Method, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<CdpResult> {
    return this.wire.send(method, params, this.sessionId, timeoutMs);
  }

  on(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async evaluate(expression: string, timeoutMs?: number): Promise<unknown> {
    if (this.dialog !== undefined) throw new DialogOpen(this.dialog);
    let stop = () => {};
    const held = new Promise<never>((_resolve, reject) => {
      stop = this.on((method) => {
        if (method === 'Page.javascriptDialogOpening' && this.dialog !== undefined) reject(new DialogOpen(this.dialog));
      });
    });
    try {
      const evaluated = this.send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true },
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
   * for the agent as it loads (its load waits for the answer). */
  loaded(): Promise<unknown> {
    let off = () => {};
    const asked = new Promise<void>((resolve) => {
      off = this.on((method) => {
        if (method === 'Page.javascriptDialogOpening' && this.dialog !== undefined) resolve();
      });
    });
    return Promise.race([this.wire.next('Page.loadEventFired', this.sessionId, LOAD_MS), asked]).finally(off);
  }

  forget(): void {
    this.stop();
    this.listeners.clear();
  }

  private opened(params: Record<string, unknown>): void {
    const type = String(params.type ?? 'alert');
    if (ANSWERED[type] === true) {
      this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      return;
    }
    this.dialog = { type, message: String(params.message ?? ''), defaultPrompt: String(params.defaultPrompt ?? '') };
  }
}

export interface TabsOptions {
  /** The agent sees the person's tabs too (`TABRIKA_TABS=all`). */
  allTabs: boolean;
  saved: SavedTabs;
  /** Keeps what changed for the next host. */
  save(saved: SavedTabs): void;
}

/** A tab as `tab list` shows it. */
export interface Listed {
  label: string;
  /** The name given with `--label`, if any. */
  name: string | undefined;
  title: string;
  url: string;
  current: boolean;
  live: boolean;
}

export class AgentTabs implements Tabs {
  private readonly wire: Wire;
  private readonly allTabs: boolean;
  private readonly keep: (saved: SavedTabs) => void;
  private readonly saved: SavedTabs;
  private readonly attached = new Map<string, AttachedTab>();
  private active: AttachedTab | undefined;
  /** The tabs in the order they were last used, the newest last: where a closed current tab's place goes. */
  private used: string[] = [];

  constructor(wire: Wire, { allTabs, saved, save }: TabsOptions) {
    this.wire = wire;
    this.allTabs = allTabs;
    this.keep = save;
    this.saved = structuredClone(saved);
    if (saved.current !== undefined) this.used.push(saved.current);
    // a tab the browser stopped debugging (closed, or left to another extension) is attached again when next used
    wire.onEvent(({ method, params }) => {
      if (method !== 'Target.detachedFromTarget') return;
      for (const tab of this.attached.values()) if (tab.sessionId === params.sessionId) this.unattached(tab);
    });
  }

  /** The dialog the current tab's page waits on, if any; nothing is attached or opened to say. */
  waiting(): Dialog | undefined {
    return this.active?.dialog;
  }

  async current(): Promise<AttachedTab> {
    if (this.active !== undefined && this.attached.has(this.active.targetId)) return this.active;
    const pages = await this.pages();
    const visible = new Set(pages.map(({ targetId }) => targetId));
    const mine = (targetId: string) => visible.has(targetId) && (!this.allTabs || this.saved.own.includes(targetId));
    const pick =
      [...this.used].reverse().find(mine) ??
      pages
        .map(({ targetId }) => targetId)
        .filter(mine)
        .sort((a, b) => this.number(a) - this.number(b))[0];
    return pick === undefined ? this.opened() : this.use(pick);
  }

  /** Opens a new tab of the agent's, at about:blank, and makes it the current one. */
  async opened(): Promise<AttachedTab> {
    const { targetId } = await this.wire.send('Target.createTarget', { url: 'about:blank' });
    const id = String(targetId);
    this.saved.own.push(id);
    this.labelOf(id);
    return this.use(id);
  }

  /** Goes to an address in the current tab, and waits for its page to load. */
  async go(url: string, tab?: AttachedTab): Promise<AttachedTab> {
    const into = tab ?? (await this.current());
    const loaded = into.loaded();
    const { errorText, loaderId } = (await into.send('Page.navigate', { url })) as {
      errorText?: string;
      loaderId?: string;
    };
    if (typeof errorText === 'string' && errorText !== '') throw new Failure(`Navigation failed: ${errorText}`);
    if (loaderId !== undefined) await loaded;
    return into;
  }

  /** Goes back or forward in the current tab's history, as the page's own `history` does, and waits for the page:
   * at once when there is none to go to. */
  async step(direction: 'back' | 'forward'): Promise<AttachedTab> {
    const tab = await this.current();
    const { frameTree } = (await tab.send('Page.getFrameTree', {})) as { frameTree?: { frame?: { id?: string } } };
    const main = frameTree?.frame?.id;
    const ofMain = (params: Record<string, unknown>) =>
      (params.frameId ?? (params.frame as { id?: unknown } | undefined)?.id) === main;
    const started = seen(
      tab,
      START_MS,
      (method, params) =>
        /^Page\.(frameStartedLoading|frameNavigated|navigatedWithinDocument)$/.test(method) && ofMain(params),
    );
    const committed = seen(
      tab,
      LOAD_MS,
      (method, params) => /^Page\.(frameNavigated|navigatedWithinDocument)$/.test(method) && ofMain(params),
    );
    try {
      // after the answer: a page that goes away under its own call answers with an error
      await tab.evaluate(`setTimeout(() => history.${direction}(), 0)`);
      if (await started.heard) {
        await committed.heard;
        await this.settled(tab);
      }
    } finally {
      started.stop();
      committed.stop();
    }
    return tab;
  }

  /** Loads the current tab's page again, and waits for it. */
  async reload(): Promise<AttachedTab> {
    const tab = await this.current();
    const loaded = tab.loaded();
    await tab.send('Page.reload', {});
    await loaded;
    return tab;
  }

  /** Every tab the agent sees, labelled, in their labels' order. */
  async list(): Promise<Listed[]> {
    const pages = await this.pages();
    const current = this.active?.targetId ?? this.saved.current;
    return pages
      .map((page) => ({ page, label: this.labelOf(page.targetId) }))
      .sort((a, b) => this.number(a.page.targetId) - this.number(b.page.targetId))
      .map(({ page, label }) => ({
        label,
        name: this.saved.names[page.targetId],
        title: page.title,
        url: page.url,
        current: page.targetId === current,
        live: this.saved.live.includes(page.targetId),
      }));
  }

  /** The tab a word names: `t2`, a name given with `--label`, or a target id. Undefined: none. */
  async find(word: string): Promise<string | undefined> {
    if (/^\d+$/.test(word)) {
      throw new Failure(
        'Expected a tab id like `t2` or a label; positional integers are not accepted (run `agent-browser tab` to list stable tab ids)',
      );
    }
    const pages = await this.pages();
    return pages.find(
      ({ targetId }) =>
        this.saved.labels[targetId] === word || this.saved.names[targetId] === word || targetId === word,
    )?.targetId;
  }

  /** Makes a tab the current one, attached. */
  async use(targetId: string): Promise<AttachedTab> {
    const tab = await this.attach(targetId);
    this.active = tab;
    this.used = [...this.used.filter((id) => id !== targetId), targetId];
    if (this.saved.current !== targetId) {
      this.saved.current = targetId;
      this.store();
    }
    return tab;
  }

  /** Names a tab, as `tab new --label <name>` does. */
  name(targetId: string, name: string): void {
    this.saved.names[targetId] = name;
    this.store();
  }

  /** Closes a tab; the one used before it becomes the current one. */
  async close(targetId: string): Promise<void> {
    await this.wire.send('Target.closeTarget', { targetId });
    // the browser tells of a closed tab a moment later: until then the list, the next command's too, still shows it
    for (const giveUpAt = Date.now() + CLOSE_MS; Date.now() < giveUpAt; ) {
      const { targetInfos } = (await this.wire.send('Target.getTargets', {})) as { targetInfos?: TargetInfo[] };
      if (!(targetInfos ?? []).some((info) => info.targetId === targetId)) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    this.gone(targetId);
  }

  /** Keeps a tab at full speed while it is in the background. */
  async keepLive(targetId: string): Promise<void> {
    // attached alone: the current tab stays the one it was, or none, so a person's tab never becomes the agent's
    const tab = await this.attach(targetId);
    await tab.send('Page.setWebLifecycleState', { state: 'active' });
    if (!this.saved.live.includes(targetId)) this.saved.live.push(targetId);
    this.store();
  }

  /** The tabs the agent opened that are still open. */
  async own(): Promise<string[]> {
    const visible = new Set((await this.pages()).map(({ targetId }) => targetId));
    return this.saved.own.filter((targetId) => visible.has(targetId));
  }

  /** The label of the current tab, or of a tab by its id. */
  labelOf(targetId: string): string {
    let label = this.saved.labels[targetId];
    if (label === undefined) {
      label = `t${this.saved.next++}`;
      this.saved.labels[targetId] = label;
      this.store();
    }
    return label;
  }

  /** The tabs the agent sees; what is saved of tabs no longer open is let go. */
  private async pages(): Promise<TargetInfo[]> {
    const { targetInfos } = (await this.wire.send('Target.getTargets', {})) as { targetInfos?: TargetInfo[] };
    const pages = (targetInfos ?? []).filter(({ type }) => type === 'page');
    const open = new Set(pages.map(({ targetId }) => targetId));
    const known = Object.keys(this.saved.labels);
    if (known.some((targetId) => !open.has(targetId))) {
      for (const targetId of known) if (!open.has(targetId)) this.drop(targetId);
      this.store();
    }
    for (const { targetId } of pages) this.labelOf(targetId);
    return pages;
  }

  /** A tab, attached, without making it the current one. */
  private async attach(targetId: string): Promise<AttachedTab> {
    let tab = this.attached.get(targetId);
    if (tab === undefined) {
      const { sessionId } = await this.wire.send('Target.attachToTarget', { targetId, flatten: true });
      tab = new AttachedTab(this.wire, targetId, String(sessionId), this.labelOf(targetId));
      this.attached.set(targetId, tab);
      // the page's events, a dialog that is already open among them
      await tab.send('Page.enable', {});
    }
    return tab;
  }

  /** Waits until the page is loaded, past a navigation that just started; a page that is replaced meanwhile throws,
   * which is waited past too. */
  private async settled(tab: AttachedTab): Promise<void> {
    const until = Date.now() + LOAD_MS;
    while (Date.now() < until) {
      try {
        if ((await tab.evaluate('document.readyState', 2000)) === 'complete') return;
      } catch (error) {
        if (error instanceof DialogOpen) throw error;
      }
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  private number(targetId: string): number {
    return Number(this.saved.labels[targetId]?.slice(1) ?? Number.MAX_SAFE_INTEGER);
  }

  /** A tab no longer attached: the next command that uses it attaches it again. */
  private unattached(tab: AttachedTab): void {
    tab.forget();
    this.attached.delete(tab.targetId);
    if (this.active === tab) this.active = undefined;
  }

  /** A tab closed: what was kept of it goes, and the one used before it becomes the current one. */
  private gone(targetId: string): void {
    const tab = this.attached.get(targetId);
    if (tab !== undefined) this.unattached(tab);
    this.used = this.used.filter((id) => id !== targetId);
    this.drop(targetId);
    const before = this.used.at(-1);
    if (before !== undefined) this.saved.current = before;
    this.store();
  }

  private drop(targetId: string): void {
    delete this.saved.labels[targetId];
    delete this.saved.names[targetId];
    this.saved.own = this.saved.own.filter((id) => id !== targetId);
    this.saved.live = this.saved.live.filter((id) => id !== targetId);
    if (this.saved.current === targetId) delete this.saved.current;
  }

  private store(): void {
    this.keep(structuredClone(this.saved));
  }
}
