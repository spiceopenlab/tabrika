// What shows a notification on a device with its page closed (0.24.0): the browser starts this script by itself as the
// computer's message comes, and again at the person's tap. It is public and the same for everyone, as /add.js is: it says
// one constant sentence whatever the message holds, so neither the hub nor a push service puts words on anybody's lock
// screen through it. It fetches nothing, answers no page's requests and keeps nothing: when the browser ends its address
// by itself, it asks the browser's own push service for another with the same key, which the page gives the computer
// the next time it is opened (notices.ts), since this script cannot reach the computer.
// It is a plain script and imports nothing: what it would import is served only to a person who is signed in.
(() => {
  const TITLE = 'An agent is waiting for your answer';
  /** `tag`: a new one takes the place of the one that is there; `renotify`: and is heard all the same. */
  const LOOK = { body: 'Open Tabrika to answer.', tag: 'tabrika-waits', renotify: true, icon: '/icons/192.png' };
  const PAGE = '/device';

  /** The parts of a service worker used here: the page's own types have none of them. */
  interface Moment {
    waitUntil(work: Promise<unknown>): void;
  }
  interface Tap extends Moment {
    notification: { close(): void };
  }
  /** The browser ended the address: it may give the old one, and one it made in its place. */
  interface Change extends Moment {
    oldSubscription?: { options: { applicationServerKey: ArrayBuffer | null } } | null;
    newSubscription?: object | null;
  }
  interface Worker {
    registration: {
      showNotification(title: string, look: typeof LOOK): Promise<void>;
      pushManager: { subscribe(how: { userVisibleOnly: true; applicationServerKey: ArrayBuffer }): Promise<unknown> };
    };
    clients: {
      claim(): Promise<void>;
      matchAll(of: {
        type: 'window';
        includeUncontrolled: true;
      }): Promise<{ url: string; focus(): Promise<unknown> }[]>;
      openWindow(at: string): Promise<unknown>;
    };
    skipWaiting(): Promise<void>;
    addEventListener(kind: 'install' | 'activate' | 'push', on: (event: Moment) => void): void;
    addEventListener(kind: 'notificationclick', on: (event: Tap) => void): void;
    addEventListener(kind: 'pushsubscriptionchange', on: (event: Change) => void): void;
  }
  const worker = self as unknown as Worker;

  /** The page of this hub, in the window that has it, else in a new one. The pages are none of this worker's own, whose
   * scope is one computer's name (notices-browser.ts), so they are asked for as such. */
  async function open(): Promise<void> {
    const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = windows.find(({ url }) => new URL(url).pathname === PAGE);
    if (page === undefined) await worker.clients.openWindow(PAGE);
    else await page.focus();
  }

  // a newer one takes over at once: there is no page of its own that it could change under
  worker.addEventListener('install', (event) => event.waitUntil(worker.skipWaiting()));
  worker.addEventListener('activate', (event) => event.waitUntil(worker.clients.claim()));
  // a browser ends the notifications of a page whose message shows nothing, so each one does
  worker.addEventListener('push', (event) => event.waitUntil(worker.registration.showNotification(TITLE, LOOK)));
  worker.addEventListener('notificationclick', (event) => {
    event.notification.close();
    event.waitUntil(open());
  });
  // with no key there is nothing to make one with, and the page shows them off at its next open
  worker.addEventListener('pushsubscriptionchange', (event) => {
    const applicationServerKey = event.oldSubscription?.options.applicationServerKey ?? null;
    if (applicationServerKey === null || (event.newSubscription ?? null) !== null) return;
    const made = worker.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
    event.waitUntil(made.catch(() => undefined));
  });
})();
