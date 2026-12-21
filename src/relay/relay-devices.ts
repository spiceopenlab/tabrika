// What the relay does with the devices the person added to their hubs (0.21.0; devices.ts keeps them, home-room.ts
// holds this computer's room on each hub, invite.ts one open invite, device-visits.ts a device that comes back): which
// browser may change what, the saving of a device, and what each browser is told. A device's hello and knock go to the
// extension that opened the invite alone: it holds the invite's secret, so only it says whether one is taken, and a
// device is added once it says it keeps its key. The computer's own check is asked before every invite and before a
// second browser takes a device, whatever the setting.
//
// One rule keeps two changes of one hub from crossing: what waits (the hub's answer, the computer's prompt) reads how
// things stand again after it, and what changes something never waits, but for one invite at a time on each hub, which
// opens its room. Whatever a hub, a device or an extension sends is read by its shape first, and no failure of theirs
// leaves here as an error. A log names a device by its name alone, and holds nothing that opens a room or a channel.
import type { Device, Event, Hub, Operations } from '../../extension/src/protocol.ts';
import { VERSION } from '../version/version.ts';
import type { AllowState, OsAnswer } from './allow-state.ts';
import type { Browser } from './browser.ts';
import type { OverWhy } from './device-talk.ts';
import { partsOf, takesDevices } from './device-visit.ts';
import { DeviceVisits } from './device-visits.ts';
import {
  ASKING_WHY,
  addText,
  BUSY_WHY,
  CANNOT_ASK_WHY,
  CLOSED_WHY,
  DeviceError,
  FLOOD_WHY,
  FULL_WHY,
  HUB_GONE_WHY,
  hubReady,
  hubWhy,
  KNOWN_WHY,
  LATE_WHY,
  lostWhy,
  MANY_BROWSERS_WHY,
  NO_DEVICE_WHY,
  NO_INVITE_WHY,
  NO_KNOCK_WHY,
  NOT_CONFIRMED_WHY,
  NOT_SAVED_WHY,
  newAgentsText,
  REMOVED_WHY,
  REPLACED_WHY,
  STOPPED_WHY,
  trustText,
  UNKNOWN_WHY,
  UNREAD_WHY,
} from './device-words.ts';
import {
  browserText,
  DEVICES_MAX,
  goodEmail,
  type HeldDevice,
  type Home,
  HomeList,
  INSTALLS_MAX,
  isHomeOf,
  isKept,
  namesHeld,
  newHome,
  ownerOf,
  shownDevice,
  shownDevices,
  withoutPending,
} from './devices.ts';
import type { HomeHub } from './home-hub.ts';
import { ago, HomeRoom } from './home-room.ts';
import { GONE_WHY } from './hubs.ts';
import { InviteWindow } from './invite.ts';
import { log } from './log.ts';
import { madeSince } from './made-since.ts';
import { MeetingPointError } from './remote.ts';

/** The first extension that adds devices, and hears of them. */
export const DEVICES_SINCE = '0.21.0';
/** How long the browser may take to say it keeps a device's key: past it the device is not added. */
export const HELD_MS = 60_000;
/** How many changes may wait at once on a hub or on the computer's prompt: a person clicks one at a time. */
const ASKS_AT_ONCE = 5;

/** What the devices need of the relay (relay.ts). */
export interface DevicesHost {
  /** Tabrika's folder. */
  readonly home: string;
  /** The browsers connected now. */
  readonly browsers: readonly Browser[];
  /** The hubs saved now; undefined while they are not known. */
  saved(): readonly Hub[] | undefined;
  hubAt(host: string): HomeHub;
  /** Asks the computer's own check, one prompt at a time, whatever the setting of the check at Allow. */
  confirm(text: string, stop: AbortSignal): Promise<OsAnswer>;
  /** Sends a browser profile its live pairings, the hubs and the devices. */
  sendPairings(browser: Browser): void;
  now(): number;
  /** What waits on the person's Allow, which a device may answer too (0.22.0). */
  allow(): AllowState;
  /** What sends a notification to a push service (0.24.0). */
  readonly push: typeof fetch;
}

