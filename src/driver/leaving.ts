// What goes with the agent when it leaves a tab of the person's own (`TABRIKA_TABS=all`), whether for another tab or
// for good: nothing it set there may hold for the person after. The tab is then let go, and the browser takes back what
// it does for one that debugs a page; that is not left to it alone, as another agent may be at work in the same tab,
// which keeps the browser at it. A place the agent gave the page (`set geo`) has no other end than that. And the focus
// a page gets with a click or a key it keeps until the person opens the tab and leaves it: no message takes it back.
import type { Message } from './attached-tab.ts';
import { LOOK } from './emulation.ts';
import { scriptsOf } from './init-scripts.ts';
import { lettingGo } from './pointer.ts';
import { endRecording, isRecording } from './record.ts';
import { ROUTES } from './routes.ts';
import { traceEnded } from './trace.ts';
import type { Tab, Wire } from './types.ts';
import { callsOff } from './webmcp.ts';

/** How long the pictures the browser still takes of the page are waited for. */
const DRAWN_MS = 10_000;

/** Takes back all this host's session set in a tab, and gives what the person who runs the agent is told of what ended
 * with it, in lines. What takes no answer is not waited for: a dialog may hold the page, which is the person's to
 * answer from here on. */
export async function leaving(tab: Tab, wire: Wire): Promise<string[]> {
  const said: string[] = [];
  if (isRecording(wire, tab)) {
    try {
      said.push(...((await endRecording(wire))?.lines ?? []));
    } catch (error) {
      said.push(`⚠ ${(error as Error).message}`);
    }
  }
  const trace = await traceEnded(wire, tab);
  if (trace !== undefined) said.push(trace);
  callsOff(wire, tab);
  // a picture under way as a size is taken back would leave the tab's view at that size, times its scale, once it ends
  if (LOOK.size(tab) !== undefined) await tab.drawn?.(DRAWN_MS);
  const send = ([method, params]: Message, session?: string): void => {
    const sent = session === undefined ? tab.send(method, params) : tab.frames?.sendTo(session, method, params);
    sent?.catch(() => {});
  };
  const size = LOOK.size(tab);
  const [, ...children] = tab.frames?.sessions() ?? [];
  // its frames and workers with a session of their own were told of the network and the routes alone
  for (const session of children)
    for (const message of [...LOOK.back(tab, true), ...ROUTES.back(tab)]) send(message, session);
  for (const message of [...ROUTES.back(tab), ...LOOK.back(tab), ...scriptsOf(tab), ...lettingGo(tab)]) send(message);
  await LOOK.restored(tab, size, send);
  return said;
}
