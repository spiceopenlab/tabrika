// The consent page of a pairing link, and of a program on this computer that asks to use the browser under a new name.
// It takes nothing from its own address: what it shows comes from the extension's background for this tab, which holds
// the link's code, and what it sends back is only the person's click.

import { keepsSending } from './pairing.js';

type State =
  | 'ask'
  | 'allowed'
  | 'refused'
  | 'used'
  | 'expired'
  | 'unknown'
  | 'connecting'
  | 'check'
  | 'mismatch'
  | 'meeting-point-down'
  | 'stopped'
  | 'restarted'
  | 'local'
  | 'local-all';
type Shown = State | 'loading' | 'sending' | 'relay-down';

interface Prompt {
  tabId: number;
  link: string;
  state: State;
  agent?: string;
  until?: string;
  browser?: string;
  /** The meeting point of a remote link (an agent on another computer). */
  host?: string;
  /** The number to compare with the agent's, in `check`. */
  check?: string;
  /** Why a remote link cannot be used, in `unknown`. */
  why?: string;
  /** A program on this computer asks (`local`, `local-all`), not a link. */
  local?: boolean;
  /** What Allow gives, in `ask`: the extension writes it. */
  grant?: string;
}

/** How long the page waits for the relay before it says it does not answer (nothing is paired then). */
const RELAY_WAIT_MS = 5000;
const READ_EVERY_MS = 1000;
/** How long the number, or a local agent's ask, shows before its buttons answer. */
const ARM_MS = 1500;
const FINAL: readonly Shown[] = [
  'allowed',
  'refused',
  'used',
  'expired',
  'unknown',
  'mismatch',
  'stopped',
  'restarted',
];
/** The states with the two buttons: Allow or Refuse, then for a remote link Same number or Different. */
const ASKING: readonly Shown[] = ['ask', 'check', 'local', 'local-all'];
/** The states with Cancel: a remote link allowed, waiting for its agent or for the number check. */
const CANCELLING: readonly Shown[] = ['connecting', 'check', 'meeting-point-down'];
/** The states whose buttons answer only `ARM_MS` after they show: the number takes the place of Allow, and a second
 * click meant for Allow must not land on Same number; a local agent's ask opens when a program chooses, and a click
 * meant for something else must not land on Allow. */
const ARMING: readonly Shown[] = ['check', 'local', 'local-all'];

const title = byId('title');
const grant = byId('grant');
const why = byId('why');
const detail = byId('detail');
const number = byId('number');
const buttons = byId('buttons');
const allow = byId('allow') as HTMLButtonElement;
const refuse = byId('refuse') as HTMLButtonElement;
const cancel = byId('cancel') as HTMLButtonElement;

let current: Prompt | undefined;
let shown: Shown = 'loading';
let waitingSince = Date.now();
/** The state the page showed when the person's click was sent: while it says `sending`, only that state is ignored. */
let sentFrom: State | undefined;

function byId(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`pair.html lacks #${id}`);
  return found;
}

