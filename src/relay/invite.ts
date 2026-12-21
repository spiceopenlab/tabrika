// One open invite (0.21.0): the window of 5 minutes in which devices may ask one browser profile to add them to a hub.
// It holds their connections (home-room.ts) and the knocks that profile's extension took, and it bounds both: a device
// that does not hold the invite is refused by the extension, never by the relay's own judgement, and enough refusals end
// the window. The invite's secret is the extension's: the relay never holds it. relay-devices.ts opens and ends it.
import { fromBase64url } from '../../extension/src/bytes.ts';
import { INVITE_MS, KNOCKS } from '../../extension/src/device-knock.ts';
import type { DeviceKnock, Operations } from '../../extension/src/protocol.ts';
import type { Browser } from './browser.ts';
import type { OverWhy } from './device-talk.ts';
import type { Home } from './devices.ts';
import { ago, DeviceConnection, HELLO_MS, type HomeRoom, type Knock, type VisitHooks } from './home-room.ts';
import { randomId } from './remote.ts';

/** How many devices may be connected before their hello, and how many after it. */
export const AT_ONCE = 3;
/** The hellos and knocks refused in one invite: at this many it ends. */
export const REFUSALS = 20;

const SALT_BYTES = 16;

/** What a window needs of the relay's devices (relay-devices.ts). */
export interface InviteHost {
  now(): number;
  /** Whether a device kept on this hub already has that passkey. */
  known(knock: Knock): boolean;
  /** A device says it was added already (0.22.0): what takes its connection from this window, if anything does. */
  here(connection: DeviceConnection): VisitHooks | undefined;
  /** `REFUSALS` were refused. */
  flooded(): void;
}

export class InviteWindow {
  /** The hub's id and address, and the one browser that may save a device of this invite. */
  readonly hub: string;
  readonly address: string;
  readonly browser: Browser;
  readonly room: HomeRoom;
  /** What the invite's link needs beside the extension's own secret, and when it ends, as every message says it. */
  readonly invite: { room: string; key: string; until: string };
  /** The device this browser is saving, and since when; one at a time. */
  saving: { credential: string; at: number } | undefined;
  private readonly home: Home;
  private readonly host: InviteHost;
  private readonly openedAt: number;
  private readonly connections = new Map<string, DeviceConnection>();
  /** Those whose hello was taken. */
  private readonly greeted = new Set<DeviceConnection>();
  /** The knocks the extension took, by the relay's own id of each. */
  private readonly knocks = new Map<string, { knock: DeviceKnock; connection: DeviceConnection }>();
  private refused = 0;
  private over = false;

  constructor(home: Home, room: HomeRoom, browser: Browser, host: InviteHost) {
    this.hub = home.hub;
    this.address = home.host;
    this.home = home;
    this.room = room;
    this.browser = browser;
    this.host = host;
    this.openedAt = host.now();
    this.invite = { room: home.room, key: home.key, until: new Date(this.openedAt + INVITE_MS).toISOString() };
  }

  /** Whether its time is over. */
  get late(): boolean {
    return ago(this.host.now(), this.openedAt) >= INVITE_MS;
  }

  /** Whether it still takes what a device says: not once it ended, ran out, or while a device is being saved. */
  private get taking(): boolean {
    return !this.over && !this.late && this.saving === undefined;
  }

  /** A knock the extension took, as it was passed on. */
  knockOf(id: string): DeviceKnock | undefined {
    return this.knocks.get(id)?.knock;
  }

  /** Takes a device's connection, unless too many wait already; whether it did. */
  take(id: string, email: string): boolean {
    if (!this.taking || this.connections.has(id) || this.connections.size - this.greeted.size >= AT_ONCE) return false;
    const connection: DeviceConnection = new DeviceConnection(
      id,
      email,
      {
        hello: (h, proof) => this.hello(connection, h, proof),
        knock: (h, knock) => this.knock(connection, h, knock),
        here: () => {
          const visit = this.host.here(connection);
          if (visit !== undefined) this.connections.delete(id);
          return visit;
        },
        refused: () => this.refuse(),
        closed: () => {
          this.connections.delete(id);
          this.greeted.delete(connection);
        },
      },
      () => this.host.now(),
    );
    this.connections.set(id, connection);
    const [key, secret] = [fromBase64url(this.home.key), fromBase64url(this.home.secret)];
    if (key === undefined || secret === undefined) connection.close();
    else void connection.join(this.address, this.room, { key, secret });
    return true;
  }

  /** Closes the connections that took too long. */
  sweep(): void {
    for (const connection of [...this.connections.values()]) connection.sweep();
  }

  /** Ends it: each device that said hello hears why, the one of the passkey `added` that it was added; settles once every
   * connection is closed. */
  async end(why: OverWhy, added?: string): Promise<void> {
    this.over = true;
    const open = [...this.connections.values()];
    const mine = [...this.knocks.values()].find(({ knock }) => knock.credential === added)?.connection;
    this.knocks.clear();
    for (const connection of open) void connection.finish(connection === mine ? { t: 'added' } : { t: 'over', why });
    await Promise.all(open.map(({ ended }) => ended));
  }

  private refuse(): void {
    if (this.over || this.saving !== undefined) return;
    this.refused += 1;
    if (this.refused >= REFUSALS) this.host.flooded();
  }

  /** A device says it holds the invite: the extension that made it says whether it does. */
  private async hello(connection: DeviceConnection, h: string, proof: string): Promise<string | undefined> {
    if (!this.taking || this.greeted.size >= AT_ONCE) return undefined;
    const answer = await this.ask('deviceHello', { hub: this.hub, hello: { h, proof } });
    // read again: others may have said hello, or the window ended, while the extension answered
    if (answer.taken !== true || !this.taking || !connection.open || this.greeted.size >= AT_ONCE) return undefined;
    this.greeted.add(connection);
    return this.invite.until;
  }

  /** A device asks to be added: passed on with the email of its sign-in and an id of the relay's own. */
  private async knock(connection: DeviceConnection, h: string, asked: Knock): Promise<string | undefined> {
    if (!this.taking || this.host.known(asked)) return undefined;
    const { name, credential, alg, key, shared, proof } = asked;
    const id = randomId();
    const { email } = connection;
    const knock: DeviceKnock = { knock: id, email, h, name, credential, alg, key, shared, proof };
    const answer = await this.ask('deviceKnock', { hub: this.hub, knock });
    const { salt } = answer;
    if (answer.taken !== true || typeof salt !== 'string' || fromBase64url(salt)?.length !== SALT_BYTES)
      return undefined;
    if (!this.taking || !connection.open) return undefined;
    // a passkey that asks again takes the place of its earlier ask
    for (const [old, each] of this.knocks) {
      if (each.knock.credential !== credential) continue;
      this.knocks.delete(old);
      each.connection.close();
    }
    if (this.knocks.size >= KNOCKS) return undefined;
    this.knocks.set(id, { knock, connection });
    return salt;
  }

  /** What the extension that opened the invite answers, and nothing when it does not in time. */
  private async ask<O extends 'deviceHello' | 'deviceKnock'>(
    op: O,
    args: Operations[O]['request'],
  ): Promise<Record<string, unknown>> {
    const answer: unknown = await this.browser.link.request(op, args, HELLO_MS).catch(() => undefined);
    return typeof answer === 'object' && answer !== null ? (answer as Record<string, unknown>) : {};
  }
}
