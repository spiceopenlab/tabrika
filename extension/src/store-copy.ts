// Whether this extension was loaded from Tabrika's folder, which alone gives that copy its updates (0.29.0). Any other, from
// the browser's store, a policy or another program, is the browser's to update, and the folder says nothing about it:
// such a copy says so to the relay, and reloads for no one.

/** Whether this copy is not the folder's: the browser says how it was installed, and asks no permission for it. One it
 * does not say it of is the folder's, as every copy was before. */
export async function fromStore(): Promise<boolean> {
  try {
    const { installType } = await chrome.management.getSelf();
    return typeof installType === 'string' && installType !== 'development';
  } catch {
    return false;
  }
}
