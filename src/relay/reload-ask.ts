// What an update cannot do by itself, in the words the relay's notification, its refusals and the command all use.
import { type StoreCopy, storeAsk } from './store-copy.ts';

/** What the person does for an extension too old to reload itself: once, by hand, on the browser's extensions page. */
export function reloadAsk(browser: string): string {
  const page = /brave/i.test(browser)
    ? 'brave://extensions'
    : /edge/i.test(browser)
      ? 'edge://extensions'
      : 'chrome://extensions';
  return (
    `Tabrika in ${browser} runs old code that cannot update itself: open ${page} and click Reload on Tabrika once ` +
    '(a restart of the browser is not enough). It updates itself after that.'
  );
}

/** What holds a browser's agents back until it runs other code, or undefined while nothing does: the one click of a
 * folder copy that cannot reload itself, or the update of a store copy the relay does not speak with (0.29.0). */
export function updateAsk({
  name,
  needsReload,
  store,
}: {
  name: string;
  needsReload?: boolean;
  store?: StoreCopy | undefined;
}): string | undefined {
  if (store !== undefined) return store.update === undefined ? undefined : storeAsk(name, store.update);
  return needsReload ? reloadAsk(name) : undefined;
}
