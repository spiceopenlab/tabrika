// The notification a device gets when an agent waits for its person (0.24.0): who is sent one, when, and what the device
// says of it. What waits for a device is what its page would show: a first change of an agent its passkey allowed, or a
// link it may answer. It is told whether or not its page is open, unless the page said the person has it in front of them.
// The message itself, and which addresses are taken, are push.ts's; where each device takes it is kept in devices.json.
//
// Nothing here keeps a timer: `sweep`, every second, looks at what waits. A message says nothing of what waits, and the
// log says of it only which device was told, or why it could not be.
import { createHash } from 'node:crypto';
import type { AllowState, DeviceKey, RemoteAsk } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { allowedBy } from './device-home.ts';
import type { PushTo, TalkPush } from './device-talk.ts';
import { answersWrites, type Facts, type Placed, type Said, takesDevices, type Visit } from './device-visit.ts';
import type { HeldDevice, HomeList } from './devices.ts';
import { ago, type Request } from './home-room.ts';
import { log } from './log.ts';
import type { Pairing } from './pairing.ts';
import { newVapid, pushTaken, type Sent, sendPush, type Vapid } from './push.ts';

/** How long an ask waits before its device is told: most are answered by then, on the computer or on an open page. */
export const NOTIFY_AFTER_MS = 10_000;
/** The least time between two messages to one device, sent or not. */
export const NOTICE_MS = 30_000;
/** How often one ask is tried, when a message could not be sent. */
export const NOTICE_TRIES = 3;
/** How long a first change waits for the person: past it nobody is told of it, whether or not its browser said it ended. */
export const CHANGE_MS = 5 * 60_000;
/** How long what a device's browsers said of themselves counts, for a device with no connection. */
const FACTS_MS = 10_000;
/** The least time between two changes of where a device takes them: a page may say as often as it likes, and the file is
 * written whole each time. */
export const TURN_MS = 5_000;
/** How long a push service keeps a message for a device that is off, in seconds. */
const TTL_MIN = 30;
const TTL_MAX = 600;

/** What a page says about its notifications. */
export type NoticeRequest = Extract<Request, { t: 'push' | 'seen' }>;

/** What the notifications need of the devices (device-visits.ts). */
export interface NoticesHost {
  readonly homes: HomeList;
  /** The browsers connected now. */
  readonly browsers: readonly Browser[];
  /** The connections that signed in. */
  readonly inside: Iterable<Visit>;
  readonly links: {
    /** The links through a device's hub that nobody answered, and those of them it may answer. */
    through(placed: Placed): readonly { remote: RemoteAsk }[];
    waitingFor(placed: Placed, said: Said): readonly { pairing: Pairing; remote: RemoteAsk }[];
  };
  /** What sends a message. */
  readonly push: typeof fetch;
  allow(): AllowState;
  now(): number;
  /** The device and its home as they are now; none once either is gone. */
  placed(device: DeviceKey): Placed | undefined;
  /** Asks its connected browsers what each says of itself to that device, into `facts`. */
  learn(placed: Placed, facts: Map<Browser, Facts>): Promise<void>;
  /** The page of a device hears it all again. */
  sayAgain(visit: Visit): void;
}

/** One thing that waits for a device now. `ask`: what stands for it as long as it lives, never another's; `began` and
 * `ends`: as the relay has them. */
interface Waits {
  readonly ask: object;
  readonly began: number;
  readonly ends: number;
}

/** What is known of one ask at one device. `since`: when it began to wait for that very device; `lookedAt`: when it was
 * last found waiting; `seen`: its person had it in front of them there. */
interface Note {
  since: number;
  lookedAt: number;
  seen: boolean;
  told: boolean;
  tries: number;
}

/** One device, as long as the relay lives: what it was told, and when. */
interface Told {
  readonly notes: WeakMap<object, Note>;
  /** When a message last left for it, when it was last known all that waits for it, and when where it takes them last
   * changed. */
  sentAt: number;
  lookedAt: number;
  changedAt: number;
  sending: boolean;
  /** Where its page said to take them since, too soon after that change: kept at the end of those seconds. */
  next: { readonly key: DeviceKey; readonly to: PushTo | undefined } | undefined;
  /** What its browsers said of themselves, asked when it has no connection; `of`: those that were asked. */
  said?: { readonly at: number; readonly of: ReadonlySet<Browser>; readonly facts: ReadonlyMap<Browser, Facts> };
  asking: boolean;
}