/** A change that was made: its answer but its `ask`, what the log says, and whether the list of devices is another. */
interface Made {
  answer: Omit<Operations['deviceChanged']['request'], 'ask'>;
  said?: string;
  listed?: true;
}

/** A device a second browser may take: the computer confirmed it, and that browser has not said yet that it holds it. */
interface Trust {
  room: string;
  credential: string;
  browser: Browser;
  at: number;
}

export class RelayDevices {
  private readonly host: DevicesHost;
  /** This computer's rooms and their devices. */
  private readonly homes: HomeList;
  private state: 'waiting' | 'started' | 'stopped' = 'waiting';
  /** The rooms whose end here is not done, by their ids. */
  private readonly rooms = new Map<string, HomeRoom>();
  /** The open invites, by their hubs' ids. */
  private readonly windows = new Map<string, InviteWindow>();
  /** What waits on a hub or on the computer's prompt, and what stops it. */
  private readonly asks = new Map<string, { hub: string; browser: Browser; stop: AbortController }>();
  private trusts: readonly Trust[] = [];
  /** The devices that were added and came back (0.22.0). */
  readonly visits: DeviceVisits;

  constructor(host: DevicesHost) {
    this.host = host;
    this.homes = new HomeList(host.home, log);
    this.visits = new DeviceVisits({
      ...host,
      homes: this.homes,
      remove: (home, device) => this.drop(home, device),
      tellAll: () => this.tellAll(),
    });
  }

  // ---- as the relay lives ------------------------------------------------------------------------------------------

  /** The relay holds its port, so it is the one that writes the file: what was not done when the last one stopped is
   * dropped, and each room is opened again. */
  start(): void {
    this.state = 'started';
    this.read();
  }

  /** Every second: what took too long ends, and each room says it is there. */
  sweep(): void {
    if (this.state !== 'started') return;
    this.homes.retry();
    for (const room of [...this.rooms.values()]) room.sweep();
    const now = this.host.now();
    this.trusts = this.trusts.filter(({ at }) => ago(now, at) < HELD_MS);
    for (const window of [...this.windows.values()]) {
      window.sweep();
      if (window.saving !== undefined && ago(now, window.saving.at) >= HELD_MS) this.unsave(window);
      if (window.saving === undefined && window.late) void this.over(window, 'late', LATE_WHY);
    }
    this.visits.sweep();
  }

  /** Whether a person is adding or changing a device now, or has a link open on one, for a few minutes at most: newer
   * code waits for it. */
  get busy(): boolean {
    return this.windows.size > 0 || this.asks.size > 0 || this.visits.busy;
  }

  /** The relay closes: nothing more is written, each device is told, and a room with no device ends. */
  async stop(): Promise<void> {
    this.state = 'stopped';
    this.homes.close();
    for (const { stop } of this.asks.values()) stop.abort();
    const ends = [...this.windows.values()].map((window) => ({ window, ended: window.end('stopped') }));
    this.windows.clear();
    await this.visits.stop();
    const rooms = [...this.rooms.values()].map(async (room) => {
      if ((this.homes.byRoom(room.id)?.devices.length ?? 0) > 0) return room.stop();
      await ends.find(({ window }) => window.room === room)?.ended;
      await room.end();
    });
    await Promise.all([...rooms, ...ends.map(({ ended }) => ended)]);
  }

  /** A browser left: its invite ends, and what it asked with it. */
  gone(browser: Browser): void {
    this.visits.gone(browser);
    for (const ask of this.asks.values()) if (ask.browser === browser) ask.stop.abort();
    this.trusts = this.trusts.filter((trust) => trust.browser !== browser);
    for (const window of [...this.windows.values()]) if (window.browser === browser) void this.over(window, 'stopped');
  }

