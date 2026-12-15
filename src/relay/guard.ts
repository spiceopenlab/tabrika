// The new-tab guard, run in every page of an agent tab. A link to a new tab, or `window.open`, would open a tab in front
// of the person's work. The guard hands the address to the relay instead, which opens it in a background tab.
// It hands over only what a click caused (user activation): a page cannot open tabs on its own through it, and the
// relay also limits how many it opens. The page cannot reach the binding: the guard takes it off `window` first.
// A page opened this way has no `window.opener`, and `window.open` returns null to the page that called it.

export const GUARD_BINDING = '__tabrikaOpen';

export const GUARD_SCRIPT = `(() => {
  const binding = window.${GUARD_BINDING};
  delete window.${GUARD_BINDING};
  if (window.__tabrikaGuard) {
    window.__tabrikaGuard(binding); // attached again: the guard is in place, with a new binding
    return;
  }
  let handOver = binding;
  Object.defineProperty(window, '__tabrikaGuard', { value: (next) => { handOver = next; } });
  const hand = (url) => {
    if (typeof handOver !== 'function' || !navigator.userActivation?.isActive) return false;
    try {
      const u = new URL(url, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      handOver(u.href);
      return true;
    } catch { return false; }
  };
  const onClick = (e) => {
    if (e.defaultPrevented || e.button > 1) return;
    const a = e.composedPath().find((n) => n.tagName === 'A' && n.href);
    if (!a || a.hasAttribute('download')) return;
    const target = (a.target || document.querySelector('base[target]')?.target || '').toLowerCase();
    const newTab = (target && !['_self', '_parent', '_top'].includes(target)) || e.button === 1 || e.metaKey || e.ctrlKey || e.shiftKey;
    if (newTab && hand(a.href)) e.preventDefault();
  };
  addEventListener('click', onClick);
  addEventListener('auxclick', onClick);
  const open = window.open;
  window.open = function (url, ...rest) { return url && hand(String(url)) ? null : open.call(this, url, ...rest); };
})();`;

/** The address a page handed over, if it is one the relay may open. */
export function guardedUrl(payload: unknown): string | undefined {
  if (typeof payload !== 'string' || payload.length > 8192) return undefined;
  return /^https?:\/\//.test(payload) ? payload : undefined;
}
