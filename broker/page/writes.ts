// The first changes that wait for this device (0.23.0): an agent it allowed wants to change something on a site, and the
// person answers here or on the computer, whichever comes first. What waits is the computer's word, whole each time. An
// Allow is signed by the passkey over the very agent and site the card names (extension/src/device-allow.ts, `writeText`),
// made before the click, since a browser refuses a passkey asked later. No press counts in a card's first second, nor in
// the first one after what stands there changed: it was meant for what stood there before. It draws nothing, so Node runs
// every rule.
import type { Bytes } from '../../extension/src/bytes.ts';
import {
  type DeviceWrite,
  NONCE_AGAIN_MS,
  NONCE_MS,
  type Signing,
  writeChallenge,
  writeText,
} from '../../extension/src/device-allow.ts';
import type { FromDevice, TalkHome, TalkWrite, WRITE_FAILED } from '../../src/relay/device-talk.ts';
import { answerOf, type PasskeyAnswer } from './passkey.ts';

/** How long nothing on the cards answers a press once what they show changed. */
const CARD_ARM_MS = 1_000;
/** How long the page says of a question the computer said no more of that it is not there any more. */
export const GONE_MS = 60_000;
/** New numbers are asked this far apart at least, and not for ones younger than this as the page is looked at. */
const YOUNG_MS = 5_000;

type OpenWrite = Extract<TalkWrite, { state: 'open' }>;

/** Why the last answer did not count. `moved`: what is asked changed while the person confirmed, so nothing was sent;
 * the rest is the computer's own word. */
export type WriteFailed = (typeof WRITE_FAILED)[number] | 'moved';

/** One first change on this page. `write` is the computer's last word but why an answer failed, which counts once
 * (`failed`). `doing`: the person's answer waits for the device's check, or for the computer. `gone`: the computer says
 * no more of it, though it was being answered: their answer was `sent`, or nothing was yet. */
export interface Card {
  key: string;
  write: TalkWrite;
  /** Everything it shows of what is asked, to know whether that changed. */
  shows: string;
  /** When its number came, by the page's clock, and one the passkey signed already. */
  numbersAt: number;
  used?: string | undefined;
  failed?: WriteFailed | undefined;
  doing?: 'confirm' | 'allow' | 'keep' | undefined;
  gone?: 'sent' | 'asked' | undefined;
  goneAt?: number | undefined;
}

/** The cards as they are drawn; none answers a press before `armsAt`. */
export interface Waiting {
  cards: readonly Card[];
  armsAt: number;
}

/** What the cards need of the page (visit.ts, entry.ts). */
export interface WritesDesk {
  now(): number;
  later(ms: number, work: () => void): () => void;
  seen(): boolean;
  /** The channel the computer hears this page on; undefined while it does not. */
  signing(): Signing | undefined;
  confirm(challenge: Bytes, credential: string): Promise<PasskeyAnswer | undefined>;
  forget(): void;
  touch(): void;
  say(message: FromDevice): void;
  show(): void;
}

const keyOf = ({ pairing, site }: { pairing: string; site: string }): string => `${pairing} ${site}`;
const isOpen = ({ write, gone }: Card): boolean => write.state === 'open' && gone === undefined;

/** Whether its number may still be signed: young enough, and not signed before. Else the page asks new ones. */
export const isFresh = ({ write, numbersAt, used }: Card, now: number): boolean =>
  write.state === 'open' && write.nonce !== used && now - numbersAt < NONCE_MS;

/** Whether a press of "Keep it read-only" counts now, and one of "Allow changes". One passkey is asked at a time. */
export const mayKeep = (card: Card, { armsAt }: Waiting, now: number): boolean =>
  isOpen(card) && card.doing === undefined && now >= armsAt;
export const mayAllow = (card: Card, waiting: Waiting, now: number): boolean =>
  mayKeep(card, waiting, now) && isFresh(card, now) && waiting.cards.every(({ doing }) => doing !== 'confirm');

export class Writes {
  readonly #desk: WritesDesk;
  #cards: readonly Card[] = [];
  /** Those whose answer was on its way as their connection ended. */
  #before: readonly Card[] = [];
  /** They are on the page: no link is open on it, and the computer is heard. */
  #visible = false;
  #armsAt = 0;
  #shown = '[]';
  /** What is shown changed while nobody looked. */
  #unseen = false;
  /** One waited as the connection ended. */
  #waited = false;
  /** What the passkey signs to allow each. */
  readonly #ready = new Map<string, { text: string; challenge?: Bytes }>();
  #askedAt = Number.NEGATIVE_INFINITY;
  #noNumbers = (): void => undefined;
  #noGone = (): void => undefined;

