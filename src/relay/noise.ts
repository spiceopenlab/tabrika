// The channel between a device's page and this computer's relay, through a hub (0.21.0): Noise_NK_25519_AESGCM_SHA256
// (noiseprotocol.org, revision 34). The device starts and knows the relay's key from the link it opened; the relay
// answers with that key, so nobody else can, the hub that passes the frames included. The device shows no key here: who
// it is comes after, inside. Each frame is one Noise message. One module for Node and the page: WebCrypto alone, and
// nothing of `node:`.
import { type Bytes, joined } from '../../extension/src/bytes.ts';

const NAME = 'Noise_NK_25519_AESGCM_SHA256';
const KEY_BYTES = 32;
const TAG_BYTES = 16;
/** The longest Noise message, the standard's own. */
export const MESSAGE_MAX = 65_535;
const EMPTY = new Uint8Array(0);
const CURVE = { name: 'X25519' } as const;
const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const;

/** What a private X25519 key's PKCS #8 form starts with (RFC 8410): its 32 bytes follow. */
const PKCS8 = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
]);

type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** An X25519 key pair, its two halves as 32 raw bytes. */
export interface KeyPair {
  key: Bytes;
  secret: Bytes;
}

/** What only a test gives, to follow a published example: this side's one-use key and what its message carries. */
export interface Fixed {
  once?: KeyPair;
  carries?: Uint8Array;
}

/** Why a channel stopped: said to nobody but the code that holds it. */
export class ChannelError extends Error {}

const digest = async (...parts: readonly Uint8Array[]): Promise<Bytes> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', joined(...parts)));

async function hmac(key: Uint8Array, ...parts: readonly Uint8Array[]): Promise<Bytes> {
  const signing = await crypto.subtle.importKey('raw', joined(key), HMAC, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', signing, joined(...parts)));
}

/** Noise's HKDF, with two results. */
async function twoKeys(chain: Uint8Array, material: Uint8Array): Promise<[Bytes, Bytes]> {
  const mixed = await hmac(chain, material);
  const first = await hmac(mixed, Uint8Array.of(1));
  return [first, await hmac(mixed, first, Uint8Array.of(2))];
}

/** A new X25519 key pair: a relay's own for one hub, or one side's for one channel. */
export async function newKeyPair(): Promise<KeyPair> {
  const made = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  if (!('privateKey' in made)) throw new ChannelError('no key pair');
  const secret = new Uint8Array(await crypto.subtle.exportKey('pkcs8', made.privateKey));
  if (secret.length !== PKCS8.length + KEY_BYTES) throw new ChannelError('a private key of another form');
  return {
    key: new Uint8Array(await crypto.subtle.exportKey('raw', made.publicKey)),
    secret: secret.slice(PKCS8.length),
  };
}

/** The secret two keys share. A key that would make it nothing at all (a point of small order) is refused. */
async function shared(own: KeyPair, other: Uint8Array): Promise<Bytes> {
  const secret = await crypto.subtle.importKey('pkcs8', joined(PKCS8, own.secret), CURVE, false, ['deriveBits']);
  const key = await crypto.subtle.importKey('raw', joined(other), CURVE, true, []);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: key }, secret, 256));
  if (bits.every((byte) => byte === 0)) throw new ChannelError('a key that shares nothing');
  return bits;
}

/** One direction's key, and how many messages it carried. */
class Cipher {
  #used = 0;
  readonly #key: Promise<Key>;

  constructor(key: Uint8Array) {
    this.#key = crypto.subtle.importKey('raw', joined(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    this.#key.catch(() => undefined); // a failure is met where the key is used
  }

