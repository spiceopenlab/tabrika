// One invite that adds a phone or another browser to a hub (0.21.0): its secret, the devices that asked with it, the
// codes the person typed, and when it ends and why. It lives in the background's memory alone (device-door.ts) and gives
// its secret nowhere but in its link. No browser call here, and the clock and the random bytes are passed in, so the
// tests run every rule in Node. What a device proves is device-knock.ts's.
import { type Bytes, toBase64url } from './bytes.ts';
import {
  type DeviceFacts,
  deviceCode,
  helloHolds,
  INVITE_MS,
  type Invite,
  inviteLink,
  KNOCKS,
  knockHolds,
  PASSKEYS,
  WRONG_CODES,
} from './device-knock.ts';
import { goodEmail, isRelayKey, isRoom, partsOf } from './devices.ts';
import { typedCode } from './pairing.ts';
import type { Hub } from './protocol.ts';

/** Why an invite ended: its time passed; too many wrong codes; too many devices; the person stopped it; its hub was
 * switched off here, or is not saved any more; Tabrika's program on this computer went away, before the device was
 * saved or as it was being added (`unsure`: its next list says whether it is); the device was added; or the relay ended
 * it, `why` in one sentence. */
export type InviteEnd =
  'late' | 'tries' | 'devices' | 'stopped' | 'off' | 'gone' | 'away' | 'unsure' | 'added' | { why: string };

/** A device that asked to be added and waits for its code to be typed. `knock` is the relay's id of the ask; `email`
 * signed in on the hub; `facts` is what the invite's own proof covers. */
export interface Waiting {
  knock: string;
  email: string;
  code: string;
  facts: DeviceFacts;
}

/** The clock, and 16 random bytes: a secret, or a code's salt. */
export interface InviteMeans {
  now(): number;
  draw(): Bytes;
}

const isKnockId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
const NOT_TAKEN = { taken: false } as const;

/** What a code the person typed did: it is not one yet (`partial`), none of the devices shows it (`wrong`), the invite is
 * over, or the device that shows it. */
export type Typed = 'partial' | 'wrong' | 'over' | Waiting;

export class DeviceInvite {
  readonly hub: Hub;
  /** When it ends, in ms since the epoch. */
  readonly until: number;
  private readonly means: InviteMeans;
  /** The invite, its secret in it; none once it is over. */
  private invite: Invite | undefined;
  private end: InviteEnd | undefined;
  /** The devices that wait, by passkey: one that asks again takes the place of its earlier ask. */
  private readonly waiting = new Map<string, Waiting>();
  /** The channels and the relay's ids of the asks taken so far: none counts twice. */
  private readonly channels = new Set<string>();
  private readonly ids = new Set<string>();
  private wrong = 0;
  /** The device whose code the person typed last. */
  private matched: Waiting | undefined;

  constructor(hub: Hub, { room, key }: { room: string; key: string }, until: number, means: InviteMeans) {
    this.hub = hub;
    this.until = until;
    this.means = means;
    this.invite = { host: hub.host, room, key, secret: means.draw() };
  }

  /** Why it ended; undefined while it stands. It ends by itself once its time passed. */
  get over(): InviteEnd | undefined {
    if (this.end === undefined && this.means.now() >= this.until) this.finish('late');
    return this.end;
  }

  /** Ends it: its secret and every device that waited are forgotten. The first end is the one that counts. */
  finish(why: InviteEnd): void {
    this.end ??= why;
    this.invite = undefined;
    this.matched = undefined;
    this.waiting.clear();
  }

  /** The invite while it stands, for the checks that need its secret. */
  private open(): Invite | undefined {
    return this.over === undefined ? this.invite : undefined;
  }

