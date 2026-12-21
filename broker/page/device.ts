// The page a hub shows a device that is being added (`/device`, 0.21.0): it gives talk.ts this browser's socket, clock,
// passkeys and tab storage, and draws what words.ts says. It takes in text alone, as text, and only a trusted click or
// the form's own submit does anything.
import { goodName } from '../../extension/src/device-knock.ts';
import { newKeyPair } from '../../src/relay/noise.ts';
import { type Hears, type Line, type MadePasskey, type PasskeyAsk, type Shown, Talk, type Who } from './talk.ts';
import { kindOf, type Tone, type View, viewOf } from './words.ts';

const HOME = '/device';
/** Signs out of the hub's Access and comes back here, which asks for an email again (Cloudflare Access, "Log out as a
 * user"). */
const SIGN_OUT = `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}${HOME}`)}`;

const LOOKS: Record<Tone, string> = {
  info: 'sp-alert sp-info',
  success: 'sp-alert sp-success',
  warning: 'sp-alert sp-warning',
  danger: 'sp-alert sp-danger',
};

function byId<E extends HTMLElement = HTMLElement>(id: string): E {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`device.html lacks #${id}`);
  return found as E;
}

const title = byId('title');
const lead = byId('lead');
const notice = byId('notice');
const form = byId<HTMLFormElement>('form');
const nameInput = byId<HTMLInputElement>('name');
const nameWrong = byId('name-wrong');
const create = byId<HTMLButtonElement>('create');
const code = byId('code');
const press = byId<HTMLButtonElement>('press');

const kind = kindOf(navigator.userAgent, navigator.maxTouchPoints);
const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

/** Sets a part's text; untouched when it says the same, so nothing is announced again. */
function say(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

// ---- this browser, as talk.ts takes it -----------------------------------------------------------------------------

function open(room: string, hears: Hears): Line {
  const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}${HOME}/socket/${room}`);
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
    if (typeof data === 'string') hears.text(data);
    else if (data instanceof ArrayBuffer) hears.frame(new Uint8Array(data));
  });
  socket.addEventListener('close', ({ code: why }) => hears.closed(why));
  return {
    send: (frame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame);
    },
    close: () => socket.close(),
  };
}

/** Who the hub says is signed in. The hub answers 401 when nobody is; Access, in front of it, answers a page it would
 * send elsewhere with 401 too when it is asked with this header, else with a redirect, which is not followed. */
async function signedIn(): Promise<Who> {
  const answer = await fetch(`${HOME}/me`, {
    cache: 'no-store',
    redirect: 'manual',
    headers: { 'x-requested-with': 'XMLHttpRequest' },
  });
  if (answer.type === 'opaqueredirect' || answer.status === 401 || answer.status === 403) return 'sign-in';
  if (answer.status === 404 || answer.status === 503) return 'not-ready';
  const { email } = (answer.ok ? await answer.json() : {}) as { email?: unknown };
  return typeof email === 'string' ? { email } : 'offline';
}

const passkeys =
  'PublicKeyCredential' in globalThis && navigator.credentials !== undefined
    ? {
        create: async (ask: PasskeyAsk): Promise<MadePasskey | null> =>
          (await navigator.credentials.create(ask)) as unknown as MadePasskey | null,
      }
    : undefined;

const talk = new Talk(
  {
    host: location.host,
    signedIn,
    open,
    passkeys,
    canTalk: () =>
      newKeyPair().then(
        () => true,
        () => false,
      ),
    kept: { getItem: (key) => sessionStorage.getItem(key), removeItem: (key) => sessionStorage.removeItem(key) },
    now: () => Date.now(),
    later: (ms, work) => {
      const timer = setTimeout(work, ms);
      return () => clearTimeout(timer);
    },
  },
  draw,
);

// ---- what it draws -------------------------------------------------------------------------------------------------

/** What the one button of a way to stop does. */
let does: NonNullable<View['press']>['does'] = 'again';
/** The step last drawn: the focus goes to the title of a new one, never of the same one drawn again. */
let drawn = 'opening';

function draw(shown: Shown): void {
  const view = viewOf(shown, kind.noun, clock);
  say(title, view.title);
  say(lead, view.lead ?? '');
  lead.hidden = view.lead === undefined;
  notice.hidden = view.notice === undefined;
  if (view.notice !== undefined) {
    notice.className = LOOKS[view.notice.tone];
    say(byId('notice-head'), view.notice.head);
    say(byId('notice-text'), view.notice.text);
  }
  form.hidden = view.form === undefined;
  if (view.form !== undefined) {
    say(byId('name-label'), view.form.label);
    say(byId('form-text'), view.form.text);
    say(create, view.form.press);
    create.setAttribute('aria-busy', String(view.form.busy));
    create.setAttribute('aria-disabled', String(view.form.busy || view.form.off));
    nameInput.readOnly = view.form.busy;
  }
  code.hidden = view.code === undefined;
  say(byId('digits'), view.code?.digits ?? '');
  say(byId('code-text'), view.code?.text ?? '');
  press.hidden = view.press === undefined;
  if (view.press !== undefined) {
    say(press, view.press.text);
    does = view.press.does;
  }
  const { at } = shown.step;
  if (at === drawn) return;
  drawn = at;
  if (at === 'code') byId('code-title').focus({ focusVisible: false });
  else if (at === 'added' || at === 'stopped') title.focus({ focusVisible: false });
}

function wrongName(wrong: boolean): void {
  nameWrong.hidden = !wrong;
  if (wrong) nameInput.setAttribute('aria-invalid', 'true');
  else nameInput.removeAttribute('aria-invalid');
}

nameInput.value = kind.name;
nameInput.addEventListener('input', () => wrongName(false));

form.addEventListener('submit', (event) => {
  event.preventDefault(); // the page sends no form anywhere
  if (!event.isTrusted) return;
  const name = nameInput.value.trim();
  if (!goodName(name)) {
    wrongName(true);
    nameInput.focus();
    return;
  }
  void talk.create(name);
});

press.addEventListener('click', (event) => {
  if (!event.isTrusted) return;
  if (does === 'again') void talk.again();
  else location.assign(does === 'sign-in' ? HOME : SIGN_OUT);
});

// a phone that slept, went to another app or lost its network tries again at once
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void talk.wake();
});
addEventListener('online', () => void talk.wake());

void talk.start();
