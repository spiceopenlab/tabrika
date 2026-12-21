// A passkey for the tests: it answers a challenge as a phone's does, or wrongly in one named way.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { type Bytes, toBase64url, utf8 } from '../extension/src/bytes.ts';
import { ES256, type PasskeyAlg, RS256 } from '../extension/src/device-knock.ts';
import type { Assertion } from '../extension/src/webauthn.ts';

const FLAGS = 0x05;

/** What an answer says that a right one does not. */
export interface Wrong {
  client?: Record<string, unknown>;
  host?: string;
  flags?: number;
  /** Bytes after the count. */
  more?: Uint8Array;
  count?: number;
}

export class FakePasskey {
  readonly credential = toBase64url(randomBytes(20));
  readonly alg: PasskeyAlg;
  readonly key: string;
  /** What it counts: nothing, as one kept on several devices, until a test says so. */
  count = 0;
  private readonly secret;

  constructor(alg: PasskeyAlg = ES256) {
    this.alg = alg;
    const pair =
      alg === RS256
        ? generateKeyPairSync('rsa', { modulusLength: 2048 })
        : generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    this.secret = pair.privateKey;
  }

  answer(host: string, challenge: Bytes, wrong: Wrong = {}): Assertion {
    const client = utf8(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: toBase64url(challenge),
        origin: `https://${host}`,
        crossOrigin: false,
        ...wrong.client,
      }),
    );
    const count = Buffer.alloc(4);
    count.writeUInt32BE(wrong.count ?? this.count);
    const auth = Buffer.concat([
      createHash('sha256')
        .update(wrong.host ?? host)
        .digest(),
      Buffer.from([wrong.flags ?? FLAGS]),
      count,
      wrong.more ?? new Uint8Array(),
    ]);
    const signed = Buffer.concat([auth, createHash('sha256').update(client).digest()]);
    return {
      client: toBase64url(client),
      auth: toBase64url(auth),
      sig: toBase64url(sign('sha256', signed, this.secret)),
    };
  }
}
