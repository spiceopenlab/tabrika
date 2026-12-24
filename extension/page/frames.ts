// Injected into each frame of an agent's tab, in this extension's isolated world, before the debugger attaches
// (background.ts, "other extensions' frames"): takes out the frames of other extensions, in open and closed shadow
// roots too, and keeps watching for new ones while the page lives. Injected again on each attach: it then sweeps once
// more and keeps its one watcher.
(() => {
  const own = `chrome-extension://${chrome.runtime.id}/`;
  const foreign = (element: Element): boolean =>
    (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) &&
    element.src.startsWith('chrome-extension://') &&
    !element.src.startsWith(own);

  /** `removed`: the ids of the extensions whose frames it took out, each with when it last did (`Date.now()`);
   * `stop()`: leaves their frames alone (the extension gave the page up to them, background.ts `takenOut`) until it is
   * injected again, which the extension does only to work in the page again. */
  type Watcher = {
    sweep(root: Element | Document | ShadowRoot): void;
    removed?: Map<string, number>;
    stop?(): void;
    resume?(): void;
  };
  const world = globalThis as typeof globalThis & { tabrikaFrames?: Watcher };
  if (world.tabrikaFrames) {
    world.tabrikaFrames.resume?.(); // none in a watcher before 0.3.2, which never stops
    world.tabrikaFrames.sweep(document);
    return;
  }

  const removed = new Map<string, number>();
  let stopped = false;
  const takeOut = (element: Element): void => {
    if (stopped) return;
    const src = (element as HTMLIFrameElement).src;
    // an extension's id only (32 letters a to p): the page chose the frame's address, and the agent reads this name
    const id = src.slice('chrome-extension://'.length).split('/')[0] ?? '';
    removed.set(/^[a-p]{32}$/.test(id) ? id : 'an extension', Date.now());
    element.remove();
  };
  const watched = new WeakSet<Node>();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element && foreign(record.target)) {
        takeOut(record.target);
      }
      for (const node of record.addedNodes) if (node instanceof Element) sweep(node);
    }
  });
  const watch = (root: Document | ShadowRoot): void => {
    if (watched.has(root)) return;
    watched.add(root);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  };
  const sweep = (root: Element | Document | ShadowRoot): void => {
    if (stopped) return;
    const elements = root instanceof Element ? [root, ...root.querySelectorAll('*')] : [...root.querySelectorAll('*')];
    for (const element of elements) {
      if (foreign(element)) {
        takeOut(element);
        continue;
      }
      const shadow = element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : null;
      if (shadow) {
        watch(shadow);
        sweep(shadow);
      }
    }
  };
  world.tabrikaFrames = {
    sweep,
    removed,
    stop: () => {
      stopped = true;
    },
    resume: () => {
      stopped = false;
    },
  };
  watch(document);
  sweep(document);
})();