  constructor(desk: WritesDesk) {
    this.#desk = desk;
  }

  /** Whether the page has a reason to look for the computer again: one waited there as it was cut off. */
  get waited(): boolean {
    return this.#waited;
  }

  // ---- what the computer says --------------------------------------------------------------------------------------

  /** All that waits and the last that ended, as the computer says them now. One older than 0.23.0 says none, so nothing
   * here is ever sent to it. */
  heard({ writes, working }: TalkHome): void {
    const now = this.#desk.now();
    const before = this.#cards;
    const next = (writes ?? []).map((said) => {
      const was = before.find(({ key }) => key === keyOf(said));
      if (said.state === 'open') return opened(said, was, now);
      return { key: keyOf(said), write: said, shows: JSON.stringify(said), numbersAt: now };
    });
    // the person was at it, and hears so, while the agent works
    const left = [...before, ...this.#before].flatMap((was): Card[] => {
      if (was.doing === undefined && was.gone === undefined) return [];
      if (next.some(({ key }) => key === was.key) || !working.some(({ pairing }) => pairing === was.write.pairing))
        return [];
      const gone = was.gone ?? (was.doing === 'confirm' ? 'asked' : 'sent');
      return [{ ...was, doing: undefined, failed: undefined, gone, goneAt: was.goneAt ?? now }];
    });
    this.#cards = [...next, ...left];
    this.#before = [];
    this.#waited = false;
    if (before.some(({ doing }) => doing === 'confirm') && !this.#confirms()) this.#desk.forget();
  }

  /** The connection is over, and what was on its way with it. */
  cut(): void {
    this.#noNumbers();
    this.#noGone();
    if (this.#cards.length === 0) return;
    this.#waited = this.#cards.some(isOpen);
    this.#before = this.#cards.filter(({ doing }) => doing === 'allow' || doing === 'keep');
    this.#cards = [];
    this.#ready.clear();
  }

  #confirms(): boolean {
    return this.#cards.some(({ doing }) => doing === 'confirm');
  }

  // ---- what is drawn -----------------------------------------------------------------------------------------------

