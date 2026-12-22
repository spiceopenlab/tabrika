// What the driver sets on each page it follows: the page's log, its requests and its frames are heard (events.ts,
// network.ts, page-frames.ts). The agent's own tabs are followed before a command runs there, and what `set`, `network
// route` and `network har` changed holds there too (emulation.ts, routes.ts, har.ts). A tab of the person's own is
// followed only once a command run in it asks for its log, its requests or its frames, and gets nothing else: what was
// set for the agent's tabs never reaches it, and its frames start without waiting for the driver; what such a command
// set goes with the agent (leaving.ts). A frame of another site and a worker have a session of their own; the browser
// holds those of the agent's tabs until they are set up too.

import type { Message, Setup } from './attached-tab.ts';
import { LOOK, OFFLINE } from './emulation.ts';
import { LOG } from './events.ts';
import { FOLLOWED } from './followed.ts';
import { RECORDER } from './har.ts';
import { leaving } from './leaving.ts';
import { NETWORK } from './network.ts';
import { ROUTES } from './routes.ts';
import type { Tab } from './types.ts';

/** Asks the browser to attach the frames and workers of a page that have a process of their own. */
const framesOf = (tab: Tab): Message => [
  'Target.setAutoAttach',
  { autoAttach: true, waitForDebuggerOnStart: tab.own !== false, flatten: true },
];

/** The setup of this host's session. */
export const SETUP: Setup = {
  async tab(tab) {
    LOG.follow(tab);
    NETWORK.follow(tab);
    if (tab.own !== false) {
      RECORDER.follow(tab);
      ROUTES.follow(tab);
      FOLLOWED.add(tab);
    }
    const messages: Message[] = [
      ['Runtime.enable', {}],
      ['Network.enable', {}],
      framesOf(tab),
      ...LOOK.list(tab),
      ...ROUTES.list(tab),
    ];
    // sent in order, answered in any; one the relay or the browser refuses leaves the command to run without it
    await Promise.all(messages.map(([method, params]) => tab.send(method, params).catch(() => {})));
  },
  child(type, tab) {
    return [
      ['Runtime.enable', {}],
      ['Network.enable', {}],
      ...(type === 'iframe' ? ([['Page.enable', {}], framesOf(tab)] as Message[]) : []),
      ...LOOK.list(tab).filter(([method]) => method === OFFLINE),
      ...ROUTES.list(tab, true),
    ];
  },
  going: (tab, where, by) => ROUTES.going(tab, where, by),
  leaving,
};
