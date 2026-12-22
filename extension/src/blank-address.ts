// The one rule on what a blank page's address is, for the extension and for the relay.

/** Whether the browser reads this address as a blank page's: `about:blank`, whatever follows it after a `?` or a `#`. */
export function isBlank(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  try {
    const { protocol, pathname } = new URL(address);
    return protocol === 'about:' && pathname === 'blank';
  } catch {
    return false; // no address the browser opens
  }
}