  /** The cards as the page is about to be drawn, none while it has something else to ask (`free`). What the passkey
   * would sign is made here, so that the click asks for it at once, and new numbers are asked in time. */
  stand(free: boolean): Waiting {
    this.#visible = free && this.#desk.signing() !== undefined;
    if (!this.#visible && this.#confirms()) {
      this.#desk.forget();
      this.#cards = this.#cards.map((card) => (card.doing === 'confirm' ? { ...card, doing: undefined } : card));
    }
    const now = this.#desk.now();
    this.#forgetGone(now);
    const cards = this.#visible ? this.#cards : [];
    const shown = JSON.stringify(cards.map(({ key, shows, failed, gone }) => [key, shows, failed, gone]));
    if (shown !== this.#shown) this.#armsAt = now + CARD_ARM_MS;
    if (shown !== this.#shown && !this.#desk.seen()) this.#unseen = true;
    this.#shown = shown;
    this.#prepare(cards);
    this.#renew();
    return { cards, armsAt: this.#armsAt };
  }

  /** One that is not there any more was said long enough. */
  #forgetGone(now: number): void {
    this.#noGone();
    this.#cards = this.#cards.filter(({ goneAt }) => goneAt === undefined || now - goneAt < GONE_MS);
    const first = Math.min(...this.#cards.map(({ goneAt }) => goneAt ?? Number.POSITIVE_INFINITY));
    if (Number.isFinite(first)) this.#noGone = this.#desk.later(first + GONE_MS - now, () => this.#desk.show());
  }

  /** The page is looked at again: what changed meanwhile is read first, and the numbers may be old. */
  wake(): void {
    const now = this.#desk.now();
    if (this.#unseen) this.#armsAt = now + CARD_ARM_MS;
    this.#unseen = false;
    if (this.#cards.some((card) => isOpen(card) && now - card.numbersAt >= YOUNG_MS)) this.#numbers();
  }

  #prepare(cards: readonly Card[]): void {
    const signing = this.#desk.signing();
    if (signing === undefined) return;
    for (const { key, write } of cards) {
      if (write.state !== 'open') continue;
      const text = writeText(signing, signed(write));
      if (this.#ready.get(key)?.text === text) continue;
      this.#ready.set(key, { text });
      void writeChallenge(signing, signed(write)).then((challenge) => {
        if (this.#ready.get(key)?.text === text) this.#ready.set(key, { text, challenge });
      });
    }
  }

  // ---- the numbers -------------------------------------------------------------------------------------------------

  /** Asks new numbers well before the oldest is too old. */
  #renew(): void {
    this.#noNumbers();
    const open = this.#visible ? this.#cards.filter(isOpen) : [];
    if (open.length === 0) return;
    const due = open.map(({ write, used, numbersAt }) =>
      write.state === 'open' && write.nonce === used ? 0 : numbersAt + NONCE_AGAIN_MS,
    );
    this.#noNumbers = this.#desk.later(Math.max(0, Math.min(...due) - this.#desk.now()), () => this.#numbers());
  }

  /** While the person looks: `wake` asks for them else. A passkey being asked signs the number it was given, so none is
   * asked meanwhile, and a browser that gives none is not asked all the time. */
  #numbers(): void {
    this.#noNumbers();
    const now = this.#desk.now();
    if (!this.#visible || this.#desk.signing() === undefined || !this.#desk.seen()) return;
    if (this.#confirms() || now - this.#askedAt < YOUNG_MS) {
      this.#noNumbers = this.#desk.later(YOUNG_MS, () => this.#numbers());
      return;
    }
    this.#askedAt = now;
    this.#desk.say({ t: 'numbers' });
    this.#renew();
  }

  // ---- the person's answer -----------------------------------------------------------------------------------------

  /** The person's click on "Allow changes": the passkey signs what the card names, and that is all that is sent. The
   * browser is asked before anything else happens. */
  async allow(pairing: string, site: string): Promise<void> {
    const [card, signing] = [this.#card({ pairing, site }), this.#desk.signing()];
    if (card === undefined || signing === undefined || card.write.state !== 'open') return;
    if (!mayAllow(card, { cards: this.#cards, armsAt: this.#armsAt }, this.#desk.now())) return;
    this.#desk.touch();
    const { credential, h } = signing;
    const what = signed(card.write);
    const { text, challenge } = this.#ready.get(card.key) ?? {};
    const asking =
      challenge !== undefined && text === writeText(signing, what)
        ? this.#desk.confirm(challenge, credential)
        : writeChallenge(signing, what).then((made) => this.#desk.confirm(made, credential));
    this.#set(card.key, { doing: 'confirm', failed: undefined });
    const answer = await asking;
    const after = this.#card({ pairing, site });
    if (this.#desk.signing()?.h !== h || after?.doing !== 'confirm') return;
    const assertion = answer === undefined ? undefined : answerOf(answer);
    if (assertion === undefined || after.shows !== card.shows) {
      this.#set(card.key, { doing: undefined, failed: assertion === undefined ? 'passkey' : 'moved' });
      return;
    }
    this.#desk.say({ t: 'write', pairing, site, assertion });
    this.#set(card.key, { doing: 'allow', used: what.nonce });
  }

  /** The person's click on "Keep it read-only": it gives nothing, so it asks nothing of them. */
  keep(pairing: string, site: string): void {
    const card = this.#card({ pairing, site });
    if (card === undefined || this.#desk.signing() === undefined) return;
    if (!mayKeep(card, { cards: this.#cards, armsAt: this.#armsAt }, this.#desk.now())) return;
    this.#desk.touch();
    this.#desk.say({ t: 'keep', pairing, site });
    this.#set(card.key, { doing: 'keep', failed: undefined });
  }

  #card(of: { pairing: string; site: string }): Card | undefined {
    return this.#visible ? this.#cards.find(({ key }) => key === keyOf(of)) : undefined;
  }

  #set(key: string, change: Partial<Card>): void {
    this.#cards = this.#cards.map((card) => (card.key === key ? { ...card, ...change } : card));
    this.#desk.show();
  }
}

/** One that waits, as the computer says it now. Why an answer failed is of the one that was sent from here. */
function opened({ failed, ...write }: OpenWrite, before: Card | undefined, now: number): Card {
  const { nonce, ...asks } = write;
  const was = before !== undefined && before.write.state === 'open' && isOpen(before) ? before : undefined;
  const answered = failed !== undefined && (was?.doing === 'allow' || was?.doing === 'keep');
  const same = was?.write.state === 'open' && was.write.nonce === nonce;
  return {
    ...{ key: keyOf(write), write, shows: JSON.stringify(asks), used: was?.used },
    numbersAt: same ? was.numbersAt : now,
    failed: answered ? failed : was?.failed,
    doing: answered ? undefined : was?.doing,
  };
}

/** What Allow signs: the agent by the name its link gave, whatever it is called here. */
const signed = ({ pairing, agent, site, nonce }: OpenWrite): DeviceWrite => ({ pairing, agent, site, nonce });
