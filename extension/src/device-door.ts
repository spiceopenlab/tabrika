// The devices' browser side (0.21.0): between the relay and the home page, as hub-door.ts is for the hubs. One invite at
// a time in this profile, what the relay passes of the devices that ask with it, the changes the person asks, and the
// devices this profile holds. The rules of an invite are device-invite.ts's, of what is held devices.ts's. Only the home
// page's own trusted click reaches the clicks' part here (home-door.ts): never a message of the relay's, an agent's or a
// web page's.
import { type DeviceInvite, type InviteEnd, openInvite, type Waiting } from './device-invite.js';
import { goodKey, newSecret, type PasskeyAlg } from './device-knock.js';
import {
  DEVICES_KEY,
  type DeviceName,
  deviceIn,
  followDevices,
  type HeldDevice,
  homeDevices,
  isNamed,
  isSame,
  type KeptDevices,
  keptDevicesIn,
  listedDevices,
  NO_DEVICES,
  nameOf,
  withCount,
  withDevice,
  withNewAgents,
  withNotHere,
  withoutDevice,
  withoutHub,
} from './devices.js';
import type { DeviceAction, DeviceResult, HomeAdding, HomeDevices, HomeSwitch } from './home.js';
import { plain } from './home-view.js';
import type { Device, DeviceChange, ExtensionMessage, Hub, Operations } from './protocol.js';

/** The longest reason the page shows. */
const WHY_MAX = 300;
/** How long the relay has to answer a change; and one it asks the computer about first, which waits a minute itself. */
const ASK_WAIT_MS = 30_000;
const CHECK_WAIT_MS = 120_000;
/** How long the page still says how an invite ended, and that a device was added: one opened later starts afresh, with no
 * dialog over what it is opened for. */
const OVER_SHOWS_MS = 5 * 60_000;
const ADDED_SHOWS_MS = 60_000;

const LATE = 'Tabrika did not answer. Look at your devices, then try again.';
const CUT_SHORT = 'Tabrika stopped before it answered. Look at your devices, then try again.';
const NOT_KEPT = 'This browser could not keep the device, so it was not added. Try again.';
const NOT_NOTED = 'This browser could not keep your answer. Try again.';
const NOT_SWITCHED = 'This browser could not keep the switch. Try again.';
const NOT_THE_ONE = 'Tabrika answered with another device, so nothing was added. Remove it, then add it again.';
const NO_INVITE = 'Tabrika did not answer as it should. Update it: run in a terminal: tabrika update';

/** The relay's answer to a change; `unsure`: none came, so what it did is not known until it lists the devices. */
type Answer = Omit<Operations['deviceChanged']['request'], 'ask'> & { unsure?: true };

/** The invite now, as the page shows it; `at`: when it ended, or added a device. */
type Adding = { hub: Hub } & (
  | { step: 'asking' }
  | { step: 'open'; invite: DeviceInvite; timer: ReturnType<typeof setTimeout>; saving?: string; failed?: string }
  | { step: 'saving'; name: string }
  | { step: 'added'; name: string; at: number }
  | { step: 'over'; end: InviteEnd; at: number }
);

/** What the devices need of the background (background.ts). */
export interface DevicesHost {
  connected(): boolean;
  send(message: ExtensionMessage): void;
  /** The hubs the relay lists that are on in this profile, by id; undefined while they are not known. */
  hubs(): Promise<ReadonlyMap<string, Hub> | undefined>;
  /** What the home page shows of the devices changed. */
  moved(): void;
}

export class Devices {
  private readonly host: DevicesHost;
  /** Every device of every hub, as the relay last listed them on this connection; undefined when it did not. */
  private listed: readonly Device[] | undefined;
  /** The relay is older than 0.21.0, and knows no device. */
  private older = false;
  /** It is 0.22.0 or later: a device may allow an agent through it. */
  private allows = false;
  /** What storage holds, once it was read. */
  private kept: KeptDevices | undefined;
  /** The changes of what is kept, one at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The changes the relay was asked and has not answered, by ask. */
  private readonly asks = new Map<string, (answer: Answer) => void>();
  private adding: Adding | undefined;
  /** The devices kept here that the relay has not answered for: its list does not name them yet. */
  private readonly holding = new Set<string>();
  /** The devices the relay was asked to change, by name. */
  private readonly changing = new Map<string, 'trust' | 'remove'>();
  /** The hubs whose switch for new agents waits for the computer's check, by id. */
  private readonly switching = new Set<string>();

