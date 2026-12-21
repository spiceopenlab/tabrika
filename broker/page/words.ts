// What the page of a device says at each step of its adding (talk.ts, 0.21.0), as plain values: adding-page.ts draws
// them, and the tests read them in Node. Each way to stop says what to do next. Once the device is added, the page goes on
// to what a device is for (visit-words.ts).
import type { Shown, Step, Stop } from './talk.ts';

export type Tone = 'info' | 'success' | 'warning' | 'danger';

export interface View {
  title: string;
  lead?: string;
  notice?: { tone: Tone; head: string; text: string };
  /** The name's field and the button that makes the passkey. `busy`: the browser asks the person now. */
  form?: { label: string; text: string; press: string; busy: boolean; off: boolean };
  code?: { digits: string; text: string };
  /** The one button of a way to stop that this same link gets out of, or of a device that was added. */
  press?: { does: 'again' | 'sign-in' | 'other-email' | 'go-on'; text: string };
}

/** What this device is, as its browser tells: the name to propose, and the word the page calls it by. */
export interface Kind {
  name: string;
  noun: string;
}

const kind = (name: string, noun: string = name): Kind => ({ name, noun });

/** Read from the browser's own words (`navigator.userAgent`), a hint alone. An iPad says it is a Mac, one with a touch
 * screen. */
export function kindOf(agent: string, touchPoints: number): Kind {
  if (/iPhone|iPod/.test(agent)) return kind('iPhone');
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1)) return kind('iPad');
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? kind('Android phone', 'phone') : kind('Tablet', 'tablet');
  if (/Macintosh/.test(agent)) return kind('Mac');
  if (/CrOS/.test(agent)) return kind('Chromebook');
  if (/Windows/.test(agent)) return kind('Windows PC', 'PC');
  if (/Linux/.test(agent)) return kind('Linux computer', 'computer');
  return kind('My device', 'device');
}

/** The way out of nearly every stop: an invite is made on the computer alone. */
const AGAIN = "To start again, click Add a device on Tabrika's page on your computer, and scan the new code.";

/** Each way to stop: its words, for a device called `it` on the hub at `host`. */
function stopWords(
  why: Stop,
  { it, host, email }: { it: string; host: string; email: string },
): { tone: Tone; head: string; text: string } {
  switch (why) {
    case 'no-invite':
      return {
        tone: 'info',
        head: 'This page has no code to use',
        text: `On your computer, open Tabrika's page and click Add a device. Then scan the code with this ${it}'s camera, or open the link here. A page that was loaded again needs a new scan too.`,
      };
    case 'no-passkey':
      return {
        tone: 'warning',
        head: 'This browser cannot make a passkey',
        text: 'It may be the browser inside another app, or an old one. Open Safari or Chrome, up to date, and scan the code on your computer again there.',
      };
    case 'old-browser':
      return {
        tone: 'warning',
        head: 'This browser is too old for this page',
        text: 'It needs Safari 17, Chrome or Edge 133, Firefox 130, or a later one. On an iPhone or an iPad every browser needs iOS 17. Update it, then scan the code on your computer again.',
      };
    case 'sign-in':
      return { tone: 'warning', head: 'Your sign-in ended', text: 'Sign in once more, and this page goes on.' };
    case 'not-ready':
      return {
        tone: 'warning',
        head: 'This hub is not ready for devices',
        text: `Its owner first chooses who may sign in by email. Ask the person who runs ${host}.`,
      };
    case 'email':
      return {
        tone: 'warning',
        head: "This computer's devices use another email",
        text: `You are signed in as ${email}. Sign in with the email its first device used, or first remove its devices on Tabrika's page on your computer.`,
      };
    case 'many':
      return {
        tone: 'warning',
        head: 'Too many pages are open',
        text: 'Close the other pages of this hub, on this device and on yours, wait a minute, then try again.',
      };
    case 'refused':
      return {
        tone: 'danger',
        head: 'This code does not work any more',
        text: `Your computer did not take it. It is over, or a newer one took its place. ${AGAIN}`,
      };
    case 'look':
      return {
        tone: 'warning',
        head: "Your computer's last word did not arrive",
        text: `This ${it} was added if it is in the list of devices on Tabrika's page on your computer. If it is not, click Add a device there, and scan the new code.`,
      };
    case 'unverified':
      return {
        tone: 'danger',
        head: `This ${it} did not check that it is you`,
        text: `A passkey made with no face, finger or code is not taken. Turn on a screen lock in its settings first. ${AGAIN}`,
      };
    case 'other-key':
      return {
        tone: 'danger',
        head: 'Tabrika cannot use the passkey this browser made',
        text: `Use another browser, or another place to keep your passkeys. ${AGAIN}`,
      };
    case 'late':
      return { tone: 'danger', head: 'The code ran out', text: `It works for 5 minutes. ${AGAIN}` };
    case 'tries':
      return { tone: 'danger', head: 'The code was typed wrong 3 times', text: AGAIN };
    case 'devices':
      return {
        tone: 'danger',
        head: 'This code was used too many times',
        text: `Someone else may have it: show the next one to nobody. ${AGAIN}`,
      };
    case 'stopped':
      return { tone: 'danger', head: 'It was stopped on your computer', text: AGAIN };
    case 'taken':
      return {
        tone: 'danger',
        head: 'Another device was added with this code',
        text: `Each code adds one device. If that one is not yours, remove it on Tabrika's page on your computer. ${AGAIN}`,
      };
  }
}

