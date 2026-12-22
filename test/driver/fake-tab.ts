// A tab that answers what a test tells it to and keeps what it was sent, for the commands tested with no browser.
import type { BasicSession } from '../../src/driver/basics.ts';
import type { Call, Tab } from '../../src/driver/types.ts';

export type Params = Record<string, unknown>;

/** The driver's own world in the page (src/driver/apart.ts), as `Page.createIsolatedWorld` numbers it here. */
export const OWN_WORLD = 7;

/** A session on a tab that answers each method as it is told to. `evaluate` and `where` are the tab's own, of the page's
 * world; a script of the driver's own world comes as `Runtime.evaluate` with its `contextId`. */
export function sessionOf(
  answer: (method: string, params: Params, emit: (method: string, params: Params) => void) => unknown,
) {
  const listeners = new Set<(method: string, params: Params) => void>();
  const emit = (method: string, params: Params) => {
    for (const listener of [...listeners]) listener(method, params);
  };
  const sent: { method: string; params: Params; timeoutMs?: number }[] = [];
  const went: string[] = [];
  const tab = {
    dialog: undefined,
    async send(method: string, params: Params = {}, timeoutMs?: number) {
      sent.push({ method, params, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
      const given = await answer(method, params, emit);
      return given ?? (method === 'Page.createIsolatedWorld' ? { executionContextId: OWN_WORLD } : {});
    },
    on(listener: (method: string, params: Params) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    evaluate: async (expression: string) => answer('evaluate', { expression }, emit),
    where: async () => ({
      url: went.at(-1) ?? 'http://a.test/',
      title: '',
      ...((await answer('where', {}, emit)) ?? {}),
    }),
  } as unknown as Tab;
  const session = {
    agent: 'drv-1',
    wire: {
      next: async (method: string) => answer(method, {}, emit),
    },
    tabs: {
      current: async () => tab,
      go: async (url: string) => {
        went.push(url);
        return tab;
      },
      opened: async () => tab,
    },
    end() {},
  } as unknown as BasicSession;
  return { session, sent, tab, went };
}

/** A confirm the page opens now, which holds it until the agent answers. */
export function asks(tab: Tab, emit: (method: string, params: Params) => void, message = 'Sure?'): void {
  Object.assign(tab, { dialog: { type: 'confirm', message, defaultPrompt: '' } });
  emit('Page.javascriptDialogOpening', { type: 'confirm', message });
}

export const callOf = (words: string[], flags: Record<string, string | true> = {}, cwd = '/'): Call => ({
  name: '',
  words,
  flags: new Map(Object.entries(flags)),
  cwd,
});