  constructor(host: DevicesHost) {
    this.host = host;
  }

  // ---- the relay's messages ------------------------------------------------------------------------------------------

  /** The relay listed the devices (`devices`), or said by leaving them out that it cannot read them; an older one says
   * neither them nor its version. What is kept follows a list alone. */
  async heard({ relay, devices }: Pick<Operations['pairings']['request'], 'relay' | 'devices'>): Promise<void> {
    this.older = typeof relay !== 'string';
    this.allows = takesAllow(relay);
    const listed = listedDevices(devices);
    this.listed = listed;
    // one being added is in no list before the relay heard it is kept: this list may be of before that
    const safe = new Set(this.holding);
    this.host.moved();
    await this.change(async (kept) => {
      const hubs = await this.host.hubs();
      return listed === undefined || hubs === undefined
        ? kept
        : followDevices(kept, listed, new Set(hubs.keys()), safe);
    }).catch(devicesFailed); // what could not be written goes with the next list
    const hubs = await this.host.hubs();
    const { adding } = this;
    if ((adding?.step === 'asking' || adding?.step === 'open') && hubs?.has(adding.hub.id) === false)
      this.close(adding, 'gone');
  }

  /** The relay's link closed: the invite ends with it, and what was asked has no answer. */
  lost(): void {
    this.listed = undefined;
    this.older = false;
    this.allows = false;
    this.holding.clear();
    const { adding } = this;
    if (adding?.step === 'asking' || adding?.step === 'open') this.close(adding, 'away');
    for (const answer of [...this.asks.values()]) answer({ why: CUT_SHORT, unsure: true });
    this.asks.clear();
  }

  /** The relay answered a change. */
  answered({ ask, why, invite, device }: Operations['deviceChanged']['request']): void {
    const answer = this.asks.get(ask);
    if (answer === undefined) return;
    this.asks.delete(ask);
    if (why !== undefined) answer({ why: plain(String(why), WHY_MAX) });
    else answer({ ...(invite === undefined ? {} : { invite }), ...(device === undefined ? {} : { device }) });
  }

  /** A device opened a channel with the invite of this hub. */
  async hello({ hub, hello }: Operations['deviceHello']['request']): Promise<{ taken: boolean }> {
    const invite = this.inviteOf(hub);
    const taken = invite !== undefined && (await invite.hello(hello));
    this.follow();
    return { taken };
  }

  /** That device asks to be added. While what is kept here cannot be read, none is: it could be one held already. */
  async knock({ hub, knock }: Operations['deviceKnock']['request']): Promise<Operations['deviceKnock']['result']> {
    const invite = this.inviteOf(hub);
    const kept = invite === undefined ? undefined : await this.settled();
    if (invite === undefined || kept === undefined) return { taken: false };
    const known = (credential: string, key: string): boolean =>
      [...(this.kept?.list ?? []), ...(this.listed ?? [])].some(
        (each) => each.hub === hub && (each.credential === credential || each.key === key),
      );
    const answer = await invite.knock(knock, known);
    this.follow();
    this.host.moved();
    return answer;
  }

  /** The relay ended the invite of this hub itself. */
  over({ hub, why }: Operations['inviteOver']['request']): void {
    const { adding } = this;
    if (adding?.step === 'open' && adding.hub.id === hub) this.close(adding, { why: plain(String(why), WHY_MAX) });
  }

  // ---- the page ------------------------------------------------------------------------------------------------------

  /** The devices and the invite as the home page shows them, `on` being the hubs on here as it shows them. */
  async forPage(on: ReadonlySet<string>): Promise<{ devices: HomeDevices; adding: HomeAdding | undefined }> {
    const kept = (await this.settled()) ?? NO_DEVICES;
    this.follow();
    const up = this.host.connected();
    const list = homeDevices(kept, up ? this.listed : undefined, on).map((device) => {
      const asking = this.changing.get(nameOf(device));
      return asking === undefined ? device : { ...device, asking };
    });
    const how = !up ? undefined : this.older ? 'older' : this.listed === undefined ? 'unread' : undefined;
    // one that is on can always be switched off, whatever the relay is
    const newAgents = [...on].flatMap((hub): HomeSwitch[] => {
      const isOn = kept.newAgents.includes(hub);
      if (!kept.list.some((held) => held.hub === hub) || !(isOn || this.allows)) return [];
      return [{ hub, on: isOn, ...(this.switching.has(hub) ? { asking: true } : {}) }];
    });
    const devices: HomeDevices = {
      list,
      ...(how === undefined ? {} : { how }),
      ...(this.allows ? { allow: true } : {}),
      ...(newAgents.length === 0 ? {} : { newAgents }),
    };
    return { devices, adding: this.addingShown() };
  }

