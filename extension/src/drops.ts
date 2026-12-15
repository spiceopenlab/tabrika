// When the debugger keeps dropping on one page (background.ts, "other extensions' frames"). Kept apart from the
// browser's APIs, so that the rule is tested on its own (test/drops.test.ts).

/** Past this many drops on one page in DROPS_WINDOW_MS, another extension keeps putting its frame back (a password
 * manager on a sign-in or confirm page, where the frame is the person's own tool): the page is left to it and to the
 * person. A page is one document: a reload or a new page starts the count over, so an agent going through pages, or
 * reloading one to wait for it, is never given up on. */
export const DROPS_BEFORE_GIVING_UP = 20;
export const DROPS_WINDOW_MS = 60_000;

/** The drops of a tab in the last DROPS_WINDOW_MS, on one page. */
export interface PageDrops {
  readonly page: string;
  readonly times: readonly number[];
}

/** Counts a drop on `page` at `now`: the tab's drops after it, and whether to leave the page. */
export function countDrop(
  before: PageDrops | undefined,
  page: string,
  now: number,
): { drops: PageDrops; giveUp: boolean } {
  const earlier = before?.page === page ? before.times.filter((time) => now - time < DROPS_WINDOW_MS) : [];
  const times = [...earlier, now];
  return { drops: { page, times }, giveUp: times.length > DROPS_BEFORE_GIVING_UP };
}

/** A tab's address without its hash: the page when the browser does not say which document it holds. */
export const addressOf = (url: string | undefined): string => (url ?? '').split('#')[0] ?? '';