  /** The hubs changed, before any browser hears so: the room of a hub that is not saved any more, or is at another
   * address now, ends with its devices. */
  hubsAre(hubs: readonly Hub[]): void {
    const saved = (home: Pick<Home, 'hub' | 'host'>): boolean =>
      hubs.some(({ id, host }) => id === home.hub && host === home.host);
    for (const ask of this.asks.values()) if (!hubs.some(({ id }) => id === ask.hub)) ask.stop.abort();
    const told = [...this.windows.values()]
      .filter((window) => !saved({ hub: window.hub, host: window.address }))
      .map((window) => this.over(window, 'stopped', HUB_GONE_WHY));
    const left = this.homes.all.filter((home) => !saved(home));
    this.homes.hold(this.homes.all.filter(saved));
    for (const home of left) this.end(home, Promise.all(told));
  }

  /** What a browser hears of the devices in its `pairings`: this relay's version, and every device of every saved hub,
   * left out while either list is not known. Nothing for an extension older than 0.21.0. */
  told(browser: Browser): { relay?: string; devices?: Device[] } {
    if (!knowsDevices(browser)) return {};
    this.read();
    const hubs = this.host.saved();
    if (!this.homes.known || hubs === undefined) return { relay: VERSION };
    return { relay: VERSION, devices: shownDevices(this.homes.all, hubs, browser.install) };
  }

  /** Reads the file, once the relay may and can; what is half done in it goes, and its rooms are opened. */
  private read(): void {
    if (this.state !== 'started' || !this.homes.read()) return;
    const kept = this.homes.all;
    const hubs = this.host.saved();
    this.homes.hold(
      kept
        .filter((home) => hubs === undefined || hubs.some((hub) => isHomeOf(home, hub)))
        .map(withoutPending)
        .filter(({ devices }) => devices.length > 0),
    );
    for (const home of kept) {
      if (home.lost) continue;
      const room = this.roomOf(home);
      if (this.homes.byRoom(home.room) === undefined) this.end(home);
      else void room.up();
    }
  }

  // ---- what a page asks --------------------------------------------------------------------------------------------

  /** A page of a browser's extension asks a change (`deviceChange`): made, then answered to that browser alone, after
   * every browser heard the new list. One from an extension that could not have such a page is dropped. */
  async asked(browser: Browser, event: Extract<Event, { event: 'deviceChange' }>): Promise<void> {
    const { ask, change }: { ask: unknown; change: unknown } = event;
    if (browser.install === '' || !knowsDevices(browser) || typeof ask !== 'string' || ask === '' || ask.length > 200) {
      log(`${browser.name}: a change of the devices was not taken: not asked as Tabrika's page asks it`);
      return;
    }
    let answer: Made['answer'];
    try {
      const made = await this.apply(browser, change);
      if (made.said !== undefined) log(`${browser.name}: ${made.said}`);
      if (made.listed) this.tellAll();
      answer = made.answer;
    } catch (error) {
      log(`${browser.name}: a change of the devices was not made:`, error);
      answer = { why: error instanceof DeviceError ? error.message : NOT_SAVED_WHY };
    }
    if (!this.host.browsers.includes(browser)) return;
    await browser.link.request('deviceChanged', { ask, ...answer });
  }

  private async apply(browser: Browser, change: unknown): Promise<Made> {
    const { invite, end, save, held, trust, remove, newAgents } = partsOf(change);
    this.read();
    if (!this.homes.known || this.state !== 'started') throw new DeviceError(UNREAD_WHY);
    if (invite !== undefined) return this.invite(browser, this.hubOf(partsOf(invite).hub));
    if (end !== undefined) return this.endAsked(browser, partsOf(end));
    if (save !== undefined) return this.save(browser, partsOf(save));
    if (held !== undefined) return this.held(browser, partsOf(held));
    if (trust !== undefined) return this.trust(browser, partsOf(trust));
    if (remove !== undefined) return this.remove(partsOf(remove));
    if (newAgents !== undefined && takesDevices(browser)) return this.newAgents(browser, partsOf(newAgents));
    throw new DeviceError(UNKNOWN_WHY);
  }