  private addingShown(): HomeAdding | undefined {
    const { adding } = this;
    if (adding === undefined) return undefined;
    const named = { hub: adding.hub.id, hubName: adding.hub.name };
    switch (adding.step) {
      case 'asking':
        return { ...named, step: 'asking' };
      case 'open': {
        const { invite, saving, failed } = adding;
        if (saving !== undefined) return { ...named, step: 'saving', name: saving };
        const shown = invite.shown();
        const until = new Date(invite.until).toISOString();
        return shown === undefined
          ? undefined
          : { ...named, step: 'open', until, ...shown, ...(failed === undefined ? {} : { failed }) };
      }
      case 'over':
        return Date.now() >= adding.at + OVER_SHOWS_MS ? undefined : { ...named, step: 'over', end: adding.end };
      case 'added':
        return Date.now() >= adding.at + ADDED_SHOWS_MS ? undefined : { ...named, step: 'added', name: adding.name };
      default:
        return { ...named, step: adding.step, name: adding.name };
    }
  }

  /** The person clicked something of the devices: done against how things stand now, whatever the page showed. */
  async clicked(action: DeviceAction): Promise<DeviceResult> {
    if (action.kind === 'deviceClose') return this.closed(action.hub);
    // off needs no one's word, and no relay
    if (action.kind === 'deviceNewAgents' && !action.on) return this.switchNewAgents(action.hub, false);
    if (!this.host.connected()) return 'down';
    const hub = await this.hubHere(action.hub);
    if (hub === undefined || this.older) return 'gone';
    if (action.kind === 'deviceInvite') return this.invite(hub);
    if (action.kind === 'deviceAdd') return this.add(action);
    if (action.kind === 'deviceNewAgents') return this.newAgentsOn(hub);
    const device = this.listed?.find(isNamed(action));
    if (device === undefined || this.changing.has(nameOf(device))) return 'gone';
    if (action.kind === 'deviceRemove')
      return this.whileChanging(device, 'remove', () => this.remove(device, action.stop));
    if (device.lost || (await this.settled())?.list.some((held) => isSame(held, device)) !== false) return 'gone';
    if (action.kind === 'deviceTrust') return this.whileChanging(device, 'trust', () => this.trust(hub, device));
    return (await this.tryChange((kept) => withNotHere(kept, device))) ? 'done' : { why: NOT_NOTED };
  }

  /** The person switched a hub off here: its invite ends, and this profile's devices of it go. */
  async hubOff(id: string): Promise<void> {
    const { adding } = this;
    if (adding?.hub.id === id && (adding.step === 'asking' || adding.step === 'open')) this.close(adding, 'off');
    await this.tryChange((kept) => withoutHub(kept, id)); // one it could not write goes with the relay's next list
  }

  private async hubHere(id: string): Promise<Hub | undefined> {
    return (await this.host.hubs())?.get(id);
  }

  // ---- the invite ----------------------------------------------------------------------------------------------------

  private inviteOf(hub: string): DeviceInvite | undefined {
    const { adding } = this;
    return adding?.step === 'open' && adding.hub.id === hub ? adding.invite : undefined;
  }

  /** The person clicked Add a device: one invite at a time, so another one ends. */
  private invite(hub: Hub): DeviceResult {
    const { adding } = this;
    if (adding?.step === 'saving') return 'gone';
    if (adding !== undefined) this.close(adding, 'stopped');
    const asking: Adding = { step: 'asking', hub };
    this.show(asking);
    void this.open(asking);
    return 'done';
  }

