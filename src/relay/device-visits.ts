// A device the person added that comes back (0.22.0): its page opens a connection through the hub (home-room.ts), says it
// is there, and signs in with its passkey. Then it sees what waits on the person and which agents work in its browsers
// (device-home.ts), stops one, takes another device off the list, allows an agent (device-links.ts), answers the first
// change of one it allowed (device-writes.ts, 0.23.0), and says where it takes a notification when an agent waits
// (device-notices.ts, 0.24.0). A connection that has not signed in hears `sign` or `no`, and nothing else. Entering is no
// Allow: each has a signature of its own.
//
// Nothing here keeps a timer: `sweep`, every second, says what changed, closes what took too long and drops the devices
// nobody used for 90 days. No log holds an answer of a passkey, a channel's hash, a number or a browser's account.
import { fromBase64url } from '../../extension/src/bytes.ts';
import { enterChallenge, removeChallenge } from '../../extension/src/device-allow.ts';
import type { Hub } from '../../extension/src/protocol.ts';
import { type Assertion, assertionHolds } from '../../extension/src/webauthn.ts';
import type { AllowState, DeviceHolder, DeviceKey, WriteEnd } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { homeView, shownName, workingFor } from './device-home.ts';
import { DeviceLinks } from './device-links.ts';
import { DeviceNotices } from './device-notices.ts';
import { type Facts, isLater, keyOf, type Placed, partsOf, signingOf, takesDevices, Visit } from './device-visit.ts';
import { DEVICE_REMOVED, stoppedFrom } from './device-words.ts';
import { DeviceWrites } from './device-writes.ts';
import { type HeldDevice, type Home, type HomeList, isHomeOf, namesHeld } from './devices.ts';
import { ago, DeviceConnection, type HomeRoom, type Request, type VisitHooks } from './home-room.ts';
import { log } from './log.ts';

/** How many connections of a room may wait to sign in, and how many of one device may be in: the oldest closes. One that
 * waits to sign in has this long before another may take its place, so that it is not cut off as the person confirms. */
export const UNSIGNED_MAX = 3;
export const ENTER_KEPT_MS = 30_000;
export const VISITS_MAX = 2;
/** How many answers of a passkey may be wrong on one connection, once it is in. */
export const PASSKEY_TRIES = 3;
/** How often a device's `used` is written, and how long one may go unused before it is dropped. */
export const USED_MS = 60 * 60_000;
export const UNUSED_MS = 90 * 24 * 60 * 60_000;
/** The least time between two `home` on one connection. */
export const HOME_MS = 1_000;
/** How long a browser may take to say what it is called there: a device that comes in waits for it. */
const FACTS_MS = 3_000;

/** What the devices that come back need of the relay (relay-devices.ts). */
export interface VisitsHost {
  readonly homes: HomeList;
  /** The browsers connected now, in the order they came. */
  readonly browsers: readonly Browser[];
  /** The hubs saved now; undefined while they are not known. */
  saved(): readonly Hub[] | undefined;
  allow(): AllowState;
  /** Takes a device off the list for every browser, as Remove on the computer does. Throws when it could not. */
  remove(home: Home, device: HeldDevice): void;
  /** Every browser hears the list of devices. */
  tellAll(): void;
  now(): number;
  /** What sends a notification to a push service (0.24.0). */
  readonly push: typeof fetch;
}

export class DeviceVisits {
  private readonly host: VisitsHost;
  private readonly links: DeviceLinks;
  private readonly writes: DeviceWrites;
  private readonly notices: DeviceNotices;
  /** The connections that have not signed in, by their room. */
  private readonly unsigned = new Map<DeviceConnection, string>();
  /** Those that did, the oldest first. */
  private readonly inside = new Set<Visit>();
  private saying = false;
  private lookedAt = Number.NEGATIVE_INFINITY;

