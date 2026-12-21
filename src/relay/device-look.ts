// One link as one device sees it (0.22.0): what the device was told of it last, the numbers its browsers drew for its
// Allow, and what the person did there. It stands among the places that show the link (allow-state.ts), as a tab does,
// and hears there how the link goes; device-links.ts says what the device is told then.
import type { AllowSurface, RemoteAsk, ShownWords } from './allow-state.ts';
import type { Browser } from './browser.ts';
import type { ENDED_WHY, FAILED_WHY, TalkAsk } from './device-talk.ts';
import type { Visit } from './device-visit.ts';
import { log } from './log.ts';
import { CODE_LOCKED, HUB_REMOVED, type Pairing, RESTARTED, SIGNATURE_BAD } from './pairing.ts';
import { randomId } from './remote.ts';

type But<Ask, Part extends string> = Ask extends unknown ? Omit<Ask, Part> : never;
/** What a device hears of a link, but which one it is. */
export type Told = But<TalkAsk, 'link'>;
export type FailedWhy = (typeof FAILED_WHY)[number];
type EndedWhy = (typeof ENDED_WHY)[number];

/** How many numbers of one browser are kept: the page may have signed the one before as a new one came. */
const NUMBERS_KEPT = 4;

/** A browser's number for one Allow, and when it was asked. */
export interface Drawn {
  readonly nonce: string;
  readonly at: number;
}

/** How a link that is over with nothing allowed is said. */
export function endedWhy({ state, why = '' }: Pairing): EndedWhy {
  if (state === 'expired') return 'late';
  if (why === CODE_LOCKED) return 'tries';
  // a check's own message, which the computer's page would say whole
  const unknown = why.startsWith('tabrika: ') || [SIGNATURE_BAD, HUB_REMOVED, RESTARTED].includes(why);
  // else its agent never came, its room is gone, or too many others waited
  return unknown ? 'unknown' : 'left';
}

export class LinkLook implements AllowSurface {
  readonly place = `device ${randomId()}`;
  readonly visit: Visit;
  readonly link: string;
  /** What waits about the link, once it was found. */
  remote: RemoteAsk | undefined;
  /** Why the last Allow was not recorded, until the device heard so. */
  failed: FailedWhy | undefined;
  /** The last code typed there was wrong. */
  wrong = false;
  /** The person's answer was given there. */
  mine = false;
  /** Counts what it was asked to say: a look begun before another says nothing. */
  turn = 0;
  private readonly shown: (look: LinkLook, pairing: Pairing | undefined, words: ShownWords) => void;
  private readonly drawn = new Map<Browser, Drawn[]>();
  private state: Told['state'] = 'checking';
  private said = '';

  constructor(
    visit: Visit,
    link: string,
    shown: (look: LinkLook, pairing: Pairing | undefined, words: ShownWords) => void,
  ) {
    this.visit = visit;
    this.link = link;
    this.shown = shown;
  }

  /** Whether the person may still answer it there. */
  get live(): boolean {
    return this.on && (this.state === 'checking' || this.state === 'open');
  }

  /** Whether its device still has it open: not once its connection closed, or it opened the link again. */
  get on(): boolean {
    return this.visit.looks.get(this.link) === this && this.visit.connection.reading;
  }

  show(_id: string, _state: string, pairing: Pairing | undefined, words: ShownWords = {}): void {
    if (this.on) this.shown(this, pairing, words);
  }

  /** Tells the device how the link stands, when that is not what it heard last. */
  say(told: Told): void {
    this.turn += 1;
    const text = JSON.stringify(told);
    if (!this.on || (text === this.said && this.failed === undefined)) return;
    this.state = told.state;
    this.said = text;
    this.failed = undefined;
    this.visit.connection
      .tell({ t: 'ask', ask: { link: this.link, ...told } as TalkAsk })
      .catch((error: unknown) => log('a device was not told how a link stands:', error));
  }

  // ---- the numbers -------------------------------------------------------------------------------------------------

  /** Those of a browser, the newest first. */
  numbers(browser: Browser): readonly Drawn[] {
    return this.drawn.get(browser) ?? [];
  }

  keep(browser: Browser, one: Drawn): void {
    this.drawn.set(browser, [one, ...this.numbers(browser)].slice(0, NUMBERS_KEPT));
  }

  /** A number counts once. */
  spend(browser: Browser, { nonce }: Drawn): void {
    this.drawn.set(
      browser,
      this.numbers(browser).filter((each) => each.nonce !== nonce),
    );
  }
}
