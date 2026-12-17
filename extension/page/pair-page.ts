// The consent page of a pairing link (ws#14736). It takes nothing from its own address: what it shows comes from the
// extension's background for this tab, which holds the link's code, and what it sends back is only the person's click.

export {};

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
  | 'meeting-point-down';
type Shown = State | 'loading' | 'sending' | 'relay-down';

interface Prompt {
  tabId: number;
  id: string;
  state: State;
  agent?: string;
  until?: string;
  browser?: string;
  /** The meeting point of a remote link (an agent on another computer). */
  host?: string;
  /** The number to compare with the agent's, in `check`. */
  check?: string;
}

/** How long the page waits for the relay before it says it does not answer (nothing is paired then). */
const RELAY_WAIT_MS = 5000;
const READ_EVERY_MS = 1000;
/** How long the number shows before its buttons answer. */
const CHECK_ARM_MS = 1500;
const FINAL: readonly Shown[] = ['allowed', 'refused', 'used', 'expired', 'unknown', 'mismatch'];
/** The states with the two buttons: Allow or Refuse, then for a remote link Same number or Different. */
const ASKING: readonly Shown[] = ['ask', 'check'];

const title = byId('title');
const grant = byId('grant');
const detail = byId('detail');
const number = byId('number');
const buttons = byId('buttons');
const allow = byId('allow') as HTMLButtonElement;
const refuse = byId('refuse') as HTMLButtonElement;

let current: Prompt | undefined;
let shown: Shown = 'loading';
let waitingSince = Date.now();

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
        'number with the one it shows. Nothing is shared yet.',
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
    sending: ['Sending your answer…', ''],
    allowed: [
      `${agent} can now use ${browser}`,
      `Until ${until}. To end it sooner, click the Tabrika icon with the right button and choose End. You can close this tab.`,
    ],
    refused: ['Refused', `${agent} got no access. You can close this tab.`],
    used: [
      'This link was already answered',
      'A link works once. If you did not answer it, end the access from the Tabrika icon’s menu, or run tabrika pairings in a terminal.',
    ],
    expired: ['This link expired', 'A link works for 10 minutes. Ask the agent for a new one. Nothing was paired.'],
    unknown: ['Tabrika does not know this link', 'It may be for another computer, or mistyped. Nothing was paired.'],
    'relay-down': [
      'Tabrika does not answer',
      'Nothing was paired. Check that Tabrika runs (tabrika status in a terminal), then open the link again.',
    ],
  };
  const [heading, more] = texts[next];
  title.textContent = heading;
  detail.textContent = more;
  const asking = ASKING.includes(next);
  grant.hidden = next !== 'ask';
  buttons.hidden = !asking;
  allow.disabled = refuse.disabled = !asking;
  // The number takes the place of Allow: a second click meant for Allow must not land on Same number.
  if (next === 'check' && previous !== 'check') {
    allow.disabled = refuse.disabled = true;
    setTimeout(() => {
      if (shown === 'check') allow.disabled = refuse.disabled = false;
    }, CHECK_ARM_MS);
  }
  allow.textContent = next === 'check' ? 'Same number' : 'Allow';
  refuse.textContent = next === 'check' ? 'Different' : 'Refuse';
  number.hidden = next !== 'check';
  number.textContent = next === 'check' ? (current?.check ?? '') : '';
  if (next === 'ask') {
    grant.textContent =
      `If you allow it, ${agent} can do in this profile what you can, on every site you are signed in to, ` +
      `the ERP included, until ${until}. What it does shows as yours. It works in background tabs, ` +
      'in the 🪟 group, and its tabs close when its access ends.';
  }
  document.title = `Tabrika: ${heading}`;
}

/** What the background says for this tab. */
function apply(next: Prompt | null): void {
  if (next === null) return;
  const changed = current?.state !== next.state;
  current = next;
  if (shown === 'sending' && ASKING.includes(next.state)) return; // the answer is on its way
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
chrome.runtime.onMessage.addListener((message: unknown) => {
  const { kind, prompt: next } = (typeof message === 'object' && message !== null ? message : {}) as {
    kind?: unknown;
    prompt?: Prompt;
  };
  if (kind === 'pairPrompt' && next !== undefined) apply(next);
});

show('loading');
title.focus();
void read();