  constructor(host: VisitsHost) {
    this.host = host;
    this.links = new DeviceLinks({
      allow: () => host.allow(),
      now: () => host.now(),
      placed: (visit) => this.placed(visit),
      learn: async (visit) => {
        await this.learn(visit);
        this.mark(visit);
      },
      wrong: (visit) => this.wrong(visit),
      count: (visit, count) => this.count(visit, count),
    });
    this.writes = new DeviceWrites({
      inside: this.inside,
      allow: () => host.allow(),
      now: () => host.now(),
      placed: (visit) => this.placed(visit),
      mark: (visit) => this.mark(visit),
      sayAgain: (visit) => this.sayAgain(visit),
      wrong: (visit) => this.wrong(visit),
      count: (visit, count) => this.count(visit, count),
    });
    this.notices = new DeviceNotices({
      ...{ inside: this.inside, links: this.links, homes: host.homes, browsers: host.browsers, push: host.push },
      allow: () => host.allow(),
      now: () => host.now(),
      placed: (device) => this.placed(device),
      learn: (placed, facts) => this.ask(placed, facts, host.browsers),
      sayAgain: (visit) => this.sayAgain(visit),
    });
  }

  // ---- the way in --------------------------------------------------------------------------------------------------

  /** Takes a connection of a room that holds a device, unless too many wait to sign in; whether it did. */
  take(home: Home, room: HomeRoom, id: string, email: string): boolean {
    const [key, secret] = [fromBase64url(home.key), fromBase64url(home.secret)];
    if (!this.hasRoom(home.room) || key === undefined || secret === undefined) return false;
    const connection: DeviceConnection = new DeviceConnection(
      id,
      email,
      {
        // it holds no invite: none is open, or as many devices as may be are at it
        hello: async () => undefined,
        knock: async () => undefined,
        here: () => this.visitOf(connection, home.room),
        refused: () => {},
        closed: () => this.unsigned.delete(connection),
      },
      () => this.host.now(),
    );
    this.unsigned.set(connection, home.room);
    void connection.join(home.host, room, { key, secret });
    return true;
  }

  /** What takes a connection of an open invite whose device says it was added already (invite.ts). */
  here(connection: DeviceConnection, room: string): VisitHooks | undefined {
    if (!this.hasRoom(room)) return undefined;
    this.unsigned.set(connection, room);
    return this.visitOf(connection, room);
  }

  /** Whether a room holds a device that may sign in, and one more connection may wait to: it makes place for it. */
  private hasRoom(room: string): boolean {
    const home = this.host.homes.byRoom(room);
    if (home === undefined || home.lost || !home.devices.some(({ pending }) => pending === undefined)) return false;
    const waiting = [...this.unsigned].filter(([, each]) => each === room).map(([connection]) => connection);
    if (waiting.length < UNSIGNED_MAX) return true;
    // pages that nobody answers, and a device taken off the list, hold no place that another needs
    const oldest = waiting.find((connection) => ago(this.host.now(), connection.openedAt) >= ENTER_KEPT_MS);
    oldest?.close();
    return oldest !== undefined;
  }

  private visitOf(connection: DeviceConnection, room: string): VisitHooks {
    const visit = new Visit(connection, room);
    return {
      enter: (h, credential, assertion) => this.enter(visit, h, credential, assertion),
      entered: () => this.entered(visit),
      asked: (request) => this.asked(visit, request),
      closed: () => {
        this.unsigned.delete(connection);
        this.inside.delete(visit);
        this.links.left(visit);
      },
    };
  }

  /** The passkey's answer, over this very channel: that of a device in the list now, or nothing is said of why. */
  private async enter(visit: Visit, h: string, credential: string, assertion: Assertion): Promise<boolean> {
    Object.assign(visit, { h, credential });
    const before = this.placed(visit);
    if (before === undefined) return false;
    const { home, device } = before;
    const held = await assertionHolds(keyOf(device), home.host, await enterChallenge(h), assertion);
    // read again: removed meanwhile, or its passkey answered on another connection
    const now = this.placed(visit)?.device;
    if (held === undefined || now?.key !== device.key || !isLater(held.count, now)) return false;
    this.count(visit, held.count);
    return true;
  }

  /** It signed in: its last use is written, the first time and then once an hour at most, and it is told all there is once its browsers said what
   * they are called. */
  private entered(visit: Visit): void {
    this.unsigned.delete(visit.connection);
    this.inside.add(visit);
    const placed = this.placed(visit);
    if (placed === undefined) {
      visit.connection.close();
      return;
    }
    const { home, device } = placed;
    const same = [...this.inside].filter((each) => isOf(each, home.room, device.credential));
    for (const { connection } of same.slice(0, -VISITS_MAX)) connection.close();
    log(`${device.name} signed in on ${home.host}`);
    if (device.used === device.added || ago(this.host.now(), Date.parse(device.used)) >= USED_MS) {
      this.change(visit, { used: new Date(this.host.now()).toISOString() });
      this.host.tellAll();
    }
    this.notices.entered(visit);
    this.learn(visit)
      .then(() => this.writes.look([visit]))
      .then(() => {
        visit.ready = true;
        this.say(visit);
      })
      .catch(failed);
  }

