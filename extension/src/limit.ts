// Time limits on browser calls (background.ts). Calls on one tab run one after the other, so a call that never
// answers would hold every later attach and detach of that tab, and the agent would wait for nothing.

/** Settles as the promise does, or fails after `ms` naming `what`. The call itself is not cancelled: `late` gets its
 * answer if it comes after the limit, so that what the call did can be undone. */
export function within<T>(promise: Promise<T>, ms: number, what: string, late?: (value: T) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`tabrika: ${what} took over ${ms / 1000} s`));
    }, ms);
  });
  promise.then(
    (value) => {
      if (timedOut) late?.(value);
    },
    () => {},
  );
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** The longest a script injected into a tab's frames may take. */
export const SCRIPT_LIMIT_MS = 5_000;
/** The longest the browser may take to attach its debugger to a tab, or to end it. */
export const DEBUGGER_LIMIT_MS = 10_000;

/** The part of `chrome.debugger` an attach needs. */
export interface DebuggerCalls {
  attach(target: { tabId: number }, version: string): Promise<void>;
  detach(target: { tabId: number }): Promise<void>;
}

/** Chrome's answer to an attach when a debugger is on the tab already: our own, left by an attach that answered after
 * its limit, or one of another extension. */
const ALREADY_ATTACHED = /already attached/i;

/**
 * Attaches the debugger to a tab within DEBUGGER_LIMIT_MS. An attach that answers after the limit is handed to
 * `late`, which ends it unless the tab was attached since; a debugger of ours left on the tab that way is ended and
 * the attach tried once more. Another extension's debugger is not ours to end: its refusal stands.
 */
export async function attachWithin(
  calls: DebuggerCalls,
  tabId: number,
  late: () => void,
  ms = DEBUGGER_LIMIT_MS,
): Promise<void> {
  const attach = () => within(calls.attach({ tabId }, '1.3'), ms, `attaching to tab ${tabId}`, late);
  try {
    await attach();
  } catch (error) {
    if (!ALREADY_ATTACHED.test(error instanceof Error ? error.message : String(error))) throw error;
    await within(calls.detach({ tabId }), ms, `ending the debugging of tab ${tabId}`).catch(() => {});
    await attach();
  }
}
