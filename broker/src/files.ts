// The files the hub serves a phone or a browser the person adds (0.21.0): the page before its sign-in (`/add`), the
// design kit's files, and the device's page with its modules (`/device`), which worker.ts gives only to a request that
// signed in. All of them are in page.generated.ts, one entry for each address, and no other address is served. The page
// runs its own scripts and styles alone, talks to this hub alone, and shows in no other page's frame.
//
// A pairing link's address, `/pair/<id>`, shows two of those files (0.22.0). The first runs no script: a browser with
// Tabrika that came to it too late still meets none. Its one button is a form that opens the same address with
// `?here=1`, so the browser itself carries the part after the `#`, which no server sees; that second page's script
// takes it out of the address and goes on to `/device`.
//
// A phone's browser asks for three kinds of file by itself, with no sign-in (0.24.0): the manifest and the icons that
// put the page on its Home Screen, and the script that shows a notification with the page closed (`/push.js`). They are
// the same for everyone and say nothing of anyone.
import { PAGE_FILES, type PageFile } from './page.generated.ts';

/** What a page may do: what its kind says, and take the kit's styles and font from this hub. No page shows it in a
 * frame, and nothing in it changes where its addresses lead. `more`: what this one may take from this hub too. */
const policy = (kind: { script: string; connect: string; form: string; more?: readonly string[] }): string =>
  [
    "default-src 'none'",
    `script-src ${kind.script}`,
    "style-src 'self'",
    "font-src 'self'",
    `connect-src ${kind.connect}`,
    ...(kind.more ?? []),
    "base-uri 'none'",
    `form-action ${kind.form}`,
    "frame-ancestors 'none'",
  ].join('; ');

const POLICY = policy({ script: "'self'", connect: "'self'", form: "'none'" });
/** A link's first page: no script, nothing asked of anyone, and a form that leads to this hub alone. */
const LINK_POLICY = policy({ script: "'none'", connect: "'none'", form: "'self'" });
/** The device's page goes on the Home Screen with its icon, and starts the script of the notifications. */
const DEVICE_POLICY = policy({
  ...{ script: "'self'", connect: "'self'", form: "'none'" },
  more: ["img-src 'self'", "manifest-src 'self'", "worker-src 'self'"],
});
/** That script is held to its own answer's rules: it shows the icon, and fetches nothing. */
const PUSH_POLICY = policy({ script: "'self'", connect: "'none'", form: "'none'", more: ["img-src 'self'"] });

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'publickey-credentials-create=(self), publickey-credentials-get=(self)',
};

/** The kit's files, the icons and the manifest are the same for everyone and change with a deploy alone: a browser may
 * keep them an hour. */
const cacheOf = (path: string): string =>
  /^\/(?:kit|icons)\/|^\/app\.webmanifest$/.test(path) ? 'public, max-age=3600' : 'no-store';

const bytesOf = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

function answer(path: string, { type, body, base64 }: PageFile, rules = POLICY): Response {
  const headers = {
    ...HEADERS,
    'content-security-policy': rules,
    'content-type': type,
    'cache-control': cacheOf(path),
  };
  return new Response(base64 === true ? bytesOf(body) : body, { headers });
}

/** Whether an address is the device's own part of the hub: nothing there is given without a sign-in. */
export const isDevicePath = (path: string): boolean => path === '/device' || path.startsWith('/device/');

const fileAt = (path: string): PageFile | undefined => (Object.hasOwn(PAGE_FILES, path) ? PAGE_FILES[path] : undefined);

/** The names a link's two pages have in PAGE_FILES. They are no addresses: a link's own address shows them. */
const LINK_PAGE = '/pair';
const HERE_PAGE = '/here';
/** The script of the notifications: a browser starts it with its own answer's rules, whatever page asked for it. */
const PUSH = '/push.js';
const LINK = /^\/pair\/[A-Za-z0-9_-]{22}$/;
/** What the first page's button adds to the address, and all of it. Any other query shows the first page, which does
 * nothing: extension/src/pairing.ts takes this very one, so no address runs the script and escapes the swap. */
const HERE = '?here=1';

/** A page at a pairing link's address, the same for every id; undefined for any other address. */
export function linkPage(path: string, query: string): Response | undefined {
  if (!LINK.test(path)) return undefined;
  const at = query === HERE ? HERE_PAGE : LINK_PAGE;
  const file = fileAt(at);
  return file === undefined ? undefined : answer(at, file, at === LINK_PAGE ? LINK_POLICY : POLICY);
}

/** A file anyone may read; undefined for any other address, the device's own included. */
export function publicFile(path: string): Response | undefined {
  const file = isDevicePath(path) || path === LINK_PAGE || path === HERE_PAGE ? undefined : fileAt(path);
  return file === undefined ? undefined : answer(path, file, path === PUSH ? PUSH_POLICY : POLICY);
}

/** A file of the device's page. The caller checked the sign-in first. */
export function deviceFile(path: string): Response | undefined {
  const file = isDevicePath(path) ? fileAt(path) : undefined;
  return file === undefined ? undefined : answer(path, file, DEVICE_POLICY);
}
