// What the card of the notifications says (0.24.0): each way they stand (notices.ts) as plain values, for a person who may
// never have heard how a notification comes.
import type { Noticed, NoticesFailed } from './notices.ts';
import { type NoticesCard, press } from './view.ts';

const TEXT = 'Tell me when an agent is waiting';
const HINT = 'The message never names the agent or the site.';

/** An iPhone and an iPad have the notifications of a page from version 16.4 of their system, and through Apple's push
 * service alone, whichever browser they open the page in. */
const isApple = (it: string): boolean => it === 'iPhone' || it === 'iPad';
const systemOf = (it: string): string => `${it === 'iPad' ? 'iPadOS' : 'iOS'} 16.4 or later`;

/** Why they are not on, or not wholly off, and what to do. */
function failedText(failed: NoticesFailed, it: string): string {
  switch (failed) {
    case 'no-yes':
      return `Nothing was turned on: notifications were not allowed. Turn them on again, and choose Allow when this ${it} asks.`;
    case 'browser':
      return `This ${it} could not turn them on. Check that it is online and that this is not a private window, then try again.`;
    case 'refused':
      return isApple(it)
        ? `Tabrika cannot send notifications to this ${it}.`
        : 'Tabrika cannot send to this browser. Open this page in Safari, Chrome, Edge or Firefox, and turn them on there.';
    case 'silent':
      return 'Your computer did not answer, so they may not come. Try again in a minute.';
    case 'left':
      return `This ${it} did not let go of them. To be sure that none comes, block notifications for this page in its settings.`;
  }
}

/** The card, on a device called `it`. `off`: what the page shows just moved, so nothing on it answers a press yet. */
export function noticesCard(noticed: Noticed, it: string, off: boolean): NoticesCard {
  const key = 'notices';
  if (noticed.can === 'home-screen') {
    // the Home Screen keeps its own sign-in, and its own list of computers
    const text = [
      `Notifications on an ${it} need ${systemOf(it)}, and this page on your Home Screen: tap Share, then Add to Home`,
      'Screen. Open Tabrika from there and turn this on.',
      'The first time, it has you sign in and confirm it is you again.',
    ];
    return { key, text: text.join(' '), wrong: false };
  }
  if (noticed.can === 'update') {
    const text = [
      `Notifications on an ${it} need ${systemOf(it)}. Update this ${it} in Settings, then General, then Software`,
      'Update, and open Tabrika from the Home Screen again.',
    ];
    return { key, text: text.join(' '), wrong: false };
  }
  const { on, blocked, doing, failed } = noticed;
  const wrong = doing === undefined && failed !== undefined && !blocked;
  return {
    key,
    toggle: {
      // blocked, it still turns off the address this browser holds
      ...{ on, blocked: blocked && !on, hint: HINT },
      press: press({ does: 'notices', on: !on }, TEXT, 'secondary', { off, busy: doing !== undefined }),
    },
    text: blocked
      ? `Notifications are blocked for this page. Allow them in this ${it}'s settings, then come back.`
      : undefined,
    status:
      doing !== undefined
        ? doing === 'on'
          ? 'Turning them on…'
          : 'Turning them off…'
        : wrong
          ? failedText(failed, it)
          : undefined,
    wrong,
  };
}
