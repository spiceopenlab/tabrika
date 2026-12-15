// The one step an update cannot do by itself, in the words the relay's notification and the command both use.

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
