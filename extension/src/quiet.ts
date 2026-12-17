// When the browser's downloads bubble stays quiet (background.ts). On macOS the bubble brings the browser to the front
// when it shows, so a download in an agent's tab would take the person's screen. Keeping it quiet only while none of the
// browser's windows has focus did not hold (17 Dec, Chrome 159: 3 of 4 test downloads took the front as they finished).
// So a download an agent's tab starts keeps the bubble quiet while it runs and a little after, whatever the focus says.

/** How long the bubble stays quiet after an agent's download ends: the browser shows it as the download finishes. */
export const QUIET_AFTER_MS = 5_000;
/** A download whose end never came stops keeping the bubble quiet after this long. */
export const LONGEST_QUIET_MS = 10 * 60_000;

/** The agents' downloads in flight: the tab each runs in, and the time it stops keeping the bubble quiet. */
export class AgentDownloads {
  private readonly downloads = new Map<string, { tabId: number; until: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** An agent's tab is about to start a download (`Page.downloadWillBegin`), or one made progress: it keeps the bubble
   * quiet for up to LONGEST_QUIET_MS more. */
  running(guid: string, tabId: number): void {
    this.downloads.set(guid, { tabId, until: this.now() + LONGEST_QUIET_MS });
  }

  /** The download finished or was cancelled (`Page.downloadProgress`): it keeps the bubble quiet a little longer. */
  ended(guid: string): void {
    const download = this.downloads.get(guid);
    if (download) download.until = this.now() + QUIET_AFTER_MS;
  }

  /** The tab is no longer debugged: the end of its downloads will not be heard, so they stop keeping it quiet. */
  dropTab(tabId: number): void {
    for (const [guid, download] of this.downloads) if (download.tabId === tabId) this.downloads.delete(guid);
  }

  /** How many downloads still keep the bubble quiet; the ones past their time are forgotten. */
  count(): number {
    const now = this.now();
    for (const [guid, { until }] of this.downloads) if (until <= now) this.downloads.delete(guid);
    return this.downloads.size;
  }

  /** When the next download stops keeping the bubble quiet, if one does. */
  nextEnd(): number | undefined {
    return this.downloads.size === 0 ? undefined : Math.min(...[...this.downloads.values()].map(({ until }) => until));
  }
}

/** The bubble is quiet while a tab is debugged, and the person is in another app or an agent's download runs. */
export function bubbleQuiet(debugged: number, personAway: boolean, agentDownloading: boolean): boolean {
  return debugged > 0 && (personAway || agentDownloading);
}