  // ---- what it asks ------------------------------------------------------------------------------------------------

  /** One thing a device that is in asks, once what it asked before was done. */
  private async asked(visit: Visit, request: Request): Promise<void> {
    if (this.placed(visit) === undefined) {
      visit.connection.close();
      return;
    }
    if (request.t === 'push' || request.t === 'seen') this.notices.asked(visit, request);
    else if (request.t === 'stop') this.stopOne(visit, request.pairing);
    else if (request.t === 'remove') await this.remove(visit, request);
    else if (request.t === 'write' || request.t === 'keep' || request.t === 'numbers')
      await this.writes.asked(visit, request);
    else await this.links.asked(visit, request);
  }

  /** Stop: ends a pairing that works in one of its browsers through this hub, whoever allowed it. */
  private stopOne(visit: Visit, id: string): void {
    const placed = this.placed(visit);
    const allow = this.host.allow();
    const pairing = placed && workingFor(placed, allow).find((each) => each.id === id);
    if (placed === undefined || pairing === undefined) this.sayAgain(visit);
    else allow.host.endPairing(pairing, stoppedFrom(placed.device.name)).catch(failed);
  }

  /** Takes another device off this computer's list, once the passkey signed that very thing on this channel. */
  private async remove(visit: Visit, asked: Extract<Request, { t: 'remove' }>): Promise<void> {
    const other = ({ home }: Placed): HeldDevice | undefined =>
      asked.credential === visit.credential
        ? undefined // its own is the computer's to remove
        : home.devices.find(({ credential, pending }) => credential === asked.credential && pending === undefined);
    const before = this.placed(visit);
    const named = before === undefined ? undefined : other(before);
    if (before === undefined || named === undefined) return this.sayAgain(visit);
    const { home, device } = before;
    const challenge = await removeChallenge(signingOf(visit, home), asked.credential);
    const held = await assertionHolds(keyOf(device), home.host, challenge, asked.assertion);
    const now = this.placed(visit);
    const found = now === undefined ? undefined : other(now);
    if (now?.device.key !== device.key || !visit.connection.reading) return;
    if (held === undefined || !isLater(held.count, now.device)) {
      this.sayAgain(visit);
      this.wrong(visit);
      return;
    }
    if (found?.key !== named.key) return this.sayAgain(visit);
    this.count(visit, held.count);
    const still = this.placed(visit);
    const gone = still === undefined ? undefined : other(still);
    if (still === undefined || gone === undefined) return;
    try {
      this.host.remove(still.home, gone);
      log(`${gone.name} was removed from ${home.host}, from ${device.name}`);
      this.host.tellAll();
    } catch (error) {
      log(`${gone.name} was not removed from ${home.host}:`, error);
    }
    this.sayAgain(visit);
  }

  /** An answer of its passkey did not hold: the third closes the connection. */
  private wrong(visit: Visit): void {
    visit.wrong += 1;
    if (visit.wrong >= PASSKEY_TRIES) visit.connection.close();
  }

  // ---- as the relay lives ------------------------------------------------------------------------------------------

  /** Every second. */
  sweep(): void {
    for (const connection of [...this.unsigned.keys()]) connection.sweep();
    for (const visit of [...this.inside]) {
      visit.connection.sweep();
      if (this.writes.over(visit)) visit.dirty = true;
      if (visit.dirty) this.say(visit);
    }
    this.notices.sweep();
    const now = this.host.now();
    const since = ago(now, this.lookedAt);
    if (since < USED_MS) return;
    this.lookedAt = now;
    // a clock that just jumped, as a computer starts or wakes with a wrong one, takes no device off: the next look may
    if (since >= 2 * USED_MS) return;
    this.dropUnused(now);
  }

