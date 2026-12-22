// How the read commands reach an element: a ref or a selector is found by `resolve` (refs.ts, which the commands are
// given, so a test can give its own), and a function is then called on the element in the page, its value returned
// and the page's handle on the element let go.
import { PageError } from './output.ts';
import type { Tab } from './types.ts';

/** An element found: the page's handle on it, and what the errors call it. */
export interface Resolved {
  objectId: string;
  backendNodeId?: number;
  description: string;
}

/** Finds the element a ref (`@e2`, `e2`, `ref=e2`) or a selector names, or throws agent-browser's own error. */
export type Resolve = (tab: Tab, target: string) => Promise<Resolved>;

/** Calls `fn` (a function's source) on the element with these arguments and gives its value; the page's handle on
 * the element is let go after. */
export async function onElement(
  tab: Tab,
  element: Resolved,
  fn: string,
  args: readonly unknown[] = [],
): Promise<unknown> {
  try {
    const { result, exceptionDetails } = (await tab.send('Runtime.callFunctionOn', {
      objectId: element.objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { type?: string; value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
    };
    if (exceptionDetails !== undefined) {
      const { exception, text } = exceptionDetails;
      throw new PageError(exception?.description ?? String(exception?.value ?? text ?? 'an exception'));
    }
    return result?.type === 'undefined' ? undefined : result?.value;
  } finally {
    await tab.send('Runtime.releaseObject', { objectId: element.objectId }).catch(() => {});
  }
}
