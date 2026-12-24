// Why a local agent's connection was refused when only the person's word is missing: one the browser has not allowed, by
// its tool and folder or by its name, waits for their click, and is refused for a while once they said no or did not
// answer (src/relay/local-asks.ts).
// agent-browser drops the words the relay answers with and says "HTTP error: 403 Forbidden", which reads as a fault, so
// the command says them itself, and does not try again: only the person's click changes the answer. The same numbers
// come while no browser is connected or the relay takes newer code, which another try gets past, so the relay is asked
// how the person's word stands, and nothing is guessed from the number.
import type { LocalWords } from '../relay/local-asks.ts';

const HELD_BACK = /(?:HTTP error|server response): (403|503)\b/i;

export interface Named {
  agent: string;
  /** The agent asked for the person's own tabs too (`TABRIKA_TABS=all`), which the browser asks once more. */
  allTabs: boolean;
  /** How the person's word on it stands, as the relay says now; undefined when nothing waits for them, or when the relay
   * did not say (it is restarting, or older than 0.22.0). */
  word(): Promise<LocalWords | undefined>;
}

/** What to tell the agent when its connection waits for the person, or was not allowed by them; undefined when it is
 * something else, which another try may get past. `tries`: how many times it was refused like this. */
export async function notAllowed(said: string, tries: number, { agent, allTabs, word }: Named) {
  if (!HELD_BACK.test(said)) return undefined;
  const { own, all, asker } = (await word()) ?? {};
  const stands = allTabs ? all : own;
  // what the browser asks about, or asked: the tool and folder while the agent's own tabs are the question
  const ofOwn = asker ?? agent;
  const asked = !allTabs ? ofOwn : own === 'refused' && asker !== undefined ? ofOwn : `${agent} with all tabs`;
  if (stands === 'refused') {
    return (
      `tabrika: the person did not allow ${asked} in the browser: they refused, or did not click Allow within 2 minutes. ` +
      'Ask them before you try again: the browser asks them once more, 10 minutes later at the earliest.'
    );
  }
  // a browser that was asleep may take a moment to say that it keeps the name: the person is asked only past that
  if (stands === undefined || tries < 2) return undefined;
  return (
    `tabrika: allow ${asked} in the browser: it asks the person in a tab of its own, for 2 minutes. ` +
    'Tell them, and run this again once they clicked Allow.'
  );
}
