// What the driver runs in a page and keeps from it. A page's scripts can replace what its own JavaScript world offers
// (`DOMParser`, `navigator.clipboard`, `JSON`), and so read what is given to them or answer in their place. These
// scripts run in the driver's own world of the page, which has the browser's originals and which the page cannot reach:
// a text the agent fetched from elsewhere, the person's clipboard and a site's sign-in never pass through the page's.
import { DialogOpen, Failure, PageError } from './output.ts';
import type { Method, Tab } from './types.ts';

/** The name of that world, as own-world.ts has it: the browser gives one world a name in each document. */
const WORLD = 'tabrika-driver';
/** How long the page may take to say its frames and to make the world. */
const WORLD_MS = 10_000;

/** Runs a script in the driver's own world and gives its value, promises awaited. The page is told of no gesture. */
export type Apart = (expression: string, timeoutMs?: number) => Promise<unknown>;

/** The driver's own world in the document the tab shows now. Once the tab goes to another, its scripts fail. */
export async function apartFrom(tab: Tab): Promise<Apart> {
  const send = (method: Method, params: Record<string, unknown>, timeoutMs?: number) =>
    orDialog(tab, () => tab.send(method, params, timeoutMs));
  const { frameTree } = (await send('Page.getFrameTree', {}, WORLD_MS)) as { frameTree?: { frame?: { id?: string } } };
  const world = { frameId: frameTree?.frame?.id ?? '', worldName: WORLD, grantUniversalAccess: false };
  const { executionContextId } = await send('Page.createIsolatedWorld', world, WORLD_MS);
  if (typeof executionContextId !== 'number') throw new Failure('Could not reach the page: no world for the driver');
  return async (expression, timeoutMs) => {
    const asked = { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true };
    const { result, exceptionDetails } = (await send('Runtime.evaluate', asked, timeoutMs)) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    };
    if (exceptionDetails !== undefined) {
      const { exception, text } = exceptionDetails;
      throw new PageError(exception?.description ?? String(exception?.value ?? text ?? 'an exception'));
    }
    return result?.value;
  };
}

/** Asks the page, unless a dialog holds it or opens meanwhile: it would answer only once the dialog is, which is a later
 * command's to do, so `DialogOpen` is thrown at once. */
export async function orDialog<T>(tab: Tab, ask: () => Promise<T>): Promise<T> {
  if (tab.dialog !== undefined) throw new DialogOpen(tab.dialog);
  let stop = () => {};
  const held = new Promise<never>((_resolve, reject) => {
    stop = tab.on((method) => {
      if (method === 'Page.javascriptDialogOpening' && tab.dialog !== undefined) reject(new DialogOpen(tab.dialog));
    });
  });
  const asked = ask();
  // whichever comes second is heard by no one
  asked.catch(() => {});
  try {
    return await Promise.race([asked, held]);
  } finally {
    stop();
  }
}
