// What the hub's page says to a device that was added (0.22.0): each state of the visit (visit.ts) as plain values, for a
// person who holds a phone and has the computer elsewhere. An open ask is ask-words.ts's.
import { doesText, pageView, sinceText, whenText } from '../../extension/src/pairing.ts';
import type { Site } from '../../extension/src/protocol.ts';
import type { TalkAsk, TalkHome } from '../../src/relay/device-talk.ts';
import { askView, secondAsk } from './ask-words.ts';
import type { Note, Stop } from './entry.ts';
import { noticesCard } from './notices-words.ts';
import { type Box, type Dialog, type Press, page, press, type Row, type VisitView } from './view.ts';
import type { Visited } from './visit.ts';
import { writesView } from './writes-words.ts';

const CONFIRM_TEXT = "Confirm it's you";
const COPY = press({ does: 'copy' }, 'Copy the link', 'secondary');
const LIST = press({ does: 'list' }, 'See all your agents', 'ghost');
const OTHER = press({ does: 'other' }, 'Use another passkey', 'ghost');
const again = (text: string, look: Press['look'] = 'secondary'): Press => press({ does: 'again' }, text, look);

/** "Work laptop", "Work laptop or Home", "Work laptop, Home or Brave". */
const orText = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`;

// ---- before the computer hears the page ----------------------------------------------------------------------------

const checking = (lead = 'This takes a few seconds.'): VisitView =>
  page('opening', 'Checking with your computer', { lead, loading: true });

/** Whether the page's link was allowed already, on this device or elsewhere: it asks nothing any more. */
const wasAllowed = ({ ask }: Visited): boolean => ask?.state === 'allowed' || ask?.state === 'answered';

function opening(visited: Visited, now: Date): VisitView {
  const { link, about } = visited;
  if (link === 'up') return checking();
  if (link === 'lost') return checking('The connection was lost. Trying again…');
  if (about !== undefined && wasAllowed(visited)) {
    const end = about.until === undefined ? '' : ` until ${whenText(about.until, now)}`;
    return page('away', "Your computer isn't answering", {
      lead: `${about.agent} was allowed${end}.`,
      notice: {
        tone: 'warning',
        head: 'It is away or asleep',
        text: `Wake it, and open the browser that has Tabrika. This page goes on by itself, and you can stop ${about.agent} then.`,
      },
      buttons: [OTHER],
    });
  }
  const until = about?.until === undefined ? '' : `, and the link works until ${whenText(about.until, now)}`;
  return page('away', "Your computer isn't answering", {
    lead: about === undefined ? undefined : `${about.agent} asks to use your browser.`,
    notice: {
      tone: 'warning',
      head: about === undefined ? 'It is away or asleep' : 'Nothing was allowed',
      text: `Wake it, and open the browser that has Tabrika. This page goes on by itself${until}.`,
    },
    buttons: [OTHER],
  });
}

const noteBox = (note: Note, it: string): Box =>
  note === 'none'
    ? {
        tone: 'warning',
        head: `This ${it} did not confirm it was you`,
        text: "Try again, or use your passcode. If it has no passkey to show, add it again: click Add a device on Tabrika's page on your computer.",
      }
    : {
        tone: 'warning',
        head: 'That passkey is not one of Tabrika',
        text: `Pick the one you made as you added this ${it}: it has the name of your hub, and a day.`,
      };

/** The two moments the person confirms who they are before anything shows: to say which computer, and to it. */
function confirming(visited: Visited, it: string): VisitView {
  const { place, about } = visited;
  if (place.at !== 'which' && place.at !== 'who') return checking();
  const { busy, note } = place;
  const which = place.at === 'which';
  const face = `This ${it} asks for your face, your finger or its code.`;
  const lead =
    place.at === 'which'
      ? `${face} Pick the passkey you made as you added this ${it}.`
      : place.again
        ? 'Your computer answered. Confirm once more, to your computer itself this time.'
        : `${face} Until then, your computer tells this page nothing.`;
  return page(
    place.at,
    `${CONFIRM_TEXT} to see ${about === undefined || wasAllowed(visited) ? 'your agents' : 'what is asked'}`,
    {
      lead,
      failed: note === undefined ? undefined : noteBox(note, it),
      buttons: [
        press({ does: which ? 'find' : 'enter' }, CONFIRM_TEXT, 'primary', { busy }),
        ...(which || busy || note === undefined ? [] : [OTHER]),
      ],
    },
  );
}

function stopped(why: Stop, { about, host, email, copy }: Visited, it: string): VisitView {
  /** What is said only to a person who came with an agent's link. */
  const linked = (text: string): string => (about === undefined ? '' : text);
  const copies = copy ? [COPY] : [];
  const box = (title: string, head: string, text: string, buttons: Press[]): VisitView =>
    page(`stopped ${why}`, title, { notice: { tone: 'warning', head, text }, buttons });
  switch (why) {
    case 'unknown':
      return page('unknown', "This device can't allow agents yet", {
        lead:
          about === undefined
            ? 'It was never added to a computer on this hub, or it was removed.'
            : 'An agent asks to use your browser, but this device was never added, or it was removed.',
        ways: true,
        buttons: [...copies, again('It was added: try again', 'ghost')],
      });
    case 'no-passkey':
      return box(
        'This browser has no passkeys',
        'Open Safari or Chrome',
        `This may be the browser inside another app, or an old one. Open Safari or Chrome yourself, up to date${linked(", and open the agent's link there")}.`,
        copies,
      );
    case 'old-browser':
      return box(
        'This browser is too old for this page',
        'Update it first',
        `It needs Safari 17, Chrome or Edge 133, Firefox 130, or a later one. On an iPhone or an iPad every browser needs iOS 17.${linked(" Then open the agent's link again, or open it on your computer.")}`,
        copies,
      );
    case 'sign-in':
      return box('Sign in again', 'Your sign-in ended', 'Sign in once more, and this page goes on.', [
        press({ does: 'sign-in' }, 'Sign in again', 'primary'),
      ]);
    case 'not-ready':
      return box(
        'This hub is not ready for devices',
        'Nobody can sign in here yet',
        `Its owner first chooses who may sign in by email. Ask the person who runs ${host}.${linked(" Until then, open the agent's link on your computer.")}`,
        copies,
      );
    case 'email':
      return box(
        "This computer's devices use another email",
        `You are signed in as ${email ?? 'another address'}`,
        `Sign in with the email you used as you added this ${it}.`,
        [press({ does: 'other-email' }, 'Sign in with another email', 'primary')],
      );
    case 'many':
      return box(
        'Too many pages are open',
        'Close some of them',
        'Close the other pages of this hub, on this device and on yours, wait a minute, then try again.',
        [again('Try again')],
      );
    case 'old-relay':
      return box(
        'Your computer did not let this page in',
        'It ended the connection before it asked who is there',
        `Its Tabrika may be older than 0.22.0: update it. Or no device is left on its list, or three other pages wait there for you to confirm: close those, then try again in a minute.${linked(" You can still open the agent's link on your computer.")}`,
        [again('Try again'), ...copies],
      );
    case 'old-link':
      return box(
        'Open this link on your computer',
        'It does not say which sites the agent asks',
        'An older Tabrika made it. Open it in the browser that has Tabrika, or ask the agent for a new link.',
        [...copies, again('See all your agents', 'ghost')],
      );
    case 'quiet':
      return box('This page went to rest', 'Nobody touched it for a while', 'It goes on when you want it to.', [
        again('Go on', 'primary'),
      ]);
  }
}

// ---- a link that is over -------------------------------------------------------------------------------------------

const NO_LONGER = 'The agent is no longer waiting, so nothing was allowed.';
const ENDED: Readonly<Record<Extract<TalkAsk, { state: 'ended' }>['why'], readonly [title: string, lead: string]>> = {
  late: ['This ask has ended', NO_LONGER],
  left: ['This ask has ended', NO_LONGER],
  unknown: [
    "This link can't be used",
    'It was answered before, it is for another computer, or your computer could not check the agent.',
  ],
  tries: ['Three wrong codes', 'Nothing was allowed, and this link is over.'],
};

/** Where it was answered. This device's own answer, seen by another of its pages, is `by` its name too. */
const whereOf = (by: string | undefined, { home }: Visited, it: string): string =>
  by === undefined ? 'on your computer' : `from ${by === home?.device ? `this ${it}` : by}`;

function settled(ask: Exclude<TalkAsk, { state: 'open' }>, visited: Visited, it: string, now: Date): VisitView {
  const calls = visited.about?.agent ?? 'The agent';
  switch (ask.state) {
    case 'checking':
      return {
        ...checking(`Waiting for ${calls} to connect. This page goes on by itself.`),
        buttons: [press({ does: 'refuse' }, 'Refuse', 'ghost', { busy: visited.mine })],
      };
    case 'ended': {
      const [title, lead] = ENDED[ask.why];
      return page('ended', title, { lead, detail: ['Ask the agent to send you a new link.'], buttons: [LIST] });
    }
    case 'refused':
      return page(
        'refused',
        visited.mine && ask.by === undefined ? 'Refused' : `Already refused ${whereOf(ask.by, visited, it)}`,
        {
          lead: `${calls} got nothing.`,
          detail: ['To let it start later, ask it for a new link.'],
          buttons: [LIST],
        },
      );
    case 'computer': {
      const { agent, strangers, until } = ask;
      const none = strangers.length === 0;
      return page('computer', 'Allow this agent on your computer first', {
        lead: none ? `${agent} is answered there alone.` : `${agent} has never used ${orText(strangers)}.`,
        notice: {
          tone: 'info',
          head: 'Nothing was allowed',
          text: none
            ? 'Open the link in the browser it should use: what is asked, and why not from here, shows there.'
            : 'Open the link once in the browser it should use. After that, you can allow it from here.',
        },
        detail: [`To refuse it, do nothing: the link ends by itself at ${whenText(until, now)}.`],
        buttons: [...(visited.copy ? [COPY] : []), LIST],
      });
    }
    case 'allowed':
    case 'answered':
      return answered(ask, visited, it, now);
  }
}

function answered(
  ask: Extract<TalkAsk, { state: 'allowed' | 'answered' }>,
  visited: Visited,
  it: string,
  now: Date,
): VisitView {
  const { over, stopping, armsAt } = visited;
  const { agent, browser, pairing, until } = ask;
  if (over !== undefined) {
    return page('over', over === 'stopped' ? `${agent} is stopped` : `${agent} has finished`, {
      lead: `It can no longer use ${browser ?? 'your browser'}.`,
      detail: ['To let it start again, ask it for a new link.'],
      buttons: [LIST],
    });
  }
  const buttons = [LIST];
  if (pairing !== undefined) {
    // a card above it, as it comes or goes, moves it under the finger
    const more = { about: agent, busy: stopping.has(pairing), off: now.getTime() < armsAt };
    buttons.unshift(press({ does: 'stop', pairings: [pairing] }, 'Stop it now', 'secondary', more));
  }
  const end = until === undefined ? undefined : `until ${whenText(until, now)}`;
  const wakeAt = pairing !== undefined && now.getTime() < armsAt ? armsAt : undefined;
  if (ask.state === 'answered') {
    const works = `${agent} works in ${browser ?? 'your browser'}${end === undefined ? '' : ` ${end}`}.`;
    return page('answered', `Already answered ${whereOf(ask.by, visited, it)}`, {
      lead: pairing === undefined ? `This ${it} has nothing to do.` : works,
      buttons,
      wakeAt,
    });
  }
  const text = allowedText(ask, visited);
  return page('allowed', `${agent} can start`, {
    lead: `In ${browser ?? 'your browser'}${end === undefined ? '' : `, ${end}`}.`,
    notice: { tone: 'success', head: 'Allowed', text },
    buttons,
    wakeAt,
  });
}

/** What was allowed, in the words of the computer's Allow page; a first change answered since is not asked again. */
function allowedText(
  { link, agent, sites, writeNow, pairing }: Extract<TalkAsk, { state: 'allowed' | 'answered' }>,
  { home, writes }: Visited,
): string {
  if (sites === undefined || sites.length === 0) return 'It works in background tabs.';
  const skipped = [...(writeNow ?? [])];
  const answered = writes.cards.flatMap(({ write }) =>
    write.pairing === pairing && (write.state === 'allowed' || write.state === 'kept') ? [write.site] : [],
  );
  const { notice } = pageView({
    shown: 'allowed',
    prompt: { tabId: -1, link, state: 'allowed', agent, sites, skipped, answered },
  });
  return [notice?.text ?? 'It works in background tabs.', ...secondAsk(home, sites, [...skipped, ...answered])].join(
    ' ',
  );
}

// ---- all there is --------------------------------------------------------------------------------------------------

function sitesLine(sites: readonly Site[], more = 0): string[] {
  if (sites.length === 0) return [];
  const { does, text } = doesText(sites);
  return [`${does} ${text}${more === 0 ? '' : `, and ${more} more site${more === 1 ? '' : 's'}`}.`];
}

/** What an agent may do now on its sites: one whose first change waits, or was not allowed, is only read. */
const asItIs = (pairing: string, sites: readonly Site[], { cards }: Visited['writes']): Site[] =>
  sites.map(({ host, write }) => ({
    host,
    write:
      write &&
      !cards.some(({ write: asks }) => asks.pairing === pairing && asks.site === host && asks.state !== 'allowed'),
  }));

function lists(
  home: TalkHome,
  { stopping, armsAt, host, writes, notices }: Visited,
  it: string,
  now: number,
): VisitView {
  const [time, off] = [new Date(now), now < armsAt];
  const waiting = home.waiting.map(
    ({ link: key, agent: name, until }): Row => ({
      ...{ key, name, line: `It waits until ${whenText(until, time)}.` },
      press: press({ does: 'open', link: key }, 'Answer', 'primary', { key, about: name, off }),
    }),
  );
  const working = home.working.map(({ pairing: key, agent: name, until, browser, sites, more, from }): Row => {
    const place = home.browsers.find(({ id }) => id === browser)?.name ?? 'your browser';
    return {
      ...{ key, name, badge: { tone: 'success', text: `Until ${whenText(until, time)}` } },
      line: [
        `In ${place}.`,
        ...sitesLine(asItIs(key, sites, writes), more),
        ...(from === undefined ? [] : [`Allowed from ${from}.`]),
      ].join(' '),
      press: press({ does: 'stop', pairings: [key] }, 'Stop', 'secondary', {
        ...{ key, about: name, off, busy: stopping.has(key) },
      }),
    };
  });
  const devices = home.devices.map(
    ({ credential: key, name, added, used, own }): Row => ({
      ...{ key, name },
      line: `Added ${sinceText(added, time)}${own ? '' : used === added ? ', not used yet' : `. Last used ${sinceText(used, time)}`}.`,
      badge: own ? { tone: 'neutral', text: `This ${it}` } : undefined,
      press: own
        ? undefined
        : press({ does: 'ask-removal', credential: key }, 'Remove', 'ghost', { key, about: name, off }),
    }),
  );
  const pairings = home.working.map(({ pairing }) => pairing);
  const busy = pairings.every((each) => stopping.has(each));
  return page('lists', 'Your agents', {
    lead: `On this ${it}, through ${host}.`,
    lists: {
      ...{ waiting, working, devices },
      stopAll:
        pairings.length < 2
          ? undefined
          : press({ does: 'stop', pairings }, 'Stop all', 'secondary', { key: 'stop-all', about: 'agents', off, busy }),
      notices: notices === undefined ? undefined : noticesCard(notices, it, off),
    },
    wakeAt: off ? armsAt : undefined,
  });
}

function dialogOf({ removing }: Visited, it: string): Dialog | undefined {
  if (removing === undefined) return undefined;
  const { name, busy, failed } = removing;
  return {
    title: `Remove ${name}?`,
    text: [
      'It then sees nothing here, and allows nothing. The agents it allowed go on: stop them in the list if you want.',
      `This ${it} asks for your face, your finger or its code.`,
    ],
    failed: failed
      ? { tone: 'warning', head: `${name} was not removed`, text: 'Try again, or use your passcode.' }
      : undefined,
    presses: [
      press({ does: 'keep-device' }, 'Cancel', 'ghost'),
      press({ does: 'remove' }, 'Remove', 'danger', { about: name, busy }),
    ],
  };
}

/** All the page shows, at `now`, the first changes first; `it`: what the page calls this device, "iPhone" or "computer". */
export function visitView(visited: Visited, it: string, now: number): VisitView {
  const view = placeView(visited, it, now);
  if (visited.writes.cards.length === 0) return view;
  const { writes, wakeAt = Number.POSITIVE_INFINITY } = writesView(visited.writes, visited.home, it, now);
  const next = Math.min(wakeAt, view.wakeAt ?? Number.POSITIVE_INFINITY);
  return { ...view, writes, wakeAt: Number.isFinite(next) ? next : undefined };
}

function placeView(visited: Visited, it: string, now: number): VisitView {
  const { place, asked, ask, about, home, host } = visited;
  const time = new Date(now);
  if (place.at === 'stopped') return stopped(place.why, visited, it);
  if (place.at === 'opening') return opening(visited, time);
  if (place.at !== 'in') return confirming(visited, it);
  if (asked !== undefined) return askView(asked, home, host, it, now);
  if (ask !== undefined && ask.state !== 'open') return settled(ask, visited, it, time);
  if (about !== undefined || home === undefined) return checking();
  return { ...lists(home, visited, it, now), dialog: dialogOf(visited, it) };
}
