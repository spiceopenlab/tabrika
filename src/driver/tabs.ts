// The agent's tabs, as the driver keeps them: which one commands run in, each tab's `tN` label, the session it is
// attached by, and the dialog its page waits on. The current tab and the labels are saved beside the host's file, so a
// new host goes on in the same tab under the same labels. A host with nothing saved takes a tab of the agent's own or
// opens one: with `TABRIKA_TABS=all` the agent sees the person's tabs too, and only the tabs it opened itself count as
// its own, so it never takes one of theirs. One of theirs it was told to go to is attached while it is the current one,
// and let go as it was as soon as the agent goes elsewhere.
import { AttachedTab, LOAD_MS, type Setup, type TargetInfo } from './attached-tab.ts';
import { DialogOpen, Failure } from './output.ts';
import type { Dialog, Tabs, Wire } from './types.ts';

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
  /** The tabs that run nothing until the agent switches to them (`tab keep frozen`); a file saved before has none. */
  frozen?: string[];
  /** The names given with `tab new --label <name>`, by target id. */
  names: Record<string, string>;
}

export const NOTHING_SAVED: SavedTabs = { v: 1, labels: {}, next: 1, own: [], live: [], names: {} };

/** How a tab may be kept in the background, and what is said of it. */
export const KEEPS = {
  live: 'stays live in the background',
  throttled: 'is throttled in the background',
  frozen: 'is frozen until you switch to it',
} as const;
export type Keep = keyof typeof KEEPS;

/** How long `back` and `forward` wait for a navigation to start: none starts when there is no page to go to. */
const START_MS = 1000;
/** How long a closed tab may stay in the browser's list. */
const CLOSE_MS = 2000;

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

export interface TabsOptions {
  /** The agent sees the person's tabs too (`TABRIKA_TABS=all`). */
  allTabs: boolean;
  saved: SavedTabs;
  /** Keeps what changed for the next host. */
  save(saved: SavedTabs): void;
  /** What is set on each page the driver acts in; none in a test that needs none. */
  setup?: Setup;
}

/** A tab as `tab list` shows it. */
export interface Listed {
  targetId: string;
  label: string;
  /** The name given with `--label`, if any. */
  name: string | undefined;
  title: string;
  url: string;
  current: boolean;
  live: boolean;
  frozen: boolean;
}

export class AgentTabs implements Tabs {
  private readonly wire: Wire;
  private readonly allTabs: boolean;
  private readonly keep: (saved: SavedTabs) => void;
  private readonly saved: SavedTabs;
  private readonly attached = new Map<string, AttachedTab>();
  private readonly setup: Setup | undefined;
  private active: AttachedTab | undefined;
  /** What there is to say of the tabs left, in lines. */
  private readonly said: string[] = [];
  /** The tabs in the order they were last used, the newest last: where a closed current tab's place goes. */
  private used: string[] = [];