  /** `invite`: the hub is asked whether it is ready, then the computer whether someone is there, and only then is
   * anything made. */
  private invite(browser: Browser, hub: Hub): Promise<Made> {
    this.mayInvite(hub);
    return this.waiting(`invite ${hub.id}`, hub.id, browser, async (stop) => {
      await hubReady(hub.name, this.host.hubAt(hub.host));
      await this.confirm(addText(hub.name), stop);
      const { invite } = await this.open(browser, this.hubOf(hub.id, hub.host), stop);
      return { answer: { invite }, said: `an invite for a device of ${hub.host} is open` };
    });
  }

  /** This hub's home, when it may take one more device. */
  private mayInvite(hub: Hub): Home | undefined {
    const home = this.homes.byHub(hub);
    if (home?.lost) throw new DeviceError(lostWhy(hub.name));
    if ((home?.devices.length ?? 0) >= DEVICES_MAX) throw new DeviceError(FULL_WHY);
    return home;
  }

  /** Opens an invite: the room is made when the hub has none of this computer's, and its control socket must be open,
   * or no device could join. */
  private async open(browser: Browser, hub: Hub, stop: AbortSignal): Promise<InviteWindow> {
    const before = this.windows.get(hub.id);
    if (before !== undefined) void this.over(before, 'stopped', before.browser === browser ? undefined : REPLACED_WHY);
    const kept = this.mayInvite(hub);
    const home = kept ?? (await newHome(hub));
    const room = this.roomOf(home);
    try {
      if (kept === undefined) await room.make();
      const up = await room.up();
      // while the hub answered, the person may have stopped it or removed the hub or its last device, or the hub have said
      // that it has no such room
      if (stop.aborted) throw new DeviceError(STOPPED_WHY);
      this.hubOf(hub.id, hub.host);
      if (this.mayInvite(hub)?.room !== kept?.room) throw new DeviceError(STOPPED_WHY);
      if (!up) throw new MeetingPointError(0, 'no control socket');
    } catch (error) {
      if (kept === undefined) this.end(home);
      throw error instanceof DeviceError ? error : new DeviceError(hubWhy(hub.name, error));
    }
    if (kept === undefined) this.homes.add(home);
    const window: InviteWindow = new InviteWindow(home, room, browser, {
      now: () => this.host.now(),
      known: ({ credential, key }) => this.homes.byHub(hub)?.devices.some(isKept(credential, key)) === true,
      here: (connection) => this.visits.here(connection, home.room),
      flooded: () => this.over(window, 'devices', FLOOD_WHY),
    });
    this.windows.set(hub.id, window);
    return window;
  }

  /** `end`: the person stopped it, or the extension counted too many codes or devices. */
  private endAsked(browser: Browser, { hub, why }: Record<string, unknown>): Made {
    if (why !== 'stopped' && why !== 'tries' && why !== 'devices') throw new DeviceError(UNKNOWN_WHY);
    const asking = this.asks.get(`invite ${String(hub)}`);
    const window = this.windows.get(String(hub));
    if (asking?.browser !== browser && window?.browser !== browser) throw new DeviceError(NO_INVITE_WHY);
    if (asking?.browser === browser) asking.stop.abort();
    if (window?.browser === browser) void this.over(window, why);
    return { answer: {}, said: 'the invite for a device ended' };
  }

  /** `save`: the device of a knock this relay passed on in this browser's own invite is written, and is in no list
   * until the browser says it holds its key. */
  private save(browser: Browser, { hub, knock: id }: Record<string, unknown>): Made {
    const window = this.windows.get(String(hub));
    if (window === undefined || window.browser !== browser || window.late) throw new DeviceError(NO_INVITE_WHY);
    const knock = window.knockOf(String(id));
    if (knock === undefined) throw new DeviceError(NO_KNOCK_WHY);
    const { credential, alg, key, shared, name, email } = knock;
    const home = this.homes.byRoom(window.room.id);
    if (home === undefined) throw new DeviceError(NO_INVITE_WHY);
    if (home.devices.some(isKept(credential, key))) throw new DeviceError(KNOWN_WHY);
    const now = this.host.now();
    const added = new Date(now).toISOString();
    const addedIn = browserText(browser.name);
    const device: HeldDevice = {
      ...{ credential, alg, key, shared, name, email, added, used: added, addedIn },
      installs: [browser.install],
      pending: true,
    };
    this.keep(home, { devices: [...withoutPending(home).devices, device] });
    window.saving = { credential, at: now };
    return { answer: {} };
  }