  /** The relay asks the hub, then the computer's check, and opens the invite's window; the page hears at once that it is
   * asked, and follows. */
  private async open(asking: Adding): Promise<void> {
    const { hub } = asking;
    const { why, unsure, invite: given } = await this.ask({ invite: { hub: hub.id } }, CHECK_WAIT_MS);
    if (this.adding !== asking) return; // the person stopped it, and the relay heard so
    const invite = given === undefined ? undefined : openInvite(hub, given, { now: Date.now, draw: newSecret });
    if (invite !== undefined) {
      const timer = setTimeout(() => this.follow(), invite.until - Date.now());
      this.show({ step: 'open', hub, invite, timer });
      return;
    }
    // no invite this one can use: a window the relay opened, or may still open, ends
    if (given !== undefined || unsure === true) this.say({ end: { hub: hub.id, why: 'stopped' } });
    this.close(asking, { why: why ?? NO_INVITE });
  }

  /** What the page shows of an invite that ended by itself follows it. */
  private follow(): void {
    const { adding } = this;
    if (adding?.step === 'open' && adding.invite.over !== undefined) this.close(adding, adding.invite.over);
  }

  /** The invite is over, and its secret forgotten; the relay hears it when it could not know, and stops the computer's
   * check if it still asks. The page says why, unless the person stopped it. */
  private close(adding: Adding, why: InviteEnd): void {
    if (adding.step === 'open') {
      clearTimeout(adding.timer);
      adding.invite.finish(why);
    }
    if (adding.step === 'open' || adding.step === 'asking') {
      const { id: hub } = adding.hub;
      if (why === 'tries' || why === 'devices') this.say({ end: { hub, why } });
      else if (why === 'stopped' || why === 'off' || why === 'gone') this.say({ end: { hub, why: 'stopped' } });
    }
    if (this.adding !== adding) return;
    this.show(why === 'stopped' ? undefined : { step: 'over', hub: adding.hub, end: why, at: Date.now() });
  }

  /** Cancel, or Close once it ended. */
  private closed(hub: string): DeviceResult {
    const { adding } = this;
    if (adding === undefined || adding.hub.id !== hub || adding.step === 'saving') return 'gone';
    this.close(adding, 'stopped');
    return 'done';
  }

  private show(adding: Adding | undefined): void {
    this.adding = adding;
    this.host.moved();
  }

  /** Add this device: the code is compared with what each device that waits shows, and the one it is of is saved only
   * when it is the one the page showed beside it. */
  private async add({ hub, code, knock }: Extract<DeviceAction, { kind: 'deviceAdd' }>): Promise<DeviceResult> {
    const { adding } = this;
    if (adding?.step !== 'open' || adding.hub.id !== hub || adding.saving !== undefined) return 'gone';
    const typed = adding.invite.type(code);
    this.follow();
    this.host.moved();
    if (typeof typed === 'string') return typed === 'over' ? 'gone' : typed;
    return typed.knock === knock ? this.save(adding, typed) : 'look';
  }

  /** Saves a device, in the one order that leaves none on one side alone: the relay writes it as not done yet, this
   * profile keeps the key of the ask it checked itself, and only then does the relay add it. The invite may end under
   * any of these steps, and nothing is added then. */
  private async save(
    adding: Extract<Adding, { step: 'open' }>,
    { knock, email, facts }: Waiting,
  ): Promise<DeviceResult> {
    const { hub, invite } = adding;
    const place = invite.place();
    if (place === undefined) return 'gone';
    const stands = (): boolean => {
      this.follow();
      return this.adding === adding;
    };
    const failed = (why: string): DeviceResult => {
      if (!stands()) return 'gone';
      delete adding.saving;
      adding.failed = why;
      this.host.moved();
      return { why };
    };
    delete adding.failed;
    adding.saving = facts.name;
    this.host.moved();
    const { why } = await this.ask({ save: { hub: hub.id, knock } });
    if (why !== undefined) return failed(why);
    if (!stands()) return 'gone';
    const { name, credential, key, shared } = facts;
    const alg = facts.alg as PasskeyAlg; // the invite took it for one of the two
    const added = new Date().toISOString();
    const device: HeldDevice = { hub: hub.id, ...place, credential, alg, key, name, email, shared, added, count: 0 };
    this.holding.add(nameOf(device));
    if (!(await this.tryChange((kept) => withDevice(kept, device)))) {
      this.holding.delete(nameOf(device));
      return failed(NOT_KEPT);
    }
    if (!stands()) {
      this.holding.delete(nameOf(device));
      await this.tryChange((kept) => withoutDevice(kept, device));
      return 'gone';
    }
    clearTimeout(adding.timer);
    invite.finish('added');
    const saving: Adding = { step: 'saving', hub, name };
    this.show(saving);
    const told = await this.toldHeld(device);
    if (this.adding === saving) {
      if (told.why === undefined) this.show({ step: 'added', hub, name, at: Date.now() });
      else this.close(saving, told.unsure === true ? 'unsure' : { why: told.why });
    }
    return told.why === undefined ? 'done' : { why: told.why };
  }