  constructor(wire: Wire, { allTabs, saved, save, setup }: TabsOptions) {
    this.wire = wire;
    this.setup = setup;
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

  /** The tab commands run in. One this host just came to may be held by a dialog of before, which only a command that
   * can do something about it takes (`held`). */
  async current({ held = false }: { held?: boolean } = {}): Promise<AttachedTab> {
    if (this.active !== undefined && this.attached.has(this.active.targetId)) return this.active;
    const pages = await this.pages();
    const visible = new Set(pages.map(({ targetId }) => targetId));
    const mine = (targetId: string) => visible.has(targetId) && this.isOwn(targetId);
    const pick =
      [...this.used].reverse().find(mine) ??
      pages
        .map(({ targetId }) => targetId)
        .filter(mine)
        .sort((a, b) => this.number(a) - this.number(b))[0];
    if (pick === undefined) return this.opened();
    const tab = await this.use(pick);
    if (!held && tab.dialog !== undefined) throw new DialogOpen(tab.dialog);
    return tab;
  }

  /** Opens a new tab of the agent's, at about:blank, and makes it the current one. */
  async opened(): Promise<AttachedTab> {
    const { targetId } = await this.wire.send('Target.createTarget', { url: 'about:blank' });
    const id = String(targetId);
    this.saved.own.push(id);
    this.labelOf(id);
    return this.use(id);
  }

  /** Goes to an address in the current tab, or in `tab`, and waits for its page to load. The agent gave the address
   * itself, unless `by` is there: the site of the page whose link gave it. */
  async go(url: string, tab?: AttachedTab, by?: string): Promise<AttachedTab> {
    const into = tab ?? (await this.current({ held: true }));
    const arrived = await this.setup?.going?.(into, { to: url }, by);
    try {
      const held = into.dialog?.earlier === true;
      const loaded = into.loaded();
      const { errorText, loaderId } = (await into.leaves(into.send('Page.navigate', { url }))) as {
        errorText?: string;
        loaderId?: string;
      };
      if (typeof errorText === 'string' && errorText !== '') throw new Failure(`Navigation failed: ${errorText}`);
      if (loaderId !== undefined) await loaded;
      if (held) await this.left(into);
    } finally {
      arrived?.();
    }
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
    const arrived = await this.setup?.going?.(tab, 'step');
    try {
      // after the answer: a page that goes away under its own call answers with an error
      await tab.evaluate(`setTimeout(() => history.${direction}(), 0)`);
      if (await started.heard) {
        await committed.heard;
        await this.settled(tab);
      } else if (tab.dialog !== undefined) throw new DialogOpen(tab.dialog);
    } finally {
      started.stop();
      committed.stop();
      arrived?.();
    }
    return tab;
  }

  /** Loads the current tab's page again, and waits for it. */
  async reload(): Promise<AttachedTab> {
    const tab = await this.current({ held: true });
    const held = tab.dialog?.earlier === true;
    const arrived = await this.setup?.going?.(tab, 'again');
    try {
      const loaded = tab.loaded();
      await tab.leaves(tab.send('Page.reload', {}));
      await loaded;
      if (held) await this.left(tab);
    } finally {
      arrived?.();
    }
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
        targetId: page.targetId,
        label,
        name: this.saved.names[page.targetId],
        title: page.title,
        url: page.url,
        current: page.targetId === current,
        live: this.saved.live.includes(page.targetId),
        frozen: this.isFrozen(page.targetId),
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
    // a frozen page answers nothing: it runs again before anything is asked of it
    if (this.isFrozen(targetId)) await this.pace(tab, 'throttled');
    // a tab of the person's is not followed until a command run in it needs it: nothing of it is read or changed
    if (tab.own) await tab.watch();
    this.active = tab;
    this.used = [...this.used.filter((id) => id !== targetId), targetId];
    if (this.saved.current !== targetId) {
      this.saved.current = targetId;
      this.store();
    }
    await this.leave();
    return tab;
  }

  /** The agent goes: nothing it set stays on in a tab of the person's. */
  async end(): Promise<void> {
    this.active = undefined;
    await this.leave();
  }

  /** What there is to say of the tabs left since it was last asked, for the agent. */
  told(): string {
    return this.said
      .splice(0)
      .map((line) => `${line}\n`)
      .join('');
  }

  /** Names a tab, as `tab new --label <name>` does. */
  name(targetId: string, name: string): void {
    this.saved.names[targetId] = name;
    this.store();
  }

  /** The name a tab was given, if any. */
  nameOf(targetId: string): string | undefined {
    return Object.hasOwn(this.saved.names, targetId) ? this.saved.names[targetId] : undefined;
  }

  /** Closes a tab; the one used before it becomes the current one. */
  async close(targetId: string): Promise<void> {
    await this.wire.send('Target.closeTarget', { targetId });
    // the browser tells of a closed tab a moment later: until then the list, the next command's too, still shows it
    for (const giveUpAt = Date.now() + CLOSE_MS; Date.now() < giveUpAt; ) {
      const { targetInfos } = (await this.wire.send('Target.getTargets', {})) as { targetInfos?: TargetInfo[] };
      if (!(targetInfos ?? []).some((info) => info.targetId === targetId)) break;
      const asks = this.attached.get(targetId)?.dialog;
      if (asks?.type === 'beforeunload') throw new DialogOpen(asks);
      await new Promise((done) => setTimeout(done, 50));
    }
    this.gone(targetId);
  }

  /** Keeps a tab in the background at full speed, at the browser's own slower pace, or frozen. */
  async keepAt(targetId: string, keep: Keep): Promise<void> {
    if (keep === 'frozen' && targetId === (this.active?.targetId ?? this.saved.current)) {
      throw new Failure('Cannot freeze the active tab; switch to another tab first, then run `tab keep frozen <tab>`');
    }
    if (keep !== 'throttled' && !this.isOwn(targetId)) {
      throw new Failure(
        `Tab [${this.labelOf(targetId)}] is the person's own: \`tab keep ${keep}\` is for the tabs you opened, as it would hold there after you leave`,
      );
    }
    // attached alone: the current tab stays the one it was, or none, so a person's tab never becomes the agent's
    await this.pace(await this.attach(targetId), keep);
    await this.leave();
  }

  private async pace(tab: AttachedTab, keep: Keep): Promise<void> {
    const { targetId } = tab;
    // a page that a dialog holds takes them once the dialog is answered: that is not waited for
    await tab.unlessHeld(tab.send('Page.setWebLifecycleState', { state: keep === 'frozen' ? 'frozen' : 'active' }));
    if (keep !== 'frozen') {
      await tab.unlessHeld(tab.send('Emulation.setFocusEmulationEnabled', { enabled: keep === 'live' }));
    }
    const without = (list: readonly string[] | undefined) => (list ?? []).filter((id) => id !== targetId);
    this.saved.live = [...without(this.saved.live), ...(keep === 'live' ? [targetId] : [])];
    this.saved.frozen = [...without(this.saved.frozen), ...(keep === 'frozen' ? [targetId] : [])];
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
      const since = Date.now();
      const { sessionId } = await this.wire.send('Target.attachToTarget', { targetId, flatten: true });
      const own = this.isOwn(targetId);
      const label = this.labelOf(targetId);
      tab = new AttachedTab(this.wire, { targetId, sessionId: String(sessionId), label, own }, this.setup);
      this.attached.set(targetId, tab);
      await tab.answers(tab.send('Page.enable', {}), since);
    }
    return tab;
  }