  /** `held`: the browser keeps a device's key, so the device it saves is added, or this browser is one of a known
   * device's. Said again of a device it holds, it changes nothing. */
  private held(browser: Browser, { hub, credential }: Record<string, unknown>): Made {
    const window = this.windows.get(String(hub));
    const home = this.homes.all.find((each) => each.hub === hub);
    const device = home?.devices.find((each) => each.credential === credential);
    if (home === undefined || device === undefined) throw new DeviceError(NO_DEVICE_WHY);
    const { pending, ...kept } = device;
    if (pending) {
      const saving = window?.saving;
      if (window?.browser !== browser || saving === undefined || saving.credential !== credential)
        throw new DeviceError(NO_INVITE_WHY);
      if (ago(this.host.now(), saving.at) >= HELD_MS) {
        this.unsave(window);
        throw new DeviceError(NO_DEVICE_WHY);
      }
      const owner = home.owner ?? ownerOf(home.room, device.email);
      this.keep(home, { owner, devices: home.devices.map((each) => (each === device ? kept : each)) });
      this.windows.delete(home.hub);
      window.room.own(owner);
      void window.end('taken', device.credential);
      return { answer: {}, said: `${device.name} was added to ${home.host}`, listed: true };
    }
    if (device.installs.includes(browser.install)) return { answer: {} };
    const mine = this.trusts.find((each) => each.browser === browser && isOf(each, home, device));
    if (mine === undefined || ago(this.host.now(), mine.at) >= HELD_MS) throw new DeviceError(NO_DEVICE_WHY);
    const installs = [...device.installs, browser.install];
    this.keep(home, { devices: home.devices.map((each) => (each === device ? { ...kept, installs } : each)) });
    this.trusts = this.trusts.filter((each) => each !== mine);
    return { answer: {}, said: `${device.name} of ${home.host} is held here too`, listed: true };
  }

  /** `trust`: a browser where the device was not added takes its key from this relay, once the computer confirmed it. */
  private trust(browser: Browser, { hub: id, credential }: Record<string, unknown>): Promise<Made> {
    const hub = this.hubOf(id);
    const device = this.deviceOf(hub, credential);
    return this.waiting(`trust ${hub.id} ${device.credential}`, hub.id, browser, async (stop) => {
      if (this.homes.byHub(hub)?.lost) throw new DeviceError(lostWhy(hub.name));
      if (device.installs.length >= INSTALLS_MAX && !device.installs.includes(browser.install))
        throw new DeviceError(MANY_BROWSERS_WHY);
      await this.confirm(trustText(device.name, browser.name), stop);
      // read again: removed meanwhile, or removed and added again with another key
      const now = this.deviceOf(this.hubOf(hub.id, hub.host), credential);
      if (now.key !== device.key || now.name !== device.name) throw new DeviceError(NO_DEVICE_WHY);
      const home = this.homes.byHub(hub) as Home;
      this.trusts = [
        ...this.trusts.filter((each) => each.browser !== browser || !isOf(each, home, now)),
        { room: home.room, credential: now.credential, browser, at: this.host.now() },
      ];
      return { answer: { device: shownDevice(home, now, browser.install) } };
    });
  }

  /** `newAgents` (0.22.0): a browser may let this hub's devices allow agents it does not know, once the computer
   * confirmed it. The switch is that browser's own, and so is its word at each Allow. */
  private newAgents(browser: Browser, { hub: id }: Record<string, unknown>): Promise<Made> {
    const hub = this.hubOf(id);
    return this.waiting(`new agents ${hub.id} ${browser.install}`, hub.id, browser, async (stop) => {
      await this.confirm(newAgentsText(browser.name), stop);
      this.hubOf(hub.id, hub.host);
      return { answer: {}, said: `a device of ${hub.host} may allow new agents here` };
    });
  }

