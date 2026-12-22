// `frame <selector>` and `frame main`: which frame of the page the commands act in from now on, in agent-browser 0.45's
// words (test/driver/golden/a-frame.txt). Within a frame a selector names an element of that frame, the snapshot is the
// frame's, and `eval` runs in it; the page's own address, title, text and picture stay the page's. The page itself is
// back at `frame main`, and when the tab goes elsewhere.
import { done, Failure, oneLine, PageError, refused } from './output.ts';
import { chosenPlace } from './page-frames.ts';
import { type Resolved, refNumber, release, resolve } from './refs.ts';
import type { Command, Tab } from './types.ts';

const USAGE = 'frame <selector|main>';
const NO_FRAME = 'Could not find frame for selector';

/** The element a word names; none for a selector that names nothing. One the page cannot read says so in its words. */
async function elementOf(tab: Tab, target: string): Promise<Resolved | undefined> {
  if (refNumber(target) === undefined && !target.startsWith('xpath=')) {
    const found = `document.querySelector(${JSON.stringify(target)}) !== null`;
    try {
      if ((await tab.evaluate(found, undefined, await chosenPlace(tab))) !== true) return undefined;
    } catch (error) {
      if (error instanceof PageError) throw new Failure(`Evaluation error: ${oneLine(error.message)}`);
      throw error;
    }
  }
  return resolve(tab, target);
}

/** `frame <selector|@ref>` and `frame main`. */
export const FRAME: Command = {
  usage: USAGE,
  async run(call, session) {
    const [target] = call.words;
    if (target === undefined || target === '') {
      return refused('Missing arguments for: frame', `Usage: agent-browser ${USAGE}`);
    }
    const tab = await session.tabs.current();
    const { frames } = tab;
    if (frames === undefined) throw new Failure(NO_FRAME);
    if (target === 'main') {
      frames.chosen = undefined;
      return { ...done(), data: { frame: 'main' } };
    }
    const element = await elementOf(tab, target);
    if (element === undefined) throw new Failure(NO_FRAME);
    let frameId: string | undefined;
    let name: string | undefined;
    try {
      const { node } = (await tab.send('DOM.describeNode', { objectId: element.objectId })) as {
        node?: { frameId?: string; nodeName?: string; attributes?: string[] };
      };
      // the page's own root says the frame it is in: only a frame's element names another
      frameId = /^i?frame$/i.test(node?.nodeName ?? '') ? node?.frameId : undefined;
      const attribute = (of: string) => {
        const at = (node?.attributes ?? []).findIndex((each, n) => n % 2 === 0 && each === of);
        return at === -1 ? undefined : node?.attributes?.[at + 1];
      };
      name = attribute('name') || attribute('id') || undefined;
    } finally {
      release(tab, element.objectId);
    }
    // a frame of a site the agent may not see is no frame of its page's
    if (frameId === undefined || (await frames.place(frameId)) === undefined) throw new Failure(NO_FRAME);
    frames.chosen = frameId;
    return { ...done(), data: { frame: name ?? frameId } };
  },
};
