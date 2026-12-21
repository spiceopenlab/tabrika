// The files the hub serves a phone or a browser the person adds (0.21.0): the page before its sign-in (`/add`), the
// design kit's files, and the device's page with its modules (`/device`), which worker.ts gives only to a request that
// signed in. All of them are in page.generated.ts, one entry for each address, and no other address is served. The page
// runs its own scripts and styles alone, talks to this hub alone, and shows in no other page's frame.
import { PAGE_FILES, type PageFile } from './page.generated.ts';

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HEADERS = {
  'content-security-policy': POLICY,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'publickey-credentials-create=(self), publickey-credentials-get=(self)',
};

/** The kit's files are the same for everyone and change with a deploy alone: a browser may keep them an hour. */
const cacheOf = (path: string): string => (path.startsWith('/kit/') ? 'public, max-age=3600' : 'no-store');

const bytesOf = (base64: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
};

function answer(path: string, { type, body, base64 }: PageFile): Response {
  const headers = { ...HEADERS, 'content-type': type, 'cache-control': cacheOf(path) };
  return new Response(base64 === true ? bytesOf(body) : body, { headers });
}

/** Whether an address is the device's own part of the hub: nothing there is given without a sign-in. */
export const isDevicePath = (path: string): boolean => path === '/device' || path.startsWith('/device/');

const fileAt = (path: string): PageFile | undefined => (Object.hasOwn(PAGE_FILES, path) ? PAGE_FILES[path] : undefined);

/** A file anyone may read; undefined for any other address, the device's own included. */
export function publicFile(path: string): Response | undefined {
  const file = isDevicePath(path) ? undefined : fileAt(path);
  return file === undefined ? undefined : answer(path, file);
}

/** A file of the device's page. The caller checked the sign-in first. */
export function deviceFile(path: string): Response | undefined {
  const file = isDevicePath(path) ? fileAt(path) : undefined;
  return file === undefined ? undefined : answer(path, file);
}
