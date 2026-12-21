// Who signed in to this hub by email (0.21.0). Cloudflare Access asks for the email and signs a token that names it; the
// Worker checks that token itself, here, and reads the email in it alone. So a request that never met Access (another
// address of the same Worker, a route its owner forgot to cover) opens nothing, whatever its headers say. WebCrypto
// alone, no Workers import and no dependency: the fetch of the team's keys and the clock are passed in, so
// `node --test` runs every rule. What a token holds follows Cloudflare's pages "Application token" and "Validate JWTs".

/** The Worker's two settings for devices, as its owner typed them. Neither is a secret. */
export interface AccessVars {
  /** The team's domain, `<team>.cloudflareaccess.com`. */
  ACCESS_TEAM?: string;
  /** The Application Audience (AUD) tag of the hub's own application in Access. */
  ACCESS_AUD?: string;
}

/** The two settings, read: devices may sign in. */
export interface Access {
  team: string;
  audience: string;
}

/** A person who signed in: their email, trimmed and in lower case, and until when their sign-in holds, in ms. */
export interface SignedIn {
  email: string;
  until: number;
}

/** Why a token does not hold. For the tests and whoever reads the code: no answer of the hub carries it. */
export interface NotSignedIn {
  why: string;
}

/** The two parts of `fetch` this file uses. A redirect is never followed: the keys come from the team's domain or not at
 * all. */
export type KeyFetch = (url: string, init: { redirect: 'manual'; signal: AbortSignal }) => Promise<Response>;

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const TEAM = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const AUDIENCE = /^[A-Za-z0-9_-]{16,256}$/;
const TOKEN = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
/** One address, and no list of them: no space, comma, bracket, quote or control character on either side of its one @. */
const EMAIL = /^[^\s\p{C}@,;:<>()[\]\\"]+@[^\s\p{C}@,;:<>()[\]\\"]+$/u;
/** An RSA key's modulus of 2048 bits or more, base64url. */
const MODULUS = /^[A-Za-z0-9_-]{342,1366}$/;

const HEADER = 'cf-access-jwt-assertion';
const COOKIE = 'CF_Authorization=';
/** The longest token read. Access keeps its own small enough for a cookie. */
const TOKEN_MAX = 8192;
const EMAIL_MAX = 254;
/** How far ahead of this clock a token's start may be. */
const AHEAD_MS = 60_000;

const KEYS_KEPT_MS = 60 * 60_000;
/** The keys are read again for a key nobody knows at most this often. */
const KEYS_AGAIN_MS = 60_000;
/** After a failed read, no other for this long. */
const KEYS_FAILED_MS = 10_000;
const KEYS_WAIT_MS = 5_000;
/** The most keys of a team read: Access lists its current one and the one before. */
const KEYS_MAX = 16;

const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;

/** The hub's settings for devices: `none` when one is missing, `wrong` when one cannot be what it should. */
export function accessOf({ ACCESS_TEAM: team, ACCESS_AUD: audience }: AccessVars): Access | 'none' | 'wrong' {
  if (!team || !audience) return 'none';
  return TEAM.test(team) && AUDIENCE.test(audience) ? { team, audience } : 'wrong';
}

function fields(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function bytesOf(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

/** The object a part of a token holds; one that holds no JSON throws. */
const partOf = (text: string): Record<string, unknown> =>
  fields(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytesOf(text))));

/** A team's keys in Access: read when first needed, kept an hour, and read again for a key nobody knows, as after Access
 * changed its own. Two requests never wait on one read: a Worker may not wait on what another request started. */
export class TeamKeys {
  readonly team: string;
  private readonly fetch: KeyFetch;
  private readonly now: () => number;
  private keys = new Map<string, Key>();
  private readAt = Number.NEGATIVE_INFINITY;
  private askedAt = Number.NEGATIVE_INFINITY;
  private failedAt = Number.NEGATIVE_INFINITY;

  constructor(team: string, fetch: KeyFetch, now: () => number) {
    this.team = team;
    this.fetch = fetch;
    this.now = now;
  }

  /** Whether the team's keys are known, read within the hour or just now. */
  async ready(): Promise<boolean> {
    if (this.now() - this.readAt < KEYS_KEPT_MS) return true;
    return this.now() - this.failedAt >= KEYS_FAILED_MS && this.read();
  }

