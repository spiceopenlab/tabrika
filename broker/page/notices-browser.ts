// What this browser does for the notifications of a device (0.24.0): it asks the person, and holds, for each of their
// computers, one address that computer sends to. One registration of the hub's worker (push.ts) holds one address, made
// with one computer's key, so each computer has a registration of its own, named after its room. The parts of the browser
// are given to it, so Node runs it; when each thing is done is notices.ts's.
import { fromBase64url, toBase64url } from '../../extension/src/bytes.ts';
import { type PushTo, pushToIn } from '../../src/relay/device-talk.ts';

const WORKER = '/push.js';
const scopeOf = (room: string): string => `/push/${room}/`;

/** What this browser holds for one computer: where that one sends to, and the key it was made with. */
export interface Held {
  to: PushTo;
  key: string;
}

/** `can`: this browser shows notifications; `home-screen`: it is an iPhone's or an iPad's, which show them for a page
 * opened from the Home Screen alone; `update`: it is one opened from there, whose system is older than 16.4, the first
 * that shows them; `no`: it has none. Each call may fail, or never end. */
export interface NoticesBrowser {
  can: 'yes' | 'home-screen' | 'update' | 'no';
  permission(): NotificationPermission;
  /** Asks the person, unless they answered before. Only in their click: Safari refuses it later. */
  ask(): Promise<void>;
  held(room: string): Promise<Held | undefined>;
  /** Whether the worker of this computer stands, with an address or none. */
  registered(room: string): Promise<boolean>;
  /** Makes an address with this key. A browser refuses it while one made with another key stands. */
  subscribe(room: string, key: string): Promise<Held>;
  unsubscribe(room: string): Promise<void>;
  /** Takes the worker of this computer out, and its address with it. */
  unregister(room: string): Promise<void>;
}

/** What it takes of the browser: undefined where the browser has none. `home`: the page was opened from the Home Screen,
 * or stands alone as an app. */
export interface NoticesParts {
  workers: Pick<ServiceWorkerContainer, 'register' | 'getRegistration'> | undefined;
  asks: { readonly permission: NotificationPermission; requestPermission(): Promise<unknown> } | undefined;
  pushes: boolean;
  home: boolean;
}

/** Settles once a registration has a worker that runs: an address is refused before. `serviceWorker.ready` says nothing of
 * it, since this page is in no worker's scope. */
function running({ active, installing, waiting }: ServiceWorkerRegistration): Promise<void> {
  const coming = installing ?? waiting;
  if (active !== null) return Promise.resolve();
  if (coming === null) return Promise.reject(new Error('no worker'));
  return new Promise((done, failed) => {
    const look = (): void => {
      if (coming.state === 'activated') done();
      else if (coming.state === 'redundant') failed(new Error('the worker did not start'));
    };
    coming.addEventListener('statechange', look);
    look();
  });
}

const textOf = (bytes: ArrayBuffer | null): string => (bytes === null ? '' : toBase64url(new Uint8Array(bytes)));

function heldIn(own: PushSubscription): Held | undefined {
  const [p256dh, auth] = [textOf(own.getKey('p256dh')), textOf(own.getKey('auth'))];
  const to = pushToIn({ endpoint: own.endpoint, p256dh, auth });
  return to === undefined ? undefined : { to, key: textOf(own.options.applicationServerKey) };
}

/** The notifications of this browser, on a device its page calls `it` (words.ts, `Kind`). */
export function noticesBrowser({ workers, asks, pushes, home }: NoticesParts, it: string): NoticesBrowser {
  /** This computer's own registration: the browser gives the nearest one there is. */
  const registration = async (room: string): Promise<ServiceWorkerRegistration | undefined> => {
    const found = await workers?.getRegistration(scopeOf(room));
    return found !== undefined && new URL(found.scope).pathname === scopeOf(room) ? found : undefined;
  };
  const own = async (room: string): Promise<PushSubscription | null | undefined> =>
    (await registration(room))?.pushManager.getSubscription();
  const isApple = it === 'iPhone' || it === 'iPad';
  return {
    can:
      workers !== undefined && asks !== undefined && pushes ? 'yes' : !isApple ? 'no' : home ? 'update' : 'home-screen',
    permission: () => asks?.permission ?? 'denied',
    ask: async () => {
      await asks?.requestPermission();
    },
    held: async (room) => {
      const found = await own(room);
      return found === null || found === undefined ? undefined : heldIn(found);
    },
    registered: async (room) => (await registration(room)) !== undefined,
    subscribe: async (room, key) => {
      const applicationServerKey = fromBase64url(key);
      if (workers === undefined || applicationServerKey === undefined) throw new Error('no worker, or no key');
      const registration = await workers.register(WORKER, { scope: scopeOf(room) });
      await running(registration);
      // each message is shown: the only kind a browser takes from a page
      const made = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
      const held = heldIn(made);
      if (held === undefined) throw new Error('not an address a computer can send to');
      return held;
    },
    unsubscribe: async (room) => {
      await (await own(room))?.unsubscribe();
    },
    unregister: async (room) => {
      await (await registration(room))?.unregister();
    },
  };
}
