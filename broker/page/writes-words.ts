// What the cards of the first changes say (0.23.0): each state of one (writes.ts) as plain values. An agent this person
// allowed wants to change something on a site; they hold a phone, and the computer asks them too.
import { NONCE_MS } from '../../extension/src/device-allow.ts';
import { whenText } from '../../extension/src/pairing.ts';
import type { TalkHome, TalkWrite } from '../../src/relay/device-talk.ts';
import { type Box, press, type WriteCard } from './view.ts';
import { type Card, isFresh, mayAllow, mayKeep, type Waiting, type WriteFailed } from './writes.ts';

type Open = Extract<TalkWrite, { state: 'open' }>;
type Ended = Exclude<TalkWrite, Open>;

const DOING: Readonly<Record<NonNullable<Card['doing']>, (it: string) => string>> = {
  confirm: (it) => `Confirm on this ${it}…`,
  allow: () => 'Asking your computer…',
  keep: () => 'Telling your computer…',
};

/** Why the last answer did not count, and what to do next: the question stays under it. */
function failedText(failed: WriteFailed, browser: string, it: string): string {
  switch (failed) {
    case 'passkey':
      return `Your ${it} did not confirm it was you. Try again, or use your passcode.`;
    case 'late':
      return 'Your answer came too late. Try again, a little faster.';
    case 'changed':
      return `The question had moved on in ${browser}. Look at it again, or answer it on your computer.`;
    case 'browser':
      return `${browser} did not answer. Try again, or answer it on your computer.`;
    case 'moved':
      return 'What is asked changed while you confirmed, so nothing was sent. Look at it again, then answer it.';
  }
}

/** How it ended, and where it was answered when that was not here. */
function endedBox({ state, here, name, site, until }: Ended, now: Date): Box {
  if (state === 'late') {
    const text = `No answer came in time: it stays read-only on ${site}. ${name} may ask again at a later change there.`;
    return { tone: 'info', text };
  }
  const text =
    state === 'allowed'
      ? `${name} may now change ${site} until ${whenText(until, now)}.`
      : `${here ? 'It' : 'it'} stays read-only on ${site}.`;
  return { tone: state === 'allowed' ? 'success' : 'info', text: here ? text : `Answered on your computer: ${text}` };
}

/** One the computer says no more of, though the person was answering it. */
const goneBox = (gone: NonNullable<Card['gone']>): Box => ({
  tone: 'warning',
  head: 'This question is not here any more',
  text:
    gone === 'sent'
      ? 'Your computer did not say whether it took your answer. Look at it there.'
      : 'Your computer took it back before you answered, so nothing was allowed from here. Look at it there.',
});

function openCard(card: Card, write: Open, waiting: Waiting, browser: string, it: string, now: number): WriteCard {
  const { name, site, until, ends, pairing } = write;
  const { key, doing, failed } = card;
  const time = new Date(now);
  const about = `on ${site}`;
  const status =
    doing !== undefined ? DOING[doing](it) : isFresh(card, now) ? undefined : 'Asking your computer again…';
  return {
    key,
    title: `${name} wants to change ${site}`,
    lead: `In ${browser}. Until now it could only look.`,
    failed:
      failed === undefined
        ? undefined
        : { tone: 'warning', head: 'Nothing was allowed', text: failedText(failed, browser, it) },
    notice: {
      tone: 'warning',
      head: `It could then act as you there until ${whenText(until, time)}`,
      text: `It could save, edit and delete. Without an answer by ${whenText(ends, time)}, it stays read-only and asks again later.`,
    },
    presses: [
      press({ does: 'allow-write', pairing, site }, 'Allow changes', 'primary', {
        ...{ about, busy: doing === 'confirm' || doing === 'allow' },
        off: doing === undefined ? !mayAllow(card, waiting, now) : doing === 'keep',
      }),
      press({ does: 'keep-write', pairing, site }, 'Keep it read-only', 'secondary', {
        ...{ about, busy: doing === 'keep' },
        off: doing === undefined ? !mayKeep(card, waiting, now) : doing !== 'keep',
      }),
    ],
    note: doing === undefined ? `Your ${it} then asks for your face, finger or passcode.` : undefined,
    status,
  };
}

function cardView(card: Card, waiting: Waiting, home: TalkHome | undefined, it: string, now: number): WriteCard {
  const { key, write, gone } = card;
  const ended = { key, title: `${write.name} on ${write.site}`, presses: [] };
  if (gone !== undefined) return { ...ended, notice: goneBox(gone) };
  if (write.state !== 'open') return { ...ended, notice: endedBox(write, new Date(now)) };
  const browser = home?.browsers.find(({ id }) => id === write.browser)?.name ?? 'your browser';
  return openCard(card, write, waiting, browser, it, now);
}

/** The cards at `now`, and when they are drawn again by themselves: as they answer a press, and as a number is too old
 * to sign with, which lowers Allow. */
export function writesView(
  waiting: Waiting,
  home: TalkHome | undefined,
  it: string,
  now: number,
): { writes: WriteCard[]; wakeAt?: number | undefined } {
  const moments = waiting.cards.flatMap((card) =>
    card.write.state === 'open' ? [waiting.armsAt, card.numbersAt + NONCE_MS] : [],
  );
  const next = Math.min(...moments.filter((moment) => moment > now));
  return {
    writes: waiting.cards.map((card) => cardView(card, waiting, home, it, now)),
    wakeAt: Number.isFinite(next) ? next : undefined,
  };
}
