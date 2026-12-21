// The sites the person ticked "Skip the second question" for (0.19.0), by link, as this profile's own page sent them
// with Allow. The Read rules on a site lift from the start only for a site in here: never on the relay's word, whose
// list of pairings says which sites a pairing holds and nothing of a tick. Kept in the worker's memory alone, until the
// pairing is held: a worker that stopped or reloaded in between has lost the tick, and the person is asked at the first
// change, as without it. No browser call here, so the tests run it in Node.

/** No profile has this many links waiting at once (the relay holds 5). */
const LINKS_MAX = 32;

export class FirstTicks {
  readonly #links = new Map<string, readonly string[]>();

  /** An answer of the person's leaves this profile for `link`: the sites ticked in it, none in a Refuse or an Allow with
   * no tick. The same link may be open in two tabs, and the relay takes the first answer it hears, which this profile
   * does not know from the other: a site counts only while every answer it sent for the link ticked it. */
  answered(link: string, ticked: readonly string[]): void {
    const before = this.#links.get(link);
    this.#links.delete(link);
    this.#links.set(link, before === undefined ? [...ticked] : before.filter((site) => ticked.includes(site)));
    for (const oldest of this.#links.keys()) {
      if (this.#links.size <= LINKS_MAX) break;
      this.#links.delete(oldest);
    }
  }

  /** The relay took no answer for `link`, which still waits (it said so, or the computer cannot be asked now): the
   * ticks of those answers count for nothing, and the person's next answer starts over. */
  notTaken(link: string): void {
    this.#links.delete(link);
  }

  /** The sites the person ticked in each answer this profile sent for `link`; none for a link it answered nothing on. */
  of(link: string): readonly string[] {
    return this.#links.get(link) ?? [];
  }

  /** The pairing of `link` is held: its ticks counted, once, and no later answer for it ticks anything. */
  held(link: string): void {
    if (this.#links.has(link)) this.#links.set(link, []);
  }
}