  /** AES-GCM as Noise names it: 4 bytes of 0, then the count, big-endian. */
  #next(also: Uint8Array): { name: string; iv: Bytes; additionalData: Bytes } {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, BigInt(this.#used));
    this.#used += 1;
    return { name: 'AES-GCM', iv, additionalData: joined(also) };
  }

  async seal(plain: Uint8Array, also: Uint8Array = EMPTY): Promise<Bytes> {
    const how = this.#next(also);
    return new Uint8Array(await crypto.subtle.encrypt(how, await this.#key, joined(plain)));
  }

  async open(sealed: Uint8Array, also: Uint8Array = EMPTY): Promise<Bytes> {
    const how = this.#next(also);
    return new Uint8Array(await crypto.subtle.decrypt(how, await this.#key, joined(sealed)));
  }
}

/** The two sides' shared state while they shake hands: Noise's SymmetricState. */
class Handshake {
  #chain: Bytes;
  #cipher: Cipher | undefined;
  hash: Bytes;

  private constructor(start: Bytes) {
    this.#chain = start;
    this.hash = start;
  }

  /** The state both sides start from: the name, what they agreed on before, and the relay's key. */
  static async of(prologue: Uint8Array, relay: Uint8Array): Promise<Handshake> {
    const start = new Uint8Array(KEY_BYTES);
    start.set(new TextEncoder().encode(NAME));
    const state = new Handshake(start);
    await state.mix(prologue);
    await state.mix(relay);
    return state;
  }

  async mix(data: Uint8Array): Promise<void> {
    this.hash = await digest(this.hash, data);
  }

  async mixKey(material: Uint8Array): Promise<void> {
    const [chain, key] = await twoKeys(this.#chain, material);
    this.#chain = chain;
    this.#cipher = new Cipher(key);
  }

  #keyed(): Cipher {
    if (this.#cipher === undefined) throw new ChannelError('no key yet');
    return this.#cipher;
  }

  async seal(plain: Uint8Array): Promise<Bytes> {
    const sealed = await this.#keyed().seal(plain, this.hash);
    await this.mix(sealed);
    return sealed;
  }

  async open(sealed: Uint8Array): Promise<Bytes> {
    const plain = await this.#keyed().open(sealed, this.hash);
    await this.mix(sealed);
    return plain;
  }

  /** The two directions' keys: the device's to the relay first. */
  async split(): Promise<[Cipher, Cipher]> {
    const [first, second] = await twoKeys(this.#chain, EMPTY);
    return [new Cipher(first), new Cipher(second)];
  }
}

/** An open channel. What is sealed goes out in the order it was asked, and frames are opened in the order they came: one
 * that was changed, sent twice, lost or put in another place fails, and from then on nothing is sealed or opened. */
export class Channel {
  /** What only the two ends of this channel share a value of: the handshake's hash, 32 bytes. It is no secret. */
  readonly h: Bytes;
  readonly #out: Cipher;
  readonly #in: Cipher;
  #sealing: Promise<unknown> = Promise.resolve();
  #opening: Promise<unknown> = Promise.resolve();
  #over = false;

  constructor(h: Bytes, out: Cipher, into: Cipher) {
    this.h = h;
    this.#out = out;
    this.#in = into;
  }

  async #step(work: () => Promise<Bytes>): Promise<Bytes> {
    if (this.#over) throw new ChannelError('this channel is over');
    try {
      return await work();
    } catch (cause) {
      this.#over = true;
      throw new ChannelError('this channel is over', { cause });
    }
  }

  seal(plain: Uint8Array): Promise<Bytes> {
    const copy = joined(plain); // what was asked, whatever its owner does with it while it waits its turn
    const sealed = this.#sealing.then(() =>
      this.#step(async () => {
        if (copy.length + TAG_BYTES > MESSAGE_MAX) throw new ChannelError('too long');
        return this.#out.seal(copy);
      }),
    );
    this.#sealing = sealed.catch(() => undefined);
    return sealed;
  }

  open(frame: Uint8Array): Promise<Bytes> {
    const copy = joined(frame);
    const opened = this.#opening.then(() =>
      this.#step(async () => {
        if (copy.length < TAG_BYTES || copy.length > MESSAGE_MAX) throw new ChannelError('not a message');
        return this.#in.open(copy);
      }),
    );
    this.#opening = opened.catch(() => undefined);
    return opened;
  }
}

/** Any failure of a handshake, as one error that says nothing of which step failed. */
async function shaken<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw new ChannelError('no channel', { cause });
  }
}

/** Splits a handshake message into the other side's one-use key and what it sealed. */
function read(message: Uint8Array): [Bytes, Bytes] {
  if (message.length < KEY_BYTES + TAG_BYTES || message.length > MESSAGE_MAX) throw new ChannelError('not a message');
  return [joined(message.subarray(0, KEY_BYTES)), joined(message.subarray(KEY_BYTES))];
}

/** Outside the tests a handshake message carries nothing: one that does is refused. */
function nothing(carried: Uint8Array, fixed: Fixed): void {
  if (carried.length > 0 && fixed.carries === undefined) throw new ChannelError('a message that carries something');
}

/** The device's side, which starts: its first message, and what makes the channel of the relay's answer. */
export function startChannel(
  prologue: Uint8Array,
  relay: Uint8Array,
  fixed: Fixed = {},
): Promise<{ message: Bytes; finish: (answer: Uint8Array) => Promise<Channel> }> {
  return shaken(async () => {
    const state = await Handshake.of(prologue, relay);
    const once = fixed.once ?? (await newKeyPair());
    await state.mix(once.key);
    await state.mixKey(await shared(once, relay));
    const message = joined(once.key, await state.seal(fixed.carries ?? EMPTY));
    const finish = (answer: Uint8Array): Promise<Channel> =>
      shaken(async () => {
        const [key, sealed] = read(answer);
        await state.mix(key);
        await state.mixKey(await shared(once, key));
        nothing(await state.open(sealed), fixed);
        const [out, into] = await state.split();
        return new Channel(state.hash, out, into);
      });
    return { message, finish };
  });
}

/** The relay's side, which answers a device's first message with its own key for that hub. */
export function answerChannel(
  prologue: Uint8Array,
  own: KeyPair,
  first: Uint8Array,
  fixed: Fixed = {},
): Promise<{ message: Bytes; channel: Channel }> {
  return shaken(async () => {
    const state = await Handshake.of(prologue, own.key);
    const [key, sealed] = read(first);
    await state.mix(key);
    await state.mixKey(await shared(own, key));
    nothing(await state.open(sealed), fixed);
    const once = fixed.once ?? (await newKeyPair());
    await state.mix(once.key);
    await state.mixKey(await shared(once, key));
    const message = joined(once.key, await state.seal(fixed.carries ?? EMPTY));
    const [into, out] = await state.split();
    return { message, channel: new Channel(state.hash, out, into) };
  });
}

/** What both sides agree on before a channel of a computer's room on a hub. */
export const homePrologue = (host: string, room: string): Bytes =>
  joined(new TextEncoder().encode(`tabrika-home/1\n${host}\n${room}`));