  /** `remove`: a device goes for every browser, and with `stop` (0.22.0) so do the pairings it allowed, before any
   * browser hears the new list. */
  private async remove({ hub: id, credential, stop }: Record<string, unknown>): Promise<Made> {
    const hub = this.hubOf(id);
    const device = this.deviceOf(hub, credential);
    this.drop(this.homes.byHub(hub) as Home, device);
    if (stop === true) await this.visits.stopAllowed(hub.host, device.credential);
    return { answer: {}, said: `${device.name} was removed from ${hub.host}`, listed: true };
  }

  /** A device goes, its connections first, and the room with the last one. */
  private drop(home: Home, device: HeldDevice): void {
    this.visits.removed(home.room, device.credential);
    const devices = home.devices.filter((each) => each !== device);
    this.keep(home, { devices, ...namesHeld(home, devices) });
    this.trusts = this.trusts.filter((each) => !isOf(each, home, device));
    this.asks.get(`trust ${home.hub} ${device.credential}`)?.stop.abort();
    if (devices.length === 0) {
      const window = this.windows.get(home.hub);
      if (window !== undefined) void this.over(window, 'stopped', REMOVED_WHY);
      else this.forget(home.room);
    }
  }

  // ---- what waits --------------------------------------------------------------------------------------------------

  /** Runs what waits on a hub or on the computer's prompt: once at a time for one thing, a few in all, and stopped when
   * its browser leaves, its hub goes, the person stops it or the relay closes. */
  private async waiting(
    what: string,
    hub: string,
    browser: Browser,
    work: (stop: AbortSignal) => Promise<Made>,
  ): Promise<Made> {
    if (this.asks.has(what)) throw new DeviceError(ASKING_WHY);
    if (this.asks.size >= ASKS_AT_ONCE) throw new DeviceError(BUSY_WHY);
    const stop = new AbortController();
    this.asks.set(what, { hub, browser, stop });
    try {
      return await work(stop.signal);
    } finally {
      this.asks.delete(what);
    }
  }

  /** The computer's own check, always. */
  private async confirm(text: string, stop: AbortSignal): Promise<void> {
    const answer = stop.aborted ? 'failed' : await this.host.confirm(text, stop);
    if (stop.aborted) throw new DeviceError(STOPPED_WHY);
    if (answer === 'unavailable') throw new DeviceError(CANNOT_ASK_WHY);
    if (answer !== 'confirmed') throw new DeviceError(NOT_CONFIRMED_WHY);
  }

  // ---- rooms and invites -------------------------------------------------------------------------------------------

  /** This computer's end of a home's room, whose control socket its caller opens. */
  private roomOf(home: Home): HomeRoom {
    const known = this.rooms.get(home.room);
    if (known !== undefined) return known;
    const { room: id, host } = home;
    const room: HomeRoom = new HomeRoom(
      this.host.hubAt(host),
      home,
      {
        opened: (connection, email) => this.safely(() => this.opened(room, connection, email)),
        lost: () => this.safely(() => this.lost(id)),
        reached: (up) =>
          log(up ? `${host}: this computer's room is there` : `${host}: this computer's room cannot be reached now`),
      },
      () => this.host.now(),
    );
    this.rooms.set(id, room);
    return room;
  }

  /** A device joined a room. It has something to say only to an open invite of that room, or as one of the devices the
   * room holds (0.22.0), and only under their email. */
  private opened(room: HomeRoom, connection: string, email: unknown): void {
    const window = [...this.windows.values()].find((each) => each.room === room);
    const home = this.homes.byRoom(room.id);
    const known = goodEmail(email) && (home?.owner === undefined || home.owner === ownerOf(room.id, email));
    if (known && window?.take(connection, email)) return;
    if (!known || home === undefined || !this.visits.take(home, room, connection, email)) room.drop(connection);
  }

