// The person's answer about an agent's first change on a site, given on the phone or the other browser whose passkey
// allowed that agent (0.23.0), as this browser profile takes it. The relay asks what is open and passes the answer on, and
// may have checked it: this profile decides it all the same, from what it holds itself: the device whose Allow it took,
// that device's own key, the ask as it stands, and a number it drew for this one answer. One that counts then goes the way
// of a click on the card, in the rules' turn and once (first-write.ts). The rules are device-grants.ts's, the text a
// passkey signs device-allow.ts's.
//
// The numbers are in the worker's memory alone: one that stopped has none, and the page asks for new ones.
import { writeChallenge } from './device-allow.js';
import { deviceHeld } from './device-allows.js';
import type { Devices } from './device-door.js';
import {
  ASKS_MAX,
  countAnswered,
  type DeviceAsk,
  deviceAsks,
  type NonceFor,
  Nonces,
  NUMBERS_EACH,
} from './device-grants.js';
import type { FirstWrites, WriteStanding } from './first-write.js';
import type { HeldGrant } from './grant-rules.js';
import type { DeviceRef, Operations } from './protocol.js';

/** What the answers of a device need of the background (background.ts). */
export interface DeviceWritesHost {
  devices: Devices;
  firstWrites: Pick<FirstWrites, 'deviceAnswer' | 'standing'>;
  /** The pairings the rules hold now. */
  grants(): readonly HeldGrant[];
  /** Runs a change in the rules' turn, after the ones before it. */
  inTurn<T>(change: () => Promise<T>): Promise<T>;
}

type Asked<O extends keyof Operations> = Operations[O]['request'];
type Answered<O extends keyof Operations> = Operations[O]['result'];
type Taken = Answered<'deviceWrite'>;
/** `passkey`: its answer does not hold; `late`: the number was used, is over, or was drawn for something else;
 * `changed`: no such ask of a pairing that device allowed here is open, or not any more. */
const not = (why: 'passkey' | 'late' | 'changed'): Taken => ({ taken: false, why });

/** Whether an ask's Allow was clicked on the computer, and waits for the computer's check or for the relay. */
const isWaiting = (standing: WriteStanding | undefined): boolean => standing === 'confirming' || standing === 'holding';

/** The first change on `site` of pairing `pairing`, on one device. */
interface AskOf extends DeviceRef {
  pairing: string;
  site: string;
}
const numberFor = ({ hub, credential, pairing, site }: AskOf): NonceFor => ({
  hub,
  credential,
  link: `${pairing} ${site}`,
});

export class DeviceWrites {
  private readonly host: DeviceWritesHost;
  private readonly nonces = new Nonces(ASKS_MAX * NUMBERS_EACH, NUMBERS_EACH);

  constructor(host: DeviceWritesHost) {
    this.host = host;
  }

  /** The first changes that device may answer now, each with a new number: never one of a pairing it did not allow here,
   * nor one whose Allow waits for the computer or the relay, which may be answered there this very moment. A few at a
   * time: the others come once one of these ended. In the rules' turn, so that what the relay said just
   * before, as how the computer answered, has landed. */
  open({ hub, credential }: Asked<'deviceWrites'>): Promise<Answered<'deviceWrites'>> {
    return this.host.inTurn(async () => {
      await deviceHeld(this.host.devices, { hub, credential });
      const now = Date.now();
      const writes = deviceAsks(this.host.grants(), { hub, credential }, now)
        .filter(({ grant, site }) => !isWaiting(this.host.firstWrites.standing(grant.id, site)))
        .slice(0, ASKS_MAX)
        .map(({ grant: { id: pairing }, site, until }) => ({
          pairing,
          site,
          until: new Date(until).toISOString(),
          nonce: this.nonces.give(numberFor({ hub, credential, pairing, site }), now),
        }));
      return { writes };
    });
  }

  /** The device's answer about one of them. A number is spent as this starts, whatever follows. Then, in order: the
   * device; its pairing here, live, and the ask, open; the number; and the passkey, over the text this profile builds of
   * its own keeping. Each wait may have changed any of it, so all of it is read again, the last time in the rules' turn,
   * where the answer counts. To keep the site at Read gives nothing, and takes neither a number nor a passkey. */
  async answer(request: Asked<'deviceWrite'>): Promise<Taken> {
    const { devices, firstWrites } = this.host;
    const inTime = !('keep' in request) && this.nonces.take(request.nonce, numberFor(request), Date.now());
    const device = await deviceHeld(devices, request);
    // the hub switched off, the device removed, or the ask answered on the computer or at its end meanwhile
    const mayAnswer = async (): Promise<boolean> =>
      (await devices.held(request))?.key === device.key && this.askOf(request) !== undefined;
    const counts = async (allow: boolean): Promise<Taken> =>
      (await firstWrites.deviceAnswer(request.pairing, request.site, allow, device.name, mayAnswer))
        ? { taken: true }
        : not('changed');
    const ask = this.askOf(request);
    if (ask === undefined) return not('changed');
    if ('keep' in request) return request.keep === true ? counts(false) : not('changed');
    if (!inTime) return not('late');
    const { nonce } = request;
    const write = { pairing: ask.grant.id, agent: ask.grant.agent, site: ask.site, nonce };
    const count = await countAnswered(device, request, (signing) => writeChallenge(signing, write));
    if (count === undefined) return not('passkey');
    if (!(await mayAnswer())) return not('changed');
    if (!(await devices.counted(device, count))) return not('passkey');
    return counts(true);
  }

  /** That ask, while the device may answer it. */
  private askOf(of: AskOf): DeviceAsk | undefined {
    const open = deviceAsks(this.host.grants(), of, Date.now());
    return open.find(({ grant, site }) => grant.id === of.pairing && site === of.site);
  }

  /** The relay's link closed: the numbers go, as those of an Allow do. */
  lost(): void {
    this.nonces.clear();
  }
}