  /** Tells the relay this profile keeps a device, on which it adds it. Told why not, the device goes here too; but not
   * for a relay that did not answer: its next list says whether it heard. */
  private async toldHeld(device: DeviceName): Promise<Answer> {
    const { hub, credential } = device;
    const answer = await this.ask({ held: { hub, credential } });
    this.holding.delete(nameOf(device));
    if (answer.why !== undefined && answer.unsure !== true) await this.tryChange((kept) => withoutDevice(kept, device));
    return answer;
  }

  // ---- the devices ---------------------------------------------------------------------------------------------------

  private async whileChanging(
    device: Device,
    how: 'trust' | 'remove',
    make: () => Promise<DeviceResult>,
  ): Promise<DeviceResult> {
    this.changing.set(nameOf(device), how);
    this.host.moved();
    try {
      return await make();
    } finally {
      this.changing.delete(nameOf(device));
      this.host.moved();
    }
  }

  /** Yes, here too: once the computer's check passed, this profile keeps the key of a device added in another. It is the
   * device the person was shown, or none. */
  private async trust(hub: Hub, listed: Device): Promise<DeviceResult> {
    const { hub: id, credential } = listed;
    const { why, device } = await this.ask({ trust: { hub: id, credential } }, CHECK_WAIT_MS);
    if (why !== undefined) return { why };
    const given = deviceIn(device);
    const same = given !== undefined && isSame(given, listed) && given.name === listed.name;
    if (!same || given.email !== listed.email || !(await goodKey(given.alg, given.key))) return { why: NOT_THE_ONE };
    const { room, relayKey, key, name, email, shared, added } = given;
    const alg = given.alg as PasskeyAlg; // goodKey takes no other
    const held = {
      hub: id,
      host: hub.host,
      room,
      relayKey,
      credential,
      alg,
      key,
      name,
      email,
      shared,
      added,
      count: 0,
    };
    this.holding.add(nameOf(held));
    const kept = await this.tryChange((before) => withDevice(before, held));
    // switched off while the computer asked: its devices went, and this one with them
    if (!kept || (await this.hubHere(id)) === undefined) {
      this.holding.delete(nameOf(held));
      if (!kept) return { why: NOT_KEPT };
      await this.tryChange((before) => withoutDevice(before, held));
      return 'gone';
    }
    const told = await this.toldHeld(held);
    return told.why === undefined ? 'done' : { why: told.why };
  }

  /** Remove: the relay drops it for every profile, then this one does; with `stop`, the relay first ends the pairings it
   * allowed. */
  private async remove({ hub, credential }: Device, stop?: boolean): Promise<DeviceResult> {
    const { why } = await this.ask({ remove: { hub, credential, ...(stop === undefined ? {} : { stop }) } });
    if (why !== undefined) return { why };
    await this.tryChange((kept) => withoutDevice(kept, { hub, credential }));
    return 'done';
  }

  // ---- an Allow from a device (0.22.0): device-allows.ts -------------------------------------------------------------

  /** The device this profile holds of that name, as it keeps it itself and never as the relay says it; undefined when it
   * holds none, its hub is off or gone here, or the person is removing it now. */
  async held(name: DeviceName): Promise<HeldDevice | undefined> {
    if ((await this.hubHere(name.hub)) === undefined || this.changing.get(nameOf(name)) === 'remove') return undefined;
    return (await this.settled())?.list.find(isNamed(name));
  }

  /** The hub of a device this profile holds, on here. */
  hubOf(name: DeviceName): Promise<Hub | undefined> {
    return this.held(name).then((device) => (device === undefined ? undefined : this.hubHere(device.hub)));
  }

  /** Whether that hub's devices may allow an agent this profile does not know. */
  async newAgents(hub: string): Promise<boolean> {
    return (await this.settled())?.newAgents.includes(hub) === true;
  }