  /** The hub has no such room any more: its devices stay in the list, marked so, and it is asked for the room no more.
   * It is never made again under that id: whoever knew it could have. */
  private lost(id: string): void {
    this.rooms.delete(id);
    const home = this.homes.byRoom(id);
    if (home === undefined || this.state !== 'started') return;
    log(`${home.host} no longer knows this computer`);
    const window = this.windows.get(home.hub);
    const name = this.host.saved()?.find((hub) => isHomeOf(home, hub))?.name ?? home.host;
    const why = home.devices.some(({ pending }) => !pending) ? lostWhy(name) : CLOSED_WHY;
    if (window?.room.id === id) void this.over(window, 'stopped', why);
    this.homes.hold(this.homes.all.map((each): Home => (each.room === id ? { ...each, lost: true } : each)));
    this.tellAll();
  }

  /** Ends an invite: its devices hear why, its browser hears `say` when the relay ends it, a device not added yet is
   * dropped, and a room that holds none ends. Settles once its devices heard it. */
  private over(window: InviteWindow, why: OverWhy, say?: string): Promise<void> {
    if (this.windows.get(window.hub) !== window) return Promise.resolve();
    this.windows.delete(window.hub);
    const ended = window.end(why);
    this.unsave(window);
    this.forget(window.room.id, ended);
    if (say === undefined || !this.host.browsers.includes(window.browser)) return ended;
    log(`${window.browser.name}: the invite for a device of ${window.address} ended: ${say}`);
    window.browser.link
      .request('inviteOver', { hub: window.hub, why: say })
      .catch((error: unknown) => log(`${window.browser.name}: the end of an invite was not heard:`, error));
    return ended;
  }

  /** A home that holds no device goes, with its room, its id and its key: the next invite makes new ones. */
  private forget(room: string, after?: Promise<unknown>): void {
    const home = this.homes.byRoom(room);
    if (home === undefined || home.devices.length > 0) return;
    this.homes.hold(this.homes.all.filter((each) => each !== home));
    this.end(home, after);
  }

  /** The device this invite was saving is not added. */
  private unsave(window: InviteWindow): void {
    if (window.saving === undefined) return;
    window.saving = undefined;
    this.homes.hold(this.homes.all.map((home) => (home.room === window.room.id ? withoutPending(home) : home)));
  }

  /** Ends a home's room on its hub, once `after` is done: what its devices were told must reach them first. A hub that
   * lost the room is not asked. */
  private end(home: Home, after?: Promise<unknown>): void {
    const heard = Promise.all([after, this.visits.ended(home.room)]);
    const room = this.rooms.get(home.room);
    if (room === undefined) return;
    void heard
      .then(() => room.end())
      .finally(() => {
        this.rooms.delete(home.room);
      });
  }

  /** Runs what a hub's word sets off: a failure of ours there is said, and ends nothing else. */
  private safely(work: () => void): void {
    try {
      work();
    } catch (error) {
      log('a message about a device was not taken:', error);
    }
  }

  // ---- the list ----------------------------------------------------------------------------------------------------

  /** The hub a page names by its id, saved now, and at `host` when it was read before. */
  private hubOf(id: unknown, host?: string): Hub {
    const hub = this.host.saved()?.find((each) => each.id === id);
    if (hub === undefined || (host !== undefined && hub.host !== host)) throw new DeviceError(GONE_WHY);
    return hub;
  }

  /** A device in the list. */
  private deviceOf(hub: Hub, credential: unknown): HeldDevice {
    const device = this.homes.byHub(hub)?.devices.find((each) => each.credential === credential && !each.pending);
    if (device === undefined) throw new DeviceError(NO_DEVICE_WHY);
    return device;
  }

  /** Changes one home, in the file first: a change that did not reach it is not made. */
  private keep(home: Home, change: Partial<Home>): void {
    try {
      this.homes.change(home, change);
    } catch (error) {
      log('the devices were not saved:', error);
      throw new DeviceError(NOT_SAVED_WHY);
    }
  }

  private tellAll(): void {
    for (const browser of this.host.browsers) this.host.sendPairings(browser);
    this.visits.changed();
  }
}

const knowsDevices = (browser: Browser): boolean => madeSince(browser.version, DEVICES_SINCE);

const isOf = (trust: Trust, home: Home, { credential }: HeldDevice): boolean =>
  trust.room === home.room && trust.credential === credential;
