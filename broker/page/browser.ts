// The person's browser, as the hub's page uses it: the socket, the sign-in, the clock, and the parts of device.html both
// halves of the page draw with (adding-page.ts, visit-page.ts). Everything goes in as text.
import { byId, say } from '../../extension/page/parts.ts';
import { newKeyPair } from '../../src/relay/noise.ts';
import type { Browser, Hears, Line, Who } from './connection.ts';
import type { NoticesParts } from './notices-browser.ts';
import type { MadePasskey, NewPasskey, OldPasskey, PasskeyAnswer } from './passkey.ts';

export const HOME = '/device';
/** Signs out of the hub's Access and comes back here, which asks for an email again (Cloudflare Access, "Log out as a
 * user"). */
export const SIGN_OUT = `/cdn-cgi/access/logout?returnTo=${encodeURIComponent(`${location.origin}${HOME}`)}`;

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

export const browser: Browser = {
  host: location.host,
  signedIn,
  open,
  canTalk: () =>
    newKeyPair().then(
      () => true,
      () => false,
    ),
  now: () => Date.now(),
  later: (ms, work) => {
    const timer = setTimeout(work, ms);
    return () => clearTimeout(timer);
  },
};

const credentials = 'PublicKeyCredential' in globalThis ? navigator.credentials : undefined;
/** The browser's passkeys, where it has them. */
export const passkeys =
  credentials === undefined
    ? undefined
    : {
        create: async (ask: NewPasskey) => (await credentials.create(ask)) as unknown as MadePasskey | null,
        get: async (ask: OldPasskey) => (await credentials.get(ask)) as unknown as PasskeyAnswer | null,
      };

/** What the browser has for notifications. An iPhone says in a word of its own that a page came from its Home Screen. */
export const noticesParts: NoticesParts = {
  workers: 'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
  asks: 'Notification' in globalThis ? Notification : undefined,
  pushes: 'PushManager' in globalThis,
  home:
    matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: unknown }).standalone === true,
};

/** The classes of a coloured box, by its tone. */
export const BOX_LOOKS = {
  info: 'sp-alert sp-info',
  success: 'sp-alert sp-success',
  warning: 'sp-alert sp-warning',
  danger: 'sp-alert sp-danger',
} as const;

/** Draws a coloured box of the page, `id`, with its strong first line; hidden with none. */
export function drawBox(
  id: string,
  box: { tone: keyof typeof BOX_LOOKS; head?: string | undefined; text: string } | undefined,
): void {
  const element = byId(id);
  element.hidden = box === undefined;
  if (box === undefined) return;
  element.className = BOX_LOOKS[box.tone];
  byId(`${id}-head`).hidden = box.head === undefined;
  say(byId(`${id}-head`), box.head ?? '');
  say(byId(`${id}-text`), box.text);
}

/** The page's title, on it and on the tab. */
export function drawTitle(title: string): void {
  say(byId('title'), title);
  document.title = `Tabrika: ${title}`;
}

/** Moves the focus to a new screen's title, which a screen reader then says, and which comes into view. */
export const toTitle = (id = 'title'): void => toFocus(byId(id));
export const toFocus = (title: HTMLElement): void => title.focus({ focusVisible: false });

/** Calls `back` as the person looks at the page again, or its network is back: a phone sleeps, and goes to other apps. */
export function onReturn(back: () => void): void {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') back();
  });
  addEventListener('online', back);
}