  async find(kid: string): Promise<Key | undefined> {
    if (!(await this.ready())) return undefined;
    if (!this.keys.has(kid) && this.now() - this.askedAt >= KEYS_AGAIN_MS) await this.read();
    return this.keys.get(kid);
  }

  private async read(): Promise<boolean> {
    this.askedAt = this.now();
    try {
      const answer = await this.fetch(`https://${this.team}/cdn-cgi/access/certs`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(KEYS_WAIT_MS),
      });
      if (answer.status !== 200) throw new Error('no keys there');
      const keys = await keysIn(await answer.json());
      if (keys.size === 0) throw new Error('no key of use');
      this.keys = keys;
      this.readAt = this.now();
      return true;
    } catch {
      this.failedAt = this.now();
      return false;
    }
  }
}

/** The RSA keys of a team's list, by their ids; any other is left out. */
async function keysIn(list: unknown): Promise<Map<string, Key>> {
  const found = new Map<string, Key>();
  const { keys } = fields(list);
  if (!Array.isArray(keys)) return found;
  for (const each of keys.slice(0, KEYS_MAX)) {
    const { kid, kty, alg = 'RS256', use = 'sig', n, e } = fields(each);
    if (kty !== 'RSA' || alg !== 'RS256' || use !== 'sig') continue;
    if (typeof kid !== 'string' || typeof n !== 'string' || typeof e !== 'string' || !MODULUS.test(n)) continue;
    try {
      const key = { kty: 'RSA', alg: 'RS256', n, e, ext: true };
      found.set(kid, await crypto.subtle.importKey('jwk', key, RSA, false, ['verify']));
    } catch {
      // a key this runtime cannot read is one no token is checked with
    }
  }
  return found;
}

/** A request's token. A header that is there is the only one read, whatever it holds; without it, the one cookie Access
 * leaves in the browser. Two cookies of that name are none: another site of the same domain could have set one. */
function tokenOf(headers: Headers): string | undefined {
  if (headers.has(HEADER)) return headers.get(HEADER) ?? '';
  const cookies = (headers.get('cookie') ?? '').split(';').map((each) => each.trim());
  const [token, ...more] = cookies.filter((each) => each.startsWith(COOKIE));
  return more.length > 0 ? undefined : token?.slice(COOKIE.length);
}

/** Whether a time a token holds (in seconds) is at most a minute ahead; one it leaves out is. */
const begun = (time: unknown, now: number): boolean =>
  time === undefined || (typeof time === 'number' && time * 1000 <= now + AHEAD_MS);

/** The email a request signed in with, or why it did not. The signature is checked last, since only then may the team's
 * keys have to be read: nothing the token says is used before it holds. */
export async function signedIn(
  headers: Headers,
  { team, audience }: Access,
  keys: TeamKeys,
  now: number,
): Promise<SignedIn | NotSignedIn> {
  const token = tokenOf(headers);
  if (token === undefined) return { why: 'no token' };
  const [, head, claims, signature] = (token.length <= TOKEN_MAX && TOKEN.exec(token)) || [];
  if (head === undefined || claims === undefined || signature === undefined) return { why: 'not a signed token' };
  try {
    const { alg, kid, crit } = partOf(head);
    if (alg !== 'RS256') return { why: 'another kind of signature' };
    if (typeof kid !== 'string' || crit !== undefined) return { why: 'no key named' };
    const { iss, aud, exp, nbf, iat, email } = partOf(claims);
    if (iss !== `https://${team}`) return { why: 'another team' };
    if (aud !== audience && !(Array.isArray(aud) && aud.includes(audience))) return { why: 'another application' };
    if (typeof exp !== 'number' || !(exp * 1000 > now)) return { why: 'over' };
    if (!begun(nbf, now) || !begun(iat, now)) return { why: 'not begun' };
    const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (address.length > EMAIL_MAX || !EMAIL.test(address)) return { why: 'no one email' };
    const key = await keys.find(kid);
    if (key === undefined) return { why: 'a key this team does not have' };
    const signed = new TextEncoder().encode(`${head}.${claims}`);
    if (!(await crypto.subtle.verify(RSA.name, key, bytesOf(signature), signed))) return { why: 'not signed by it' };
    return { email: address, until: exp * 1000 };
  } catch {
    return { why: 'not read' };
  }
}