const PRESS: Partial<Record<Stop, NonNullable<View['press']>>> = {
  'sign-in': { does: 'sign-in', text: 'Sign in again' },
  email: { does: 'other-email', text: 'Sign in with another email' },
  many: { does: 'again', text: 'Try again' },
};

/** The ways to stop after which the person's list may hold this device, or nothing was tried yet. */
const titleOf = (why: Stop, it: string): string => {
  if (why === 'look') return 'Look at your computer';
  if (why === 'no-invite') return 'Scan the code again';
  if (why === 'sign-in') return 'Sign in again';
  return `This ${it} was not added`;
};

function stopped({ why, made }: Extract<Step, { at: 'stopped' }>, shown: Shown, it: string): View {
  const words = stopWords(why, { it, host: shown.host, email: shown.email ?? 'another address' });
  // a passkey that nothing uses stays in the person's list until they take it out
  const left = made && why !== 'look' ? ` The passkey this ${it} made opens nothing: you may delete it.` : '';
  const press = PRESS[why];
  return {
    title: titleOf(why, it),
    notice: { ...words, text: `${words.text}${left}` },
    ...(press === undefined ? {} : { press }),
  };
}

/** The word on a computer that is not heard now. While a code shows, the person may have typed it already. */
function linkNotice({ link, step }: Shown, it: string): View['notice'] {
  const coded = step.at === 'code';
  if (link === 'lost') {
    return {
      tone: 'info',
      head: 'The connection was lost',
      text: `Trying again. ${coded ? 'Another code may take the place of this one.' : 'You have nothing to do.'}`,
    };
  }
  if (link === 'away') {
    return {
      tone: 'warning',
      head: 'Your computer is away or asleep',
      text: `Wake it, and open the browser that has Tabrika: this page then goes on by itself.${coded ? ` If this ${it} is in its list of devices, it was added.` : ''}`,
    };
  }
  return undefined;
}

/** All the page shows. `clock` writes an ISO 8601 time as the person reads one. */
export function viewOf(shown: Shown, it: string, clock: (iso: string) => string): View {
  const { step, link, hub, name, until } = shown;
  if (step.at === 'stopped') return stopped(step, shown, it);
  if (step.at === 'added') {
    return {
      title: `This ${it} is added to ${hub}`,
      notice: {
        tone: 'success',
        head: `Your computer lists it as ${name}`,
        text: "When an agent sends you a link, you can open it here and answer it. To take this device off the list, use Tabrika's page on your computer.",
      },
      press: { does: 'go-on', text: 'See your agents' },
    };
  }
  const away = linkNotice(shown, it);
  const lead = shown.email === undefined ? 'One moment…' : `Signed in as ${shown.email}`;
  const view: View = { title: `Add this ${it} to ${hub}`, lead, ...(away === undefined ? {} : { notice: away }) };
  if (step.at === 'name' || step.at === 'making') {
    const busy = step.at === 'making';
    if (step.at === 'name' && step.note !== undefined && away === undefined) {
      view.notice =
        step.note === 'no-lock'
          ? {
              tone: 'warning',
              head: `This ${it} has no screen lock`,
              text: 'Turn on a face, a finger or a code in its settings, then create the passkey.',
            }
          : { tone: 'warning', head: 'No passkey was made', text: 'Nothing was added. Try again when you are ready.' };
    }
    return {
      ...view,
      form: {
        label: `Name of this ${it}`,
        text: `Next, this ${it} asks for your face, your finger or its code. That makes a passkey, which shows your computer that it is this ${it}.`,
        press: busy ? 'Making the passkey' : 'Create a passkey',
        busy,
        off: link !== 'up',
      },
    };
  }
  if (step.at === 'asking') {
    return away === undefined
      ? { ...view, notice: { tone: 'info', head: 'The passkey is made', text: 'Asking your computer for a code…' } }
      : view;
  }
  if (step.at === 'code') {
    const ends = until === undefined ? '' : ` It works until ${clock(until)}.`;
    return {
      ...view,
      ...(away === undefined && step.again
        ? {
            notice: {
              tone: 'info',
              head: 'This code is a new one',
              text: 'The connection was lost for a moment. The code before it does not count any more.',
            } as const,
          }
        : {}),
      code: {
        digits: step.code,
        text: `It goes under Add a device.${ends} This page goes on by itself once you add this ${it} there.`,
      },
    };
  }
  return away === undefined
    ? { ...view, notice: { tone: 'info', head: 'Looking for your computer', text: 'This takes a few seconds.' } }
    : view;
}
