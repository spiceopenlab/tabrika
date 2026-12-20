// Which finished download of the browser is an agent's (background.ts, `findDownload`). The relay tells which download
// is an agent's from its tab's own events, and asks here only where the browser saved it, by its address and when it
// started. The browser's list holds the person's downloads too: a file goes to an agent only when exactly one download
// matches, and only once, never a guess (0.14.0).

/** A finished download as the browser lists it (`chrome.downloads.DownloadItem`), as far as the choice reads it. */
export interface ListedDownload {
  readonly id: number;
  readonly url: string;
  readonly finalUrl: string;
  readonly startTime: string;
}

/** Downloads may start up to this long before the relay heard of them. */
export const DOWNLOAD_CLOCK_SLACK_MS = 2_000;

/** How many downloads given to the relay the extension keeps, newest last: the oldest is forgotten past it. */
export const MAX_CLAIMED = 200;

/** The one download of `url` (as asked, or as it ended up after redirects) that started after `startedAfter` and was
 * not given before; undefined when none matches, or more than one: the person downloaded the same address meanwhile. */
export function pickDownload<T extends ListedDownload>(
  items: readonly T[],
  url: string,
  startedAfter: number,
  claimed: ReadonlySet<number>,
): T | undefined {
  const matching = items.filter(
    (item) =>
      (item.url === url || item.finalUrl === url) &&
      !claimed.has(item.id) &&
      Date.parse(item.startTime) >= startedAfter - DOWNLOAD_CLOCK_SLACK_MS,
  );
  return matching.length === 1 ? matching[0] : undefined;
}

/** The downloads given to the relay with `id` added, newest last, the oldest forgotten past `max`. */
export function claim(claimed: readonly number[], id: number, max = MAX_CLAIMED): number[] {
  return [...claimed.filter((each) => each !== id), id].slice(-max);
}

/** The downloads given to the relay, as kept in the browser's session storage: whole numbers only. */
export function claimsOf(stored: unknown): number[] {
  return Array.isArray(stored) ? stored.filter((id): id is number => Number.isInteger(id)) : [];
}