  /** What the page shows of it while it stands: its link, how many devices wait, the codes the person may still get
   * wrong, and the one device to look at: the only one, or the one whose code was typed. */
  shown():
    | { link: string; waiting: number; triesLeft: number; device?: { knock: string; name: string; email: string } }
    | undefined {
    const invite = this.open();
    if (invite === undefined) return undefined;
    const [first, ...more] = this.waiting.values();
    const device = this.matched ?? (more.length === 0 ? first : undefined);
    return {
      link: inviteLink(invite, this.hub.name),
      waiting: this.waiting.size,
      triesLeft: WRONG_CODES - this.wrong,
      ...(device === undefined
        ? {}
        : { device: { knock: device.knock, name: device.facts.name, email: device.email } }),
    };
  }

  /** What is kept of the invite with a device added by it: the room and the relay's key it was made with here. */
  place(): { host: string; room: string; relayKey: string } | undefined {
    const invite = this.open();
    return invite === undefined ? undefined : { host: invite.host, room: invite.room, relayKey: invite.key };
  }

  /** A device opened a channel and says it holds the invite. */
  async hello(said: unknown): Promise<boolean> {
    const invite = this.open();
    const { h, proof } = partsOf(said);
    // the invite may end while the proof is checked
    return invite !== undefined && (await helloHolds(invite, h, proof)) && this.open() !== undefined;
  }

  /** A device asks to be added. It is taken once every rule of it holds, `known` saying whether that hub has its passkey
   * or its key already; anything else is refused and counts for nothing. One passkey or one ask too many ends the
   * invite. The salt of its code is drawn here, after it asked. */
  async knock(
    said: unknown,
    known: (credential: string, key: string) => boolean,
  ): Promise<{ taken: false } | { taken: true; salt: string }> {
    const invite = this.open();
    const { knock, email, h, name, credential, alg, key, shared, proof } = partsOf(said);
    if (invite === undefined || !isKnockId(knock) || !goodEmail(email) || typeof h !== 'string') return NOT_TAKEN;
    const facts = { name, credential, alg, key, shared } as DeviceFacts; // knockHolds checks the kind of each
    if (!(await knockHolds(invite, h, facts, proof))) return NOT_TAKEN;
    for (;;) {
      const salt = toBase64url(this.means.draw());
      const code = await deviceCode(h, salt);
      // from here on nothing waits: what is checked is what is taken
      if (this.open() === undefined || this.channels.has(h) || this.ids.has(knock)) return NOT_TAKEN;
      if (known(facts.credential, facts.key)) return NOT_TAKEN;
      const again = this.waiting.has(facts.credential);
      if (this.channels.size >= KNOCKS || (!again && this.waiting.size >= PASSKEYS)) {
        this.finish('devices');
        return NOT_TAKEN;
      }
      const others = [...this.waiting.values()].filter((each) => each.facts.credential !== facts.credential);
      if (others.some((each) => each.code === code)) continue;
      this.channels.add(h);
      this.ids.add(knock);
      if (this.matched?.facts.credential === facts.credential) this.matched = undefined;
      this.waiting.set(facts.credential, { knock, email, code, facts });
      return { taken: true, salt };
    }
  }

  /** The person typed a code. One no device shows is a wrong one, and the third ends the invite. */
  type(text: string): Typed {
    if (this.over !== undefined) return 'over';
    const typed = typedCode(text);
    if (typed === undefined) return 'partial';
    this.matched = [...this.waiting.values()].find(({ code }) => code === typed);
    if (this.matched !== undefined) return this.matched;
    this.wrong += 1;
    if (this.wrong >= WRONG_CODES) this.finish('tries');
    return 'wrong';
  }
}

/** The invite of a window the relay opened, `given` being what it answered; undefined when that is not what an invite is
 * made of. It never stands longer than five minutes from now, whatever the relay says. */
export function openInvite(hub: Hub, given: unknown, means: InviteMeans): DeviceInvite | undefined {
  const { room, key, until } = partsOf(given);
  const now = means.now();
  const end = typeof until === 'string' ? Math.min(Date.parse(until), now + INVITE_MS) : Number.NaN;
  if (!isRoom(room) || !isRelayKey(key) || !(end > now)) return undefined;
  return new DeviceInvite(hub, { room, key }, end, means);
}