const placeOf = ({ room, credential }: DeviceKey): string => `${room} ${credential}`;
const same = (a: PushTo | undefined, b: PushTo): boolean =>
  a?.endpoint === b.endpoint && a.p256dh === b.p256dh && a.auth === b.auth;

export class DeviceNotices {
  private readonly host: NoticesHost;
  private readonly devices = new Map<string, Told>();
  /** Aborted as the relay closes. */
  private readonly closing = new AbortController();

  constructor(host: NoticesHost) {
    this.host = host;
  }

  // ---- what its page hears and says --------------------------------------------------------------------------------

  /** A device signed in: the key of its hub is made the first time, in the file before anyone hears of it. */
  entered(visit: Visit): void {
    const home = this.host.placed(visit)?.home;
    if (home === undefined || home.vapid !== undefined) return;
    try {
      this.host.homes.change(home, { vapid: newVapid() });
    } catch (error) {
      log(`the notifications of ${home.host} cannot be turned on yet:`, error);
    }
  }

  /** What `home` says of its notifications: nothing while there is no key to turn them on with. */
  told(visit: Visit): TalkPush | undefined {
    const placed = this.host.placed(visit);
    const key = placed?.home.vapid?.key;
    if (placed === undefined || key === undefined) return undefined;
    const { push } = placed.device;
    return {
      key,
      ...(push === undefined ? {} : { id: idOf(push.endpoint) }),
      ...(visit.refused ? { refused: true as const } : {}),
    };
  }

  asked(visit: Visit, request: NoticeRequest): void {
    const placed = this.host.placed(visit);
    if (placed === undefined) return;
    if (request.t === 'push') {
      this.turned(visit, request.to);
      return;
    }
    // kept with what waits, not with the connection: the person saw it, though the page closes now
    for (const { note } of this.waits(this.toldOf(visit), placed, this.host.now())) note.seen = true;
  }

  /** Its page gives where it takes them, or turns them off. One that is not taken changes nothing, and the page hears so
   * until it says another. One change each 5 seconds a device at most: the last word of those seconds is kept at their
   * end, and its pages hear nothing of it until then. */
  private turned(visit: Visit, given: PushTo | undefined): void {
    const to = given === undefined ? undefined : pushTaken(given);
    visit.refused = given !== undefined && to === undefined;
    const told = this.toldOf(visit);
    if (visit.refused) this.sayAgain(visit);
    else if (ago(this.host.now(), told.changedAt) < TURN_MS)
      told.next = { key: { room: visit.room, credential: visit.credential }, to };
    else this.keep(visit, to);
  }

  /** Where a device takes them from now on, and its pages hear how they stand. */
  private keep(of: DeviceKey, to: PushTo | undefined): void {
    const told = this.toldOf(of);
    told.next = undefined;
    const placed = this.host.placed(of);
    if (placed === undefined) return;
    const { home, device } = placed;
    if (to === undefined ? device.push !== undefined : home.vapid !== undefined && !same(device.push, to)) {
      told.changedAt = this.host.now();
      if (to === undefined) this.off(of);
      else this.on(placed, to);
    }
    this.sayAgain(of);
  }

  /** On, once the file holds it. */
  private on({ home, device }: Placed, to: PushTo): void {
    try {
      const devices = home.devices.map((each) => (each === device ? { ...device, push: to } : each));
      this.host.homes.change(home, { devices });
    } catch (error) {
      log(`the notifications of ${device.name} were not turned on:`, error);
    }
  }

  /** Off, whether or not the file takes it now: it is written again until it does. */
  private off(of: DeviceKey): void {
    const placed = this.host.placed(of);
    if (placed?.device.push === undefined) return;
    const { homes } = this.host;
    const without = (each: HeldDevice): HeldDevice => {
      if (each !== placed.device) return each;
      const { push: _, ...rest } = each;
      return rest;
    };
    homes.hold(
      homes.all.map((home) => (home === placed.home ? { ...home, devices: home.devices.map(without) } : home)),
    );
  }

