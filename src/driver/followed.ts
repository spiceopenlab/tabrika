// Which pages a change holds for. What a command changes in one of the agent's own tabs (a route on requests, a look, a
// recording) holds for all of them, those it opens later too. A tab of the person's own, which the agent may see as well,
// gets none of it: a command run in that tab changes it alone, and only such a command does. A tab is followed from the
// first command that acts in it, until it goes.
import type { Message } from './attached-tab.ts';
import type { Tab } from './types.ts';

/** A value the agent's own tabs share, and one apart for each tab of the person's. */
export class Shared<T> {
  private readonly make: () => T;
  private readonly own: T;
  private readonly theirs = new WeakMap<Tab, T>();

  constructor(make: () => T) {
    this.make = make;
    this.own = make();
  }

  of(tab: Tab): T {
    if (tab.own !== false) return this.own;
    let value = this.theirs.get(tab);
    if (value === undefined) {
      value = this.make();
      this.theirs.set(tab, value);
    }
    return value;
  }
}

/** Sends a tab's page a message, and its frames and workers with a session of their own the one that is for them.
 * Only the page's own answer is waited for. */
export async function sendAll(tab: Tab, message: (child: boolean) => Message): Promise<void> {
  const [, ...children] = tab.frames?.sessions() ?? [];
  for (const session of children) tab.frames?.sendTo(session, ...message(true)).catch(() => {});
  await tab.send(...message(false));
}

export class Followed {
  private readonly tabs = new Set<Tab>();

  /** Follows one of the agent's own tabs. */
  add(tab: Tab): void {
    this.tabs.add(tab);
  }

  /** Sends a message to every page a change made in `current` holds for. `current`, the tab the command runs in, is the
   * one whose answer counts, and its error is the command's. No other tab is waited for, as a dialog may hold its page
   * until the agent answers it there; one that does not take the message is gone. */
  async send(current: Tab, message: (child: boolean) => Message): Promise<void> {
    if (current.own !== false) {
      this.tabs.add(current);
      for (const tab of this.tabs) if (tab !== current) sendAll(tab, message).catch(() => this.tabs.delete(tab));
    }
    await sendAll(current, message);
  }
}

/** The pages this host's session follows: one host serves one agent. */
export const FOLLOWED = new Followed();
