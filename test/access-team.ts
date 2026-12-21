// A team of Cloudflare Access in memory: its keys, the list of them it serves, and the tokens it signs, of the shape
// Cloudflare's page "Application token" gives. What test/access.test.ts and test/broker.test.ts sign in with.
import { createHmac, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';

export const AUDIENCE = '32eafc7626e974616deaf0dc3ce63d7bcbed58a2731e84d06bc3cdf1b53c4228';

export interface TeamKey {
  kid: string;
  open: KeyObject;
  secret: KeyObject;
}

export function newKey(kid: string, bits = 2048): TeamKey {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  return { kid, open: publicKey, secret: privateKey };
}

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeTeam {
  readonly domain: string;
  /** The keys it lists; the first one signs. */
  keys: TeamKey[];
  /** What its list answers with, when it is not its keys. */
  answers: (() => Response | Promise<Response>) | undefined;
  /** The addresses its keys were asked at, and how. */
  readonly asked: { url: string; redirect: unknown }[] = [];

  constructor(name: string, keys: TeamKey[] = [newKey('key-1')]) {
    this.domain = `${name}.cloudflareaccess.com`;
    this.keys = keys;
  }

  /** Answers a read of the team's keys, as `fetch` does. */
  readonly fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    this.asked.push({ url: String(url), redirect: init?.redirect });
    if (this.answers !== undefined) return this.answers();
    return Response.json({
      keys: this.keys.map(({ kid, open }) => ({ kid, alg: 'RS256', use: 'sig', ...open.export({ format: 'jwk' }) })),
    });
  };

  /** What Access says of a person who signed in at `now` for a day. A claim given as undefined is left out. */
  claims(now: number, more: Record<string, unknown> = {}): Record<string, unknown> {
    const at = Math.floor(now / 1000);
    return {
      aud: [AUDIENCE],
      email: 'ana@example.com',
      exp: at + 86_400,
      iat: at,
      nbf: at,
      iss: `https://${this.domain}`,
      type: 'app',
      sub: '7335d417-61da-459d-899c-0a01c76a2f94',
      ...more,
    };
  }

  /** A token of these claims, signed by a key of the team, its first unless another is given. */
  token(
    claims: Record<string, unknown>,
    { head = {}, key = this.keys[0] }: { head?: Record<string, unknown>; key?: TeamKey | undefined } = {},
  ): string {
    if (key === undefined) throw new Error('no key to sign with');
    const said = `${part({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...head })}.${part(claims)}`;
    return `${said}.${sign('sha256', Buffer.from(said), key.secret).toString('base64url')}`;
  }

  /** The same, signed as `alg` HS256 with the public key as the shared secret: the classic confusion. */
  confused(claims: Record<string, unknown>): string {
    const [key] = this.keys;
    if (key === undefined) throw new Error('no key to sign with');
    const said = `${part({ alg: 'HS256', kid: key.kid, typ: 'JWT' })}.${part(claims)}`;
    const shared = key.open.export({ type: 'spki', format: 'pem' });
    return `${said}.${createHmac('sha256', shared).update(said).digest('base64url')}`;
  }

  /** The same with no signature at all: `alg` none, and `tail` where the signature would be. */
  unsigned(claims: Record<string, unknown>, tail = ''): string {
    return `${part({ alg: 'none', kid: this.keys[0]?.kid, typ: 'JWT' })}.${part(claims)}.${tail}`;
  }
}