  /** Lets go of each tab of the person's but the current one, once what the agent set there is taken back: the page's
   * dialogs, its requests and its look are the person's alone again. */
  private async leave(): Promise<void> {
    for (const tab of [...this.attached.values()]) {
      if (tab.own || tab === this.active) continue;
      this.said.push(...((await this.setup?.leaving?.(tab, this.wire)) ?? []));
      this.wire.send('Target.detachFromTarget', { sessionId: tab.sessionId }).catch(() => {});
      this.unattached(tab);
    }
  }

  /** Whether a tab is the agent's own: each one it sees, unless it sees the person's too. */
  private isOwn(targetId: string): boolean {
    return !this.allTabs || this.saved.own.includes(targetId);
  }

  /** Waits for the page that took the place of one held by a dialog of before, up to a dialog of its own. */
  private async left(tab: AttachedTab): Promise<void> {
    try {
      await this.settled(tab);
    } catch (error) {
      if (!(error instanceof DialogOpen)) throw error;
    }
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

  private isFrozen(targetId: string): boolean {
    return this.saved.frozen?.includes(targetId) === true;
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
    if (this.isFrozen(targetId)) this.saved.frozen = this.saved.frozen?.filter((id) => id !== targetId) ?? [];
    if (this.saved.current === targetId) delete this.saved.current;
  }

  private store(): void {
    this.keep(structuredClone(this.saved));
  }
}