  /** A device nobody used for 90 days goes, as Remove takes it off. A clock that went back drops none. */
  private dropUnused(now: number): void {
    let dropped = false;
    for (const { room, host } of this.host.homes.all) {
      const unused = (): HeldDevice | undefined =>
        this.host.homes
          .byRoom(room)
          ?.devices.find(({ used, pending }) => pending === undefined && now - Date.parse(used) >= UNUSED_MS);
      for (let device = unused(); device !== undefined; device = unused()) {
        const home = this.host.homes.byRoom(room);
        if (home === undefined) break;
        try {
          this.host.remove(home, device);
        } catch (error) {
          log(`${device.name} was not used for 90 days, and was not removed from ${host}:`, error);
          break;
        }
        log(`${device.name} was not used for 90 days, so it was removed from ${host}`);
        dropped = true;
      }
    }
    if (dropped) this.host.tellAll();
  }

  /** Whether a device has a link or a first change open now: newer code waits for its person, and for no notification. */
  get busy(): boolean {
    return [...this.inside].some(
      (visit) => [...visit.looks.values()].some(({ live }) => live) || this.writes.waits(visit),
    );
  }

  /** The person removed a device: its connections close at once, nothing they sent is read any more. */
  removed(room: string, credential: string): void {
    for (const visit of [...this.inside])
      if (isOf(visit, room, credential)) void visit.connection.finish({ t: 'no' }).catch(failed);
  }

  /** Stops the pairings a removed device allowed through this hub; settles once their tabs are closed. */
  async stopAllowed(host: string, credential: string): Promise<void> {
    const { pairings, endPairing } = this.host.allow().host;
    const its = pairings
      .allowed()
      .filter(({ device, remote }) => device?.credential === credential && remote?.host === host);
    await Promise.all(its.map((pairing) => endPairing(pairing, DEVICE_REMOVED)));
  }

  /** A room is over: so is every connection in it, once one that is told a last thing heard it. Settles then. */
  async ended(room: string): Promise<void> {
    const waiting = [...this.unsigned].filter(([, each]) => each === room).map(([connection]) => connection);
    const inside = [...this.inside].filter((visit) => visit.room === room).map(({ connection }) => connection);
    const all = [...waiting, ...inside];
    for (const connection of all) if (connection.reading) connection.close();
    await Promise.all(all.map(({ ended }) => ended));
  }

  /** The relay closes: settles once every connection is closed. */
  async stop(): Promise<void> {
    this.notices.stop();
    const all = [...this.unsigned.keys(), ...[...this.inside].map(({ connection }) => connection)];
    for (const connection of all) connection.close();
    await Promise.all(all.map(({ ended }) => ended));
  }

  /** A browser connected: the devices it holds hear of it, and it is asked about the links open on them, and about the
   * first changes they may answer. */
  joined(browser: Browser): void {
    if (!takesDevices(browser)) return;
    for (const visit of this.inside) {
      if (this.placed(visit)?.device.installs.includes(browser.install) !== true) continue;
      this.learn(visit, [browser])
        .then(() => this.writes.look([visit], [browser]))
        .then(() => {
          this.mark(visit);
          return this.links.moved(visit);
        })
        .catch(failed);
    }
  }

  /** A browser left. */
  gone(browser: Browser): void {
    for (const visit of this.inside) {
      if (!visit.facts.delete(browser)) continue;
      this.mark(visit);
      this.links.moved(visit).catch(failed);
    }
  }

  /** The ask before a first change in this browser was opened, moved on or ended (`AllowHost`). */
  writeMoved(browser: Browser, id: string, site: string, end?: WriteEnd, here?: boolean): void {
    this.writes.moved(browser, id, site, end, here).catch(failed);
  }

  /** The browsers that hold one of these devices, are connected and take an Allow from one: the last to come first. */
  holders(devices: readonly DeviceKey[]): DeviceHolder[] {
    const held = devices.flatMap(({ room, credential }) => {
      const home = this.host.homes.byRoom(room);
      const device = home?.devices.find((each) => each.credential === credential && each.pending === undefined);
      return home === undefined || device === undefined ? [] : [{ hub: home.hub, device }];
    });
    return [...this.host.browsers].reverse().flatMap((browser) => {
      const found = held.find(({ device }) => device.installs.includes(browser.install));
      if (found === undefined || !takesDevices(browser)) return [];
      return [{ browser, hub: found.hub, credential: found.device.credential }];
    });
  }

  // ---- what it is told ---------------------------------------------------------------------------------------------