  /** Every page of that device hears how its notifications stand. */
  private sayAgain(of: DeviceKey): void {
    for (const visit of this.host.inside) if (placeOf(visit) === placeOf(of)) this.host.sayAgain(visit);
  }

  // ---- what waits --------------------------------------------------------------------------------------------------

  /** Every second. */
  sweep(): void {
    const now = this.host.now();
    for (const { next, changedAt } of [...this.devices.values()])
      if (next !== undefined && ago(now, changedAt) >= TURN_MS) this.keep(next.key, next.to);
    const kept = new Set<string>();
    for (const { room, devices, vapid } of this.host.homes.all) {
      for (const { credential, push } of devices) {
        const key = { room, credential };
        kept.add(placeOf(key));
        const placed = push === undefined || vapid === undefined ? undefined : this.host.placed(key);
        if (placed !== undefined && push !== undefined && vapid !== undefined) this.look(key, placed, push, vapid, now);
      }
    }
    for (const place of this.devices.keys()) if (!kept.has(place)) this.devices.delete(place);
  }

  /** The relay closes: what is on its way stops. */
  stop(): void {
    this.closing.abort();
  }

  private toldOf(of: DeviceKey): Told {
    const place = placeOf(of);
    const known = this.devices.get(place);
    if (known !== undefined) return known;
    const never = Number.NEGATIVE_INFINITY;
    const notes = new WeakMap<object, Note>();
    const told = {
      notes,
      sentAt: never,
      lookedAt: never,
      changedAt: never,
      sending: false,
      next: undefined,
      asking: false,
    };
    this.devices.set(place, told);
    return told;
  }

  /** One message for all that waits for a device long enough, unless it was told or saw it; none within 30 seconds of the
   * one before, nor beside one on its way. What comes too soon is due at the end of those 30 seconds, if it waits still. */
  private look(key: DeviceKey, placed: Placed, push: PushTo, vapid: Vapid, now: number): void {
    const told = this.toldOf(key);
    const due = this.waits(told, placed, now).filter(
      ({ note }) => isOpen(note) && ago(now, note.since) >= NOTIFY_AFTER_MS,
    );
    if (due.length === 0 || told.sending || ago(now, told.sentAt) < NOTICE_MS) return;
    const ttl = ttlOf(
      due.map(({ ends }) => ends),
      now,
    );
    const notes = due.map(({ note }) => note);
    for (const note of notes) note.tries += 1;
    Object.assign(told, { sending: true, sentAt: now });
    const by = { host: placed.home.host, ttl, now, fetch: this.host.push, signal: this.closing.signal };
    void sendPush(push, vapid, by).then((sent) => {
      told.sending = false;
      if (!this.closing.signal.aborted) this.went(key, placed.device.name, push, sent, notes);
    });
  }

  /** How a message went. An address its service says is over is turned off, unless the page gave another meanwhile. */
  private went(key: DeviceKey, name: string, to: PushTo, { how, why }: Sent, notes: readonly Note[]): void {
    if (how === 'sent') {
      for (const note of notes) note.told = true;
      log(`${name} was told that an agent waits`);
      return;
    }
    log(`${name} could not be told (${why})`);
    if (how !== 'gone' || !same(this.host.placed(key)?.device.push, to)) return;
    this.off(key);
    this.sayAgain(key);
  }

  /** All that waits for a device now, each with what is known of it there. One found for the first time began when the relay
   * says; one that was there at the last look and did not wait for this device, now: a browser came back since, or takes
   * its agent since, and a page that is open is shown it first. */
  private waits(told: Told, placed: Placed, now: number): (Waits & { note: Note })[] {
    const changes = this.changes(placed, now);
    const facts = this.factsFor(told, placed, now);
    const all = facts === undefined ? changes : [...changes, ...this.links(placed, facts)];
    const waits = all.map((each) => {
      const known = told.notes.get(each.ask);
      const note = known ?? { since: each.began, lookedAt: each.began, seen: false, told: false, tries: 0 };
      if (note.lookedAt < told.lookedAt) note.since = now;
      note.lookedAt = now;
      told.notes.set(each.ask, note);
      return { ...each, note };
    });
    if (facts !== undefined) told.lookedAt = now;
    return waits;
  }