/** "18:30" today, "Fri 18:30" on another day, in this computer's clock. */
function whenText(iso: string | undefined): string {
  if (iso === undefined) return 'its end';
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return when.toDateString() === new Date().toDateString()
    ? time
    : `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** The browser and its profile, as the window shows them: a profile with no account is said so. */
function profileText(browser: string | undefined): string {
  if (browser === undefined) return 'this browser';
  return browser.replace(/\(profile [0-9a-f]{4}\)$/, '(a profile with no account)');
}

function show(next: Shown): void {
  const previous = shown;
  shown = next;
  const agent = current?.agent ?? 'The agent';
  const browser = profileText(current?.browser);
  const until = whenText(current?.until);
  const host = current?.host;
  const local = current?.local === true;
  const texts: Record<Shown, [string, string]> = {
    loading: ['Checking this link…', ''],
    ask: [
      `Let ${agent} use ${browser}?`,
      host === undefined
        ? 'Nothing happens until you click Allow. Refuse, or closing this tab, gives it nothing.'
        : `${agent} works from another computer, through ${host}. After Allow you compare a number with the one ` +
          `${agent} shows, and nothing is shared until they match. Refuse, or closing this tab, gives it nothing.`,
    ],
    connecting: [
      `Waiting for ${agent}`,
      `It connects from its computer through ${host ?? 'the meeting point'}. Keep this tab open: next you compare a ` +
        'number with the one it shows. Nothing is shared yet. Cancel ends it.',
    ],
    check: [
      `Does ${agent} show this number?`,
      `Ask ${agent} for its number, where you got the link, and compare every digit. Click Same number only if they ` +
        'all match. Nothing is shared until you do.',
    ],
    mismatch: [
      'Not paired',
      'The numbers differed, so something may sit between you and the agent. Nothing was shared.',
    ],
    'meeting-point-down': [
      'The meeting point does not answer',
      `Tabrika cannot reach ${host ?? 'the meeting point'} and keeps trying. Nothing is shared. If it lasts, ask ` +
        'the agent for a new link later.',
    ],
    stopped: [
      `${agent} stopped. Nothing was shared.`,
      'It stopped connecting before the number check. You can close this tab.',
    ],
    restarted: local
      ? ['Tabrika restarted', `${agent} got nothing. It asks again when it next connects; you can close this tab.`]
      : [
          'Tabrika restarted. Ask the agent for a new link.',
          'This page lost its link when Tabrika restarted. Nothing more happens here; you can close this tab.',
        ],
    local: [
      `A program on this computer wants to use your browser as ${agent}`,
      'Allow only if you started it yourself. Refuse, or closing this tab, gives it nothing; with no answer in 2 ' +
        'minutes it gets nothing either.',
    ],
    'local-all': [
      `A program on this computer wants to use your browser as ${agent}, and to see all your tabs, not only its own`,
      'Allow only if you started it yourself and it needs your own tabs. Refuse, or closing this tab, gives it ' +
        'nothing; with no answer in 2 minutes it gets nothing either.',
    ],
    sending: ['Sending your answer…', ''],
    allowed: local
      ? [
          `${agent} can now use ${browser}`,
          `It asks nothing again. To have it ask again, click the Tabrika icon with the right button and choose ` +
            `Forget ${agent}. You can close this tab.`,
        ]
      : [
          `${agent} can now use ${browser}`,
          `Until ${until}. To end it sooner, click the Tabrika icon with the right button and choose End. You can close this tab.`,
        ],
    refused: ['Refused', `${agent} got no access. You can close this tab.`],
    used: [
      'This link was already answered',
      'A link works once. If you did not answer it, end the access from the Tabrika icon’s menu, or run tabrika pairings in a terminal.',
    ],
    expired: local
      ? ['Not allowed', `Nobody answered in 2 minutes, so ${agent} got nothing. It asks again when it next connects.`]
      : ['This link expired', 'Ask the agent for a new one. Nothing was paired.'],
    unknown:
      current?.why === undefined
        ? ['Tabrika does not know this link', 'It may be for another computer, or mistyped. Nothing was paired.']
        : ["This link can't be used", 'Nothing was paired.'],
    'relay-down': [
      'Tabrika does not answer',
      'Nothing was paired. Check that Tabrika runs (tabrika status in a terminal), then open the link again.',
    ],
  };
  const [heading, more] = texts[next];
  title.textContent = heading;
  detail.textContent = more;
  const asking = ASKING.includes(next);
  const cancelling = CANCELLING.includes(next);
  grant.hidden = next !== 'ask';
  why.hidden = !(next === 'unknown' && current?.why !== undefined);
  why.textContent = why.hidden ? '' : (current?.why ?? '');
  buttons.hidden = !asking && !cancelling;
  allow.hidden = refuse.hidden = !asking;
  cancel.hidden = !cancelling;
  allow.disabled = refuse.disabled = !asking;
  cancel.disabled = !cancelling;
  if (ARMING.includes(next) && previous !== next) {
    allow.disabled = refuse.disabled = cancel.disabled = true;
    setTimeout(() => {
      if (shown !== next) return;
      allow.disabled = refuse.disabled = false;
      cancel.disabled = !cancelling;
    }, ARM_MS);
  }
  allow.textContent = next === 'check' ? 'Same number' : 'Allow';
  refuse.textContent = next === 'check' ? 'Different' : 'Refuse';
  number.hidden = next !== 'check';
  number.textContent = next === 'check' ? (current?.check ?? '') : '';
  if (next === 'ask') grant.textContent = current?.grant ?? '';
  document.title = `Tabrika: ${heading}`;
}

/** What the background says for this tab. Nothing, once the page showed a state the relay still moves on: the
 * background or the relay restarted and lost the link, and the page says so instead of waiting for good. */
function apply(next: Prompt | null): void {
  if (next === null) {
    if (current !== undefined && !FINAL.includes(shown)) show('restarted');
    return;
  }
  const changed = current?.state !== next.state;
  current = next;
  // The click is on its way while the state is still the one it was sent from; any other state shows.
  if (shown === 'sending' && keepsSending(sentFrom, next.state)) return;
  if (changed || shown !== next.state) show(next.state);
}

async function read(): Promise<void> {
  try {
    apply((await chrome.runtime.sendMessage({ kind: 'pairPrompt' })) as Prompt | null);
  } catch {
    // the background is restarting: read again
  }
  if (FINAL.includes(shown) || shown === 'relay-down') return;
  if ((shown === 'loading' || shown === 'sending') && Date.now() - waitingSince > RELAY_WAIT_MS) {
    show('relay-down');
    return;
  }
  setTimeout(() => void read(), READ_EVERY_MS);
}

/** Only the person's own click answers: a click sent by a script (not trusted) does nothing. On a remote link's number
 * the same two buttons say whether it matches the agent's. */
async function answer(event: MouseEvent, yes: boolean): Promise<void> {
  if (!event.isTrusted || !ASKING.includes(shown)) return;
  const message = shown === 'check' ? { kind: 'pairConfirm', same: yes } : { kind: 'pairAnswer', allow: yes };
  await send(message);
}

/** Cancel, while a remote link waits for its agent or for the number check: the same trusted click only. */
async function cancelled(event: MouseEvent): Promise<void> {
  if (!event.isTrusted || !CANCELLING.includes(shown)) return;
  await send({ kind: 'pairCancel' });
}

async function send(message: Record<string, unknown>): Promise<void> {
  sentFrom = current?.state;
  show('sending');
  waitingSince = Date.now();
  const sent = (await chrome.runtime.sendMessage(message).catch(() => false)) as boolean;
  if (!sent) {
    show('relay-down');
    return;
  }
  void read();
}

allow.addEventListener('click', (event) => void answer(event, true));
refuse.addEventListener('click', (event) => void answer(event, false));
cancel.addEventListener('click', (event) => void cancelled(event));
chrome.runtime.onMessage.addListener((message: unknown) => {
  const { kind, prompt: next } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    prompt?: Prompt | null;
  };
  if (kind === 'pairPrompt' && next !== undefined) apply(next);
});

show('loading');
title.focus();
void read();