  /** Keeps the count this device's passkey answered with; false when it is gone, or counted as far meanwhile. Rejects
   * when it could not be kept. */
  async counted(device: HeldDevice, count: number): Promise<boolean> {
    let counted = false;
    await this.change((kept) => {
      const next = withCount(kept, device, count);
      counted = next !== undefined;
      return next ?? kept;
    });
    return counted;
  }

  /** The person switches it on: the relay asks the computer first, and this profile keeps the switch itself. */
  private async newAgentsOn(hub: Hub): Promise<DeviceResult> {
    if (!this.allows || this.switching.has(hub.id)) return 'gone';
    const kept = await this.settled();
    if (kept?.list.some((held) => held.hub === hub.id) !== true || kept.newAgents.includes(hub.id)) return 'gone';
    this.switching.add(hub.id);
    this.host.moved();
    try {
      const { why } = await this.ask({ newAgents: { hub: hub.id } }, CHECK_WAIT_MS);
      if (why !== undefined) return { why };
      // switched off, or its devices removed, while the computer asked: nothing is left to switch on
      if ((await this.hubHere(hub.id)) === undefined) return 'gone';
      const done = await this.switchNewAgents(hub.id, true);
      return done === 'done' && !(await this.newAgents(hub.id)) ? 'gone' : done;
    } finally {
      this.switching.delete(hub.id);
      this.host.moved();
    }
  }

  private async switchNewAgents(hub: string, on: boolean): Promise<DeviceResult> {
    return (await this.tryChange((kept) => withNewAgents(kept, hub, on))) ? 'done' : { why: NOT_SWITCHED };
  }

  // ---- asking the relay, and what is kept ----------------------------------------------------------------------------

  /** Tells the relay a change; the value its answer names. */
  private say(change: DeviceChange): string {
    const ask = crypto.randomUUID();
    this.host.send({ event: 'deviceChange', ask, change });
    return ask;
  }

  /** Asks the relay for a change, and waits for its answer, whether or not the page that asked stays. */
  private ask(change: DeviceChange, waitMs = ASK_WAIT_MS): Promise<Answer> {
    if (!this.host.connected()) return Promise.resolve({ why: CUT_SHORT, unsure: true });
    return new Promise((done) => {
      const ask = this.say(change);
      const late = setTimeout(() => {
        this.asks.delete(ask);
        done({ why: LATE, unsure: true });
      }, waitMs);
      this.asks.set(ask, (answer) => {
        clearTimeout(late);
        done(answer);
      });
    });
  }

  /** Changes what is kept, in turn: storage first, then what this worker goes by. */
  private change(make: (kept: KeptDevices) => KeptDevices | Promise<KeptDevices>): Promise<void> {
    const next = this.turn.then(async () => {
      const before = await this.read();
      const after = await make(before);
      if (JSON.stringify(after) === JSON.stringify(before)) return;
      await chrome.storage.local.set({ [DEVICES_KEY]: after });
      this.kept = after;
      this.host.moved();
    });
    this.turn = next.catch(() => {});
    return next;
  }

  /** A change the person waits for: whether it was kept. */
  private async tryChange(make: (kept: KeptDevices) => KeptDevices): Promise<boolean> {
    return this.change(make).then(
      () => true,
      (error: unknown) => {
        devicesFailed(error);
        return false;
      },
    );
  }

  /** What is kept, once what was under way landed; undefined while storage cannot be read. */
  private async settled(): Promise<KeptDevices | undefined> {
    await this.turn;
    if (this.kept === undefined) await this.read().catch(devicesFailed);
    return this.kept;
  }

  private async read(): Promise<KeptDevices> {
    if (this.kept === undefined) {
      const stored: Record<string, unknown> = await chrome.storage.local.get(DEVICES_KEY);
      this.kept ??= keptDevicesIn(stored[DEVICES_KEY]);
    }
    return this.kept;
  }
}

/** Whether a relay of this version passes a device's Allow on: 0.22.0 or later. */
function takesAllow(relay: string | undefined): boolean {
  const [, major, minor] = /^(\d+)\.(\d+)\./.exec(String(relay)) ?? [];
  return major !== undefined && (Number(major) > 0 || Number(minor) >= 22);
}

export function devicesFailed(error: unknown): void {
  console.warn('tabrika: what this browser keeps of the devices was not read or kept:', error);
}
