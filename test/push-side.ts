// The other end of a device's notification (0.24.0; src/relay/push.ts), for the tests that send one: a push service that
// keeps what it is given and sends nothing on, and a browser's subscription, which opens what was sealed for it with
// nothing of the relay's own.
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { ENDPOINT_MAX, type PushTo } from '../src/relay/device-talk.ts';
import { A } from './device-rig.ts';

/** All a message ever says, through the hub at `A`. */
export const WORDS = {
  web_push: 8030,
  notification: {
    title: 'Tabrika',
    body: 'An agent is waiting for your answer',
    navigate: `https://${A}/device`,
    tag: 'tabrika-waits',
  },
};

/** The addresses nothing is sent to, each with what is wrong with it. */
export const REFUSED = {
  'a host that only begins like one': 'https://web.push.apple.com.evil.example/x',
  'a host that only ends like one': 'https://evilfcm.googleapis.com/x',
  'a name before a service of one host': 'https://a.fcm.googleapis.com/x',
  'a look-alike of its last labels': 'https://evilpush.apple.com/x',
  'its last labels alone': 'https://push.apple.com/x',
  'nothing before its last labels': 'https://.push.apple.com/x',
  'an empty label': 'https://a..notify.windows.com/x',
  'its last labels, then others': 'https://a.notify.windows.com.evil.example/x',
  'the service in the path': 'https://evil.example/web.push.apple.com',
  'the service in the query': 'https://evil.example/?x=.push.apple.com',
  'a name before the host': 'https://me@web.push.apple.com/x',
  'a name and a password': 'https://me:pass@web.push.apple.com/x',
  'the service as a name': 'https://web.push.apple.com@evil.example/x',
  'an empty name': 'https://@web.push.apple.com/x',
  'another port': 'https://web.push.apple.com:8443/x',
  'its port written out': 'https://web.push.apple.com:443/x',
  'no encryption': 'http://web.push.apple.com/x',
  'another protocol': 'ftp://web.push.apple.com/x',
  'this computer': 'https://127.0.0.1/x',
  'this computer, by name': 'https://localhost/x',
  'a private address': 'https://192.168.1.1/x',
  'a private address in IPv6': 'https://[fd00::1]/x',
  'where a cloud keeps its secrets': 'http://169.254.169.254/latest/meta-data',
  'an address as one number': 'https://2130706433/x',
  'a trailing dot': 'https://web.push.apple.com./x',
  'upper case': 'https://WEB.push.apple.com/x',
  'a letter of another alphabet': 'https://web.push.аpple.com/x',
  'the same, as it is looked up': 'https://web.push.xn--pple-43d.com/x',
  'a backslash': 'https://web.push.apple.com\\@evil.example/x',
  'a path that goes up': 'https://web.push.apple.com/a/../b',
  'no path': 'https://web.push.apple.com/',
  'a part after a hash': 'https://web.push.apple.com/x#y',
  'an empty hash': 'https://web.push.apple.com/x#',
  'a space before it': ' https://web.push.apple.com/x',
  'a line break in it': 'https://web.push.apple.com/x\n',
  'too long an address': `https://web.push.apple.com/${'x'.repeat(ENDPOINT_MAX)}`,
  'no address': 'web.push.apple.com',
};

/** A message as the service took it. */
export interface Taken {
  url: string;
  headers: Headers;
  body: Buffer;
  init: RequestInit;
}

export class PushService {
  readonly sent: Taken[] = [];
  /** What it answers a message: it takes it, unless a test says otherwise. */
  answers: (taken: Taken) => Response | Promise<Response> = () => new Response(null, { status: 201 });

  readonly fetch: typeof fetch = async (url, init = {}) => {
    const request = { url: String(url), headers: new Headers(init.headers), body: bodyOf(init), init };
    this.sent.push(request);
    return this.answers(request);
  };

  /** Answers no message until the function it gives is called with what to say. */
  holds(): (status: number) => void {
    const { promise, resolve } = Promise.withResolvers<Response>();
    this.answers = () => promise;
    return (status) => {
      this.answers = () => new Response(null, { status: 201 });
      resolve(new Response(null, { status }));
    };
  }
}

function bodyOf({ body }: RequestInit): Buffer {
  assert.ok(body instanceof Uint8Array, 'bytes, and nothing that names what they are');
  return Buffer.from(body);
}

export class Subscription {
  readonly to: PushTo;
  private readonly own = createECDH('prime256v1');

  constructor(endpoint = `https://web.push.apple.com/${randomBytes(24).toString('base64url')}`) {
    this.own.generateKeys();
    const [p256dh, auth] = [this.own.getPublicKey('base64url'), randomBytes(16).toString('base64url')];
    this.to = { endpoint, p256dh, auth };
  }

  /** The text of a message, once it opens: one record, sealed for this very subscription. */
  open(body: Buffer): string {
    const [salt, size, length] = [body.subarray(0, 16), body.readUInt32BE(16), body.readUInt8(20)];
    const [sender, sealed] = [body.subarray(21, 21 + length), body.subarray(21 + length)];
    assert.ok(length === 65 && sealed.length <= size, 'one record, from a key of its own');
    const from = (key: Uint8Array, by: Uint8Array, info: string | Buffer, bytes: number) =>
      Buffer.from(hkdfSync('sha256', key, by, info, bytes));
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), this.own.getPublicKey(), sender]);
    const key = from(this.own.computeSecret(sender), Buffer.from(this.to.auth, 'base64url'), info, 32);
    const open = createDecipheriv(
      'aes-128-gcm',
      from(key, salt, 'Content-Encoding: aes128gcm\0', 16),
      from(key, salt, 'Content-Encoding: nonce\0', 12),
    );
    open.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
    assert.equal(text.at(-1), 2, 'the last record');
    return text.subarray(0, -1).toString();
  }
}

/** What a message's signature says, once it holds under the key it names. */
export function signedBy(authorization: string | null): { key: string; claims: Record<string, unknown> } {
  const [, head = '', claims = '', signature = '', key = ''] =
    /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(authorization ?? '') ?? [];
  const read = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, 'base64url').toString());
  assert.deepEqual(read(head), { typ: 'JWT', alg: 'ES256' });
  const point = Buffer.from(key, 'base64url');
  assert.equal(point.length, 65);
  const [x, y] = [point.subarray(1, 33).toString('base64url'), point.subarray(33).toString('base64url')];
  const signer = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
  const by = { key: signer, dsaEncoding: 'ieee-p1363' } as const;
  assert.ok(verify('sha256', Buffer.from(`${head}.${claims}`), by, Buffer.from(signature, 'base64url')));
  return { key, claims: read(claims) };
}
