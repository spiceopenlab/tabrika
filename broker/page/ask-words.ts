// What the hub's page says of an open ask (ask.ts, 0.22.0). The sites, the ticks, the length and the sentence beside Allow
// are the computer's own Allow page's (extension/src/pairing.ts); what is said here is what differs on a device: which of
// the computer's browsers, the passkey that comes after the click, and where the second question shows.
import { NONCE_MS } from '../../extension/src/device-allow.ts';
import { type PageView, whenText } from '../../extension/src/pairing.ts';
import type { Site } from '../../extension/src/protocol.ts';
import type { TalkHome } from '../../src/relay/device-talk.ts';
import { type Asked, type Doing, type Failed, isStale, viewOfAsk } from './ask.ts';
import { type Box, type Browsers, type Many, page, press, type VisitView } from './view.ts';

/** Where the second question at a first change shows, when these sites have one (at Change, with no tick): the person who
 * reads this may be away from there. A computer that says what waits of them (0.23.0) shows it here too. */
export const secondAsk = (
  home: TalkHome | undefined,
  sites: readonly Site[],
  ticked: readonly string[] = [],
): string[] =>
  sites.some(({ host, write }) => write && !ticked.includes(host))
    ? [
        home?.writes === undefined
          ? 'Your computer shows the question at a first change, not this page.'
          : 'Your computer shows the question at a first change, and this page can too while it is open.',
      ]
    : [];

/** Why nothing was allowed at the last try, and what Allow is called then. The ask itself stays under it. */
function failedWords(
  failed: Failed,
  { ask: { agent }, in: browser }: Asked,
  it: string,
  until: string,
): { lead: string; box: Box; allow: string } {
  const waits = `${agent} is still waiting, until ${until}.`;
  const say = (lead: string, head: string, allow = 'Allow', text = waits) => ({
    lead,
    box: { tone: 'warning', head, text } as const,
    allow,
  });
  const [AGAIN, OTHER] = ['Try again', 'or pick another browser'];
  switch (failed) {
    case 'passkey':
      return say(`Your ${it} did not confirm it was you.`, 'Try again, or use your passcode', AGAIN);
    case 'late':
      return say('Your answer came too late.', 'Try again, a little faster', AGAIN);
    case 'changed':
      return say(
        `${browser} takes ${agent} from no device now.`,
        'Pick another browser, or open the link on your computer',
        AGAIN,
      );
    case 'browser':
      return say(`${browser} did not answer.`, `Open it on your computer, ${OTHER}`, AGAIN);
    case 'name':
      return say(
        `${browser} does not take that name.`,
        'Pick another name',
        'Allow',
        `It looks like the name of an agent saved there. ${waits}`,
      );
    case 'grant':
      return say('Your computer did not take these choices.', 'Look at the sites and the length again');
    case 'moved':
      return say('What is asked changed while you confirmed, so nothing was sent.', 'Look at it again, then allow it');
  }
}

/** An ask of more sites than this shows those asked at Change first, and folds the rest away after the first ones. */
const MANY_SITES = 5;
const FIRST_SITES = 3;

type Choice = NonNullable<PageView['choice']>;

function manyOf(choice: Choice | undefined): { choice?: Choice | undefined; many?: Many } {
  if (choice === undefined || choice.sites.length <= MANY_SITES) return { choice };
  const changes = choice.sites.filter(({ askedChange }) => askedChange);
  const reads = choice.sites.filter(({ askedChange }) => !askedChange);
  const folded = reads.slice(Math.max(0, FIRST_SITES - changes.length));
  const off = folded.filter(({ access }) => access === 'off').length;
  const read = folded.length - off;
  const at = off === 0 ? 'all at Read' : read === 0 ? 'all off' : `${read} at Read, ${off} off`;
  const many = { folded: new Set(folded.map(({ host }) => host)), text: `Show ${folded.length} more, ${at}` };
  return { choice: { ...choice, sites: [...changes, ...reads] }, many };
}

/** The computer's browsers, when there are several: which one takes it is the person's pick. */
function browsersOf({ ask, browser, in: picked }: Asked, home: TalkHome | undefined): Browsers | undefined {
  const all = home?.browsers ?? [];
  if (all.length < 2) return undefined;
  const takes = ask.takers.flatMap(({ browser: id, known }) => {
    const name = all.find((each) => each.id === id)?.name;
    if (name === undefined) return [];
    return [{ id, text: known === undefined ? `${name}, which does not know it yet` : name, off: false }];
  });
  const others = all
    .filter(({ id }) => !takes.some((each) => each.id === id))
    .map(({ id, name, open }) => {
      const why = open ? 'which does not take it from a device' : 'not open on your computer';
      return { id, text: `${name}, ${why}`, off: true };
    });
  return { picked, rows: [...takes, ...others].map((each) => ({ ...each, picked: each.id === browser })) };
}

const DOING: Readonly<Record<Doing, (it: string) => string>> = {
  confirm: (it) => `Confirm on this ${it}…`,
  allow: () => 'Asking your computer…',
  refuse: () => 'Telling your computer…',
};
const CHANGED: Box = { tone: 'info', head: 'What is asked changed', text: 'Look at it again before you allow it.' };

/** An open ask, on the hub at `host`. */
export function askView(asked: Asked, home: TalkHome | undefined, host: string, it: string, now: number): VisitView {
  const { ask, doing, failed, model } = asked;
  const view = viewOfAsk(asked, now);
  const { choice, code, name, notice, calls, focus, wakeAt } = view;
  const known = ask.takers.find(({ browser }) => browser === asked.browser)?.known;
  const until = whenText(ask.until, new Date(now));
  const words = failed === undefined ? undefined : failedWords(failed, asked, it, until);
  const stale = isStale(asked, now);
  const kept = (model.choice?.sites ?? []).filter((site) => site.kept);
  const ticked = kept.filter(({ writeNow }) => writeNow === true).map((site) => site.host);
  const status = doing !== undefined ? DOING[doing](it) : stale ? 'Asking your computer again…' : undefined;
  const title = known === undefined ? `An agent that has never used ${asked.in}` : view.title;
  return page(`open ${ask.link}`, words === undefined ? title : 'Nothing was allowed', {
    ...{ calls, code, name, notice, focus, status, ...manyOf(choice), summary: choice?.summary },
    // numbers too old to sign with lower Allow
    wakeAt: wakeAt ?? (stale ? undefined : asked.numbersAt + NONCE_MS),
    lead: words?.lead ?? view.lead,
    failed: words?.box ?? (asked.changed ? CHANGED : undefined),
    browsers: browsersOf(asked, home),
    hint: status === undefined ? view.hint : undefined,
    detail: [
      `${known?.name ?? ask.agent} works from another computer, through ${host}. Nothing is shared until you allow it.`,
      ...secondAsk(home, kept, ticked),
      `This ${it} then asks for your face, your finger or its code.`,
    ],
    locked: doing !== undefined,
    bar: [
      press({ does: 'allow' }, words?.allow ?? 'Allow', 'primary', {
        off: view.allowOff || stale || doing === 'refuse',
        busy: doing === 'confirm' || doing === 'allow',
      }),
      press({ does: 'refuse' }, 'Refuse', 'ghost', {
        off: doing === 'confirm' || doing === 'allow',
        busy: doing === 'refuse',
      }),
    ],
  });
}