  /** Something it sees may be another now: every device that is in hears it, at most once a second. */
  changed(): void {
    for (const visit of this.inside) this.mark(visit);
  }

  /** What moves at one moment is said once, after all of it moved. */
  private mark(visit: Visit): void {
    visit.dirty = true;
    if (this.saying) return;
    this.saying = true;
    queueMicrotask(() => {
      this.saying = false;
      for (const each of this.inside) if (each.dirty) this.say(each);
    });
  }

  /** Says it all again, for a page that waits to see whether what it asked was done. */
  private sayAgain(visit: Visit): void {
    visit.told = undefined;
    this.mark(visit);
  }

  private say(visit: Visit): void {
    const now = this.host.now();
    const placed = this.placed(visit);
    if (!visit.ready || placed === undefined || ago(now, visit.toldAt) < HOME_MS) return;
    visit.dirty = false;
    const push = this.notices.told(visit);
    const home = {
      ...homeView(placed, visit, this.host.allow(), this.links.waiting(visit), this.writes.told(visit)),
      ...(push === undefined ? {} : { push }),
    };
    const told = JSON.stringify(home);
    if (told === visit.told) return;
    Object.assign(visit, { told, toldAt: now });
    this.writes.heard(visit);
    visit.connection.tell({ t: 'home', ...home }).catch(failed);
  }

  /** Asks its browsers, or these, what they are called there and whether it may allow a new agent in them. One that does
   * not answer, or whose hub is off, takes nothing from it. */
  private async learn(visit: Visit, browsers: readonly Browser[] = this.host.browsers): Promise<void> {
    const placed = this.placed(visit);
    if (placed !== undefined) await this.ask(placed, visit.facts, browsers);
  }

  /** The same for a device, whether or not it has a connection: `facts` is what is known of its browsers. */
  private async ask({ home, device }: Placed, facts: Map<Browser, Facts>, browsers: readonly Browser[]): Promise<void> {
    const its = browsers.filter((browser) => takesDevices(browser) && device.installs.includes(browser.install));
    const args = { hub: home.hub, credential: device.credential };
    await Promise.all(
      its.map(async (browser) => {
        const answer: unknown = await browser.link.request('deviceEntered', args, FACTS_MS).catch(() => undefined);
        const { name, newAgents } = partsOf(answer);
        if (typeof name !== 'string' || typeof newAgents !== 'boolean' || !this.host.browsers.includes(browser)) {
          facts.delete(browser);
          return;
        }
        facts.set(browser, { name: shownName(name), newAgents });
        this.keepName(home.room, browser.install, shownName(name));
      }),
    );
  }

  // ---- what is kept ------------------------------------------------------------------------------------------------

  /** Its device and home as they are now: none once it was removed, or its hub is not saved, or knows this computer no
   * more. */
  private placed({ room, credential }: DeviceKey): Placed | undefined {
    const home = this.host.homes.byRoom(room);
    const device = home?.devices.find((each) => each.credential === credential && each.pending === undefined);
    if (home === undefined || device === undefined || home.lost) return undefined;
    const saved = this.host.saved();
    return saved === undefined || saved.some((hub) => isHomeOf(home, hub)) ? { home, device } : undefined;
  }

  /** Keeps the count its passkey answered with, never a lower one. */
  private count(visit: Visit, count: number): void {
    const kept = this.placed(visit)?.device.count ?? 0;
    if (count > kept) this.change(visit, { count });
  }

  private change({ room, credential }: Visit, change: Partial<HeldDevice>): void {
    this.host.homes.hold(
      this.host.homes.all.map((home) =>
        home.room !== room
          ? home
          : {
              ...home,
              devices: home.devices.map((each) => (each.credential === credential ? { ...each, ...change } : each)),
            },
      ),
    );
  }

  /** Keeps what a browser is called, for when it is not open. */
  private keepName(room: string, install: string, name: string): void {
    const home = this.host.homes.byRoom(room);
    if (home === undefined || home.names?.[install] === name) return;
    const next = { ...home, ...namesHeld({ names: { ...home.names, [install]: name } }, home.devices) };
    this.host.homes.hold(this.host.homes.all.map((each) => (each === home ? next : each)));
  }
}

const isOf = (visit: Visit, room: string, credential: string): boolean =>
  visit.room === room && visit.credential === credential;

const failed = (error: unknown): void => log('something a device asked was not done:', error);
