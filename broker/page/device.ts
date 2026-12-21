// The page a hub shows a device (`/device`): it adds one whose tab holds an invite (0.21.0, adding-page.ts), and is
// otherwise where a device that was added answers agents (0.22.0, visit-page.ts). An invite comes first when an agent's
// link is there too: once the device is added, the page is loaded again and the link is next.
import { startAdding } from './adding-page.ts';
import { Kept, type Shelf } from './kept.ts';
import { KEPT } from './talk.ts';
import { startVisit } from './visit-page.ts';
import { kindOf } from './words.ts';

/** A storage of the browser's, looked for at each use: one that keeps nothing for this page throws at its very name. */
const shelf = (of: () => Storage): Shelf => ({
  getItem: (name) => of().getItem(name),
  setItem: (name, text) => of().setItem(name, text),
  removeItem: (name) => of().removeItem(name),
});

const tab = shelf(() => sessionStorage);
const kind = kindOf(navigator.userAgent, navigator.maxTouchPoints);
const kept = new Kept(
  tab,
  shelf(() => localStorage),
);

function holdsInvite(): boolean {
  try {
    return tab.getItem(KEPT) !== null;
  } catch {
    return false;
  }
}

if (holdsInvite()) startAdding(kind, kept);
else startVisit(kind, kept);