  /** The first changes of the agents its passkey allowed, that their browser asks about now, and that nobody answers at
   * this moment: a click the computer confirms, or an answer the browser has not taken yet, is one. */
  private changes(placed: Placed, now: number): Waits[] {
    const allow = this.host.allow();
    const there = new Set(this.host.browsers.filter(answersWrites).map(({ install }) => install));
    return allowedBy(placed, allow).flatMap(({ id, install = '', until }) => {
      const ask = allow.asks.get(id);
      if (ask === undefined || !there.has(install)) return [];
      return [...ask.changes]
        .filter(([site, { at }]) => !ask.writes.has(site) && ago(now, at) < CHANGE_MS)
        .map(([, change]) => {
          return { ask: change, began: change.at, ends: Math.min(change.at + CHANGE_MS, timeOf(until)) };
        });
    });
  }

  private links(placed: Placed, facts: ReadonlyMap<Browser, Facts>): Waits[] {
    const now = this.host.now();
    return this.host.links.waitingFor(placed, { facts }).map(({ pairing: { created, codeUntil }, remote }) => {
      return { ask: remote, began: timeOf(created, now), ends: timeOf(codeUntil) };
    });
  }

  /** What its browsers say of themselves to the device, which says whether a link waits for it: as a connection of its heard
   * it, else asked for it, a few seconds ago at most. Asked only while a link waits that it may still be told of.
   * Undefined until they answered. */
  private factsFor(told: Told, placed: Placed, now: number): ReadonlyMap<Browser, Facts> | undefined {
    const { home, device } = placed;
    const place = placeOf({ room: home.room, credential: device.credential });
    const visit = [...this.host.inside].findLast((each) => each.ready && placeOf(each) === place);
    if (visit !== undefined) return visit.facts;
    const its = this.host.browsers.filter((each) => takesDevices(each) && device.installs.includes(each.install));
    const open = this.host.links.through(placed).some(({ remote }) => {
      const note = told.notes.get(remote);
      return note === undefined || isOpen(note);
    });
    if (its.length === 0 || !open) return new Map();
    const { said } = told;
    if (said !== undefined && ago(now, said.at) < FACTS_MS && its.every((each) => said.of.has(each)))
      return new Map([...said.facts].filter(([browser]) => its.includes(browser)));
    if (told.asking) return undefined;
    told.asking = true;
    const facts = new Map<Browser, Facts>();
    this.host
      .learn(placed, facts)
      .then(() => {
        told.said = { at: now, of: new Set(its), facts };
      })
      .catch((error: unknown) => log(`the browsers of ${device.name} were not asked:`, error))
      .finally(() => {
        told.asking = false;
      });
    return undefined;
  }
}

/** How long a push service keeps a message, in seconds: as long as the longest of its asks has left, 30 seconds at least
 * and 10 minutes at most. */
export function ttlOf(ends: readonly number[], now: number): number {
  const left = Math.floor((Math.max(...ends) - now) / 1000);
  return Number.isNaN(left) ? TTL_MIN : Math.min(Math.max(left, TTL_MIN), TTL_MAX);
}

/** A time the relay keeps as text; `otherwise` for none, or one that does not read, so that no sum turns into nothing. */
const timeOf = (text: string | undefined, otherwise = Number.POSITIVE_INFINITY): number => {
  const at = text === undefined ? Number.NaN : Date.parse(text);
  return Number.isNaN(at) ? otherwise : at;
};

/** Whether a device may still be told of an ask: not twice, not after three tries, and not once its person saw it there. */
const isOpen = ({ told, seen, tries }: Note): boolean => !told && !seen && tries < NOTICE_TRIES;

/** The name of an address, as device-talk.ts's `pushId` makes it, at once. */
const idOf = (endpoint: string): string =>
  createHash('sha256').update(endpoint).digest().subarray(0, 16).toString('base64url');
