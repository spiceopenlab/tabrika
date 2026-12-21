// The part of a browser's extension that asks before an agent's first change on a site, and takes the answer of the device
// that allowed that agent (0.23.0), as the tests of the relay play it (device-side.ts): it checks each answer with the same
// modules as the real one, from its own keeping, and a test may break any of its rules.
import { NONCE_MS, newNonce, writeChallenge } from '../extension/src/device-allow.ts';
import type { DeviceFacts } from '../extension/src/device-knock.ts';
import type { Operations } from '../extension/src/protocol.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import type { WriteEnd } from '../src/relay/allow-state.ts';
import type { Home } from '../src/relay/devices.ts';
import type { FakeExtension } from './helpers.ts';

export const CRM = 'crm.example.com';
/** How long an ask waits for the person. */
export const ASK_MS = 5 * 60_000;

type Asked = Operations['deviceWrite']['request'];
type Refused = Extract<Operations['deviceWrite']['result'], { taken: false }>['why'];

interface Ask {
  pairing: string;
  site: string;
  agent: string;
  ends: number;
  /** Its Allow was clicked on the computer, and waits for the computer's check. */
  clicked: boolean;
}

/** What it needs of the browser it is a part of (device-side.ts). */
export interface ChangesHost {
  extension(): FakeExtension;
  /** The hub's room, as this browser keeps it. */
  home(): Home;
  /** The device whose passkey allowed a pairing there. */
  allowedBy(pairing: string): string | undefined;
  now(): number;
}

export class Changes {
  /** The answers of a device it took. */
  readonly took: Asked[] = [];
  /** What it answers one, whatever that says. */
  says: Refused | undefined;
  /** What it says waits, whatever does: as an extension that is wrong, or older by one answer. */
  lists: (() => unknown) | undefined;
  /** Takes the answer of any device, and tells each of every ask. */
  forAll = false;
  /** Takes an answer, and never says how the ask ended. */
  quiet = false;
  private readonly host: ChangesHost;
  private readonly asks = new Map<string, Ask>();
  private readonly numbers = new Map<string, { of: string; at: number }>();

  constructor(host: ChangesHost) {
    this.host = host;
  }

  /** An agent's first change is stopped, and the person is asked. */
  ask(pairing: string, { site = CRM, agent = 'research-bot' } = {}): void {
    const ask = { pairing, site, agent, ends: this.host.now() + ASK_MS, clicked: false };
    this.asks.set(`${pairing} ${site}`, ask);
    this.host.extension().send({ event: 'firstWriteAsk', pairing, site });
  }

  /** The person clicks Allow on the computer's card. */
  click(pairing: string, site = CRM): void {
    const ask = this.asks.get(`${pairing} ${site}`);
    if (ask !== undefined) ask.clicked = true;
    this.host.extension().send({ event: 'firstWriteConfirm', pairing, site });
  }

  /** The computer did not confirm it: the ask waits again. */
  waitsAgain(pairing: string, site = CRM): void {
    const ask = this.asks.get(`${pairing} ${site}`);
    if (ask !== undefined) ask.clicked = false;
  }

  /** The ask ended there: its rules lifted the site, or not. `by`: whose answer that was. */
  end(pairing: string, end: WriteEnd, site = CRM, by: 'computer' | 'device' = 'computer'): void {
    this.asks.delete(`${pairing} ${site}`);
    const why = end === 'allowed' ? {} : { reason: end === 'kept' ? ('refused' as const) : ('no answer' as const) };
    const from = by === 'device' ? { device: true as const } : {};
    this.host.extension().send({ event: 'firstWriteAnswer', pairing, site, allow: end === 'allowed', ...why, ...from });
  }

  waits(pairing: string, site = CRM): boolean {
    return this.asks.has(`${pairing} ${site}`);
  }

  /** What was in its worker's memory alone. */
  forget(): void {
    this.numbers.clear();
  }

  list({ credential }: Operations['deviceWrites']['request']): unknown {
    if (this.lists !== undefined) return this.lists();
    const writes = [...this.asks.values()]
      .filter(({ pairing, ends, clicked }) => !clicked && ends > this.host.now() && this.may(pairing, credential))
      .map(({ pairing, site, ends }) => {
        const nonce = newNonce();
        this.numbers.set(nonce, { of: `${credential} ${pairing} ${site}`, at: this.host.now() });
        return { pairing, site, until: new Date(ends).toISOString(), nonce };
      });
    return { writes };
  }

  async answer(request: Asked, device: DeviceFacts): Promise<unknown> {
    const why = this.says ?? (await this.refuses(request, device));
    if (why !== undefined) return { taken: false, why };
    this.took.push(request);
    if (this.quiet) this.asks.delete(`${request.pairing} ${request.site}`);
    else this.end(request.pairing, 'keep' in request ? 'kept' : 'allowed', request.site, 'device');
    return { taken: true };
  }

  private may(pairing: string, credential: string): boolean {
    return this.forAll || this.host.allowedBy(pairing) === credential;
  }

  private async refuses(request: Asked, { alg, key }: DeviceFacts): Promise<Refused | undefined> {
    const { pairing, site, credential } = request;
    const ask = this.asks.get(`${pairing} ${site}`);
    const drawn = 'nonce' in request ? this.numbers.get(request.nonce) : undefined;
    if ('nonce' in request) this.numbers.delete(request.nonce);
    if (ask === undefined || !this.may(pairing, credential)) return 'changed';
    if ('keep' in request) return undefined;
    if (drawn?.of !== `${credential} ${pairing} ${site}` || this.host.now() - drawn.at >= NONCE_MS) return 'late';
    const { host, room, key: relay } = this.host.home();
    const { h, nonce, assertion } = request;
    const signing = { host, room, key: relay, h, credential };
    const challenge = await writeChallenge(signing, { pairing, agent: ask.agent, site, nonce });
    return (await assertionHolds({ alg, key, count: 0 }, host, challenge, assertion)) === undefined
      ? 'passkey'
      : undefined;
  }
}
