// A pairing link on a device that signed in (0.22.0): the person opens it there, or picks one that waits, reads what its
// agent asks, and allows it in one of the browsers that hold the device, or refuses it. The relay makes every check it
// makes for a link opened in a tab, and checks the passkey's answer over exactly what was allowed before the browser
// hears of it; the browser then checks all of it again by itself (extension/src/device-allows.ts).
//
// A link may be open in tabs and on devices at once, its agent may leave, and its hub, its device or its browser may go
// at any moment. So what waits reads how things stand again after it, one Allow is recorded at a time (allow-state.ts,
// `recordInTurn`), and the first answer wins: every other place hears whose it was. No log holds a code, a number or an
// answer of a passkey.
import { allowChallenge, isNonce, NONCE_AGAIN_MS, NONCE_MS } from '../../extension/src/device-allow.ts';
import { grantFrom } from '../../extension/src/pairing.ts';
import type { PairGrant } from '../../extension/src/protocol.ts';
import { assertionHolds } from '../../extension/src/webauthn.ts';
import { KEY_ASK_MS, refuseLink, tellAllowed } from './allow.ts';
import { OS_FAILED, osEnd } from './allow-check.ts';
import {
  type AllowState,
  closeAsk,
  type PairingAsk,
  placeOf,
  type RemoteAsk,
  type RemoteCard,
  recordInTurn,
  remoteAsk,
  type ShownWords,
  showCard,
} from './allow-state.ts';
import type { Browser } from './browser.ts';
import { browserNames, shownName, workingFor } from './device-home.ts';
import { type Drawn, endedWhy, type FailedWhy, LinkLook, type Told } from './device-look.ts';
import type { NoticeRequest } from './device-notices.ts';
import { FAILED_WHY, type TalkHome, type TalkLink, type TalkTaker } from './device-talk.ts';
import { isLater, keyOf, type Placed, partsOf, type Said, signingOf, type Visit } from './device-visit.ts';
import type { WriteRequest } from './device-writes.ts';
import { askAgain } from './first-contact.ts';
import { ago, type Request } from './home-room.ts';
import { CODE_TRIES } from './key-proof.ts';
import { ExtensionError } from './link.ts';
import { log } from './log.ts';
import { CODE_LOCKED, CODE_MS, type Pairing, PairingError } from './pairing.ts';

/** The most links one connection has open: a page shows one at a time. */
const LOOKS_MAX = 5;

/** What the links need of the devices that are in (device-visits.ts). */
export interface LinksHost {
  allow(): AllowState;
  now(): number;
  /** The device and its home as they are now; none once either is gone. */
  placed(visit: Visit): Placed | undefined;
  /** Asks its browsers again what each says of itself. */
  learn(visit: Visit): Promise<void>;
  /** An answer of its passkey did not hold. */
  wrong(visit: Visit): void;
  /** Keeps the count its passkey answered with. */
  count(visit: Visit, count: number): void;
}

/** A link as it waits now, with the device that looks at it. */
interface Waits extends Placed {
  pairing: Pairing;
  remote: RemoteAsk;
  /** The browsers that may take its Allow from this device, the best first. */
  takers: RemoteCard[];
}

/** A link that waits for a device; `known`: the name a browser that may take it knows its agent by. */
interface LinkWait {
  pairing: Pairing;
  remote: RemoteAsk;
  known?: string;
}

type LinkRequest = Exclude<Request, WriteRequest | NoticeRequest | { t: 'stop' | 'remove' }>;
type Allowed = Extract<Request, { t: 'allow' }>;

export class DeviceLinks {
  private readonly host: LinksHost;

  constructor(host: LinksHost) {
    this.host = host;
  }

  async asked(visit: Visit, request: LinkRequest): Promise<void> {
    if (request.t === 'open') return this.open(visit, request.link);
    const look = visit.looks.get(request.link);
    if (look === undefined) return;
    if (request.t === 'code') return this.code(look, request.typed);
    if (request.t === 'allow') return this.allow(look, request);
    if (request.t === 'refuse') return this.refuse(look);
    // new numbers, from browsers asked again whether they take a new agent
    await this.host.learn(visit);
    await this.refresh(look, true);
  }

  /** Its connection closed: the links go on without it. */
  left(visit: Visit): void {
    for (const look of [...visit.looks.values()]) this.close(look);
  }

  private close(look: LinkLook): void {
    look.turn += 1;
    look.visit.looks.delete(look.link);
    const ask = this.host.allow().asks.get(look.link);
    if (ask !== undefined) ask.surfaces = ask.surfaces.filter((surface) => surface !== look);
  }

  /** The links through this hub that nobody answered and this device may, as its page lists them. */
  waiting(visit: Visit): TalkHome['waiting'] {
    const placed = this.host.placed(visit);
    if (placed === undefined) return [];
    return this.waitingFor(placed, visit).map(({ pairing: { id, agent, codeUntil }, known }) => {
      return { link: id, agent: shownName(known ?? agent), until: codeUntil };
    });
  }

  /** The same for a device whose browsers said that of themselves to it, whether or not it has a connection now: what its
   * page lists, and what it is sent a notification of (device-notices.ts), is one rule. */
  waitingFor(placed: Placed, said: Said): LinkWait[] {
    return this.through(placed).flatMap(({ pairing, remote }): LinkWait[] => {
      const takers = this.takersOf(placed, said, remote, pairing);
      // before its agent came: a browser of this device's may take it, whatever the agent turns out to be
      const may = remote.met ? takers.length > 0 : this.maybe(said, remote);
      const known = takers.find(({ card }) => card.name !== undefined)?.card.name;
      return may ? [{ pairing, remote, ...(known === undefined ? {} : { known }) }] : [];
    });
  }

  /** The links through a device's hub that nobody answered, whoever may take them. */
  through({ home }: Placed): Pick<LinkWait, 'pairing' | 'remote'>[] {
    const { asks, host } = this.host.allow();
    return [...asks].flatMap(([link, { remote }]) => {
      const pairing = host.pairings.waitingOne(link);
      if (remote === undefined || pairing === undefined || pairing.remote?.host !== home.host) return [];
      return [{ pairing, remote }];
    });
  }

  /** Its browsers are others, or say otherwise: each link open on it is looked at again. */
  async moved(visit: Visit): Promise<void> {
    await Promise.all(
      [...visit.looks.values()].map(async (look) => {
        const pairing = this.host.allow().host.pairings.waitingOne(look.link);
        if (look.remote === undefined || pairing === undefined) return;
        await askAgain(this.host.allow(), pairing);
        await this.refresh(look);
      }),
    );
  }

  // ---- opening -----------------------------------------------------------------------------------------------------

  /** The person opens a link there: one the relay had not seen starts, with a tab's checks; one it holds is looked at,
   * by its own secret or, by its id alone, when this device sees it wait. */
  private async open(visit: Visit, link: TalkLink | { id: string }): Promise<void> {
    const { id } = link;
    const before = visit.looks.get(id);
    if (before !== undefined) this.close(before);
    const look = new LinkLook(visit, id, (...shown) => this.shown(...shown));
    visit.looks.set(id, look);
    const [oldest] = visit.looks.values();
    if (visit.looks.size > LOOKS_MAX && oldest !== undefined) this.close(oldest);
    look.say({ state: 'checking' });
    await this.host.learn(visit);
    const placed = this.host.placed(visit);
    if (!look.on || placed === undefined) return;
    const { pairings } = this.host.allow().host;
    if ('code' in link && !pairings.has(id) && (await this.start(look, link))) return;
    const found =
      'code' in link
        ? pairings.prompt(id, link.code).pairing
        : this.waiting(visit).some((each) => each.link === id)
          ? pairings.waitingOne(id)
          : undefined;
    // the link of another hub is that hub's devices' to answer
    if (found?.remote?.host !== placed.home.host) return look.say({ state: 'ended', why: 'unknown' });
    const ask = this.host.allow().asks.get(id);
    if (found.state !== 'waiting' || ask === undefined) return this.shown(look, found, {});
    if (!this.attach(look, ask, placed)) return look.say({ state: 'ended', why: 'unknown' });
    await askAgain(this.host.allow(), found);
    await this.refresh(look);
  }

  /** Whether the link was dealt with: it waits now, or the device heard why not. Not when it was opened somewhere else
   * meanwhile. */
  private async start(look: LinkLook, { id, code, agent, forMs, sites }: TalkLink): Promise<boolean> {
    const { host } = this.host.allow();
    const hubHost = (): string => {
      const placed = this.host.placed(look.visit);
      if (placed === undefined || !look.on) throw new PairingError(403, 'tabrika: the device that opened it is gone');
      return placed.home.host;
    };
    try {
      const started = await host.startLink(
        { id, code, remote: { agent, forMs, host: hubHost(), sites } },
        hubHost,
        (ask) => {
          ask.remote = remoteAsk(agent);
          const placed = this.host.placed(look.visit);
          if (placed !== undefined) this.attach(look, ask, placed);
        },
      );
      if (started !== 'waiting') look.say({ state: 'ended', why: started === 'gone' ? 'late' : 'unknown' });
      return true;
    } catch (error) {
      if (host.pairings.has(id)) return false;
      const status = error instanceof PairingError ? error.status : 0;
      // no word of a check that names a browser: its name holds an account
      log(
        `a link opened on a device was not taken${status === 0 ? ':' : ` (${status})`}`,
        ...(status === 0 ? [error] : []),
      );
      // the computer's own page says whose tabs or pairing are in the way, and the person sets it right there
      const until = new Date(this.host.now() + CODE_MS).toISOString();
      look.say(
        status === 409 ? { state: 'computer', agent, until, strangers: [] } : { state: 'ended', why: 'unknown' },
      );
      return true;
    }
  }

  /** The device shows the link from now on, and its browsers may be asked about it. */
  private attach(look: LinkLook, ask: PairingAsk, { home, device }: Placed): boolean {
    const { remote } = ask;
    if (remote === undefined) return false;
    const key = { room: home.room, credential: device.credential };
    if (!remote.devices.some((each) => placeOf(each) === placeOf(key))) remote.devices.push(key);
    ask.surfaces.push(look);
    look.remote = remote;
    return true;
  }

  // ---- how it stands -----------------------------------------------------------------------------------------------

  /** The link moved on, wherever that was: the device hears how it stands. */
  private shown(look: LinkLook, pairing: Pairing | undefined, words: ShownWords): void {
    if (pairing?.state !== 'waiting' || words.letGo) look.say(this.over(look, pairing, words));
    else this.refresh(look).catch((error: unknown) => log('a device was not told how a link stands:', error));
  }

  /** How a link that waits no more is told. */
  private over(look: LinkLook, pairing: Pairing | undefined, { by, letGo }: ShownWords): Told {
    if (pairing === undefined) return { state: 'ended', why: 'unknown' };
    if (letGo) return this.elsewhere(look, pairing);
    // the computer's own check said no: refused there
    if (pairing.state === 'refused' || pairing.why === OS_FAILED)
      return { state: 'refused', ...(by === undefined || look.mine ? {} : { by }) };
    if (pairing.install === undefined) return { state: 'ended', why: endedWhy(pairing) };
    return this.answered(look, pairing);
  }

  /** It was allowed: in a browser of this device's, the device hears which and for what; in another, only that. */
  private answered(look: LinkLook, pairing: Pairing): Told {
    const placed = this.host.placed(look.visit);
    const from = look.mine ? undefined : pairing.device?.name;
    const said = {
      state: look.mine ? ('allowed' as const) : ('answered' as const),
      agent: shownName(pairing.knownAs ?? pairing.agent),
      ...(from === undefined ? {} : { by: from }),
    };
    if (placed === undefined || !workingFor(placed, this.host.allow()).includes(pairing)) return said;
    const { id, install = '', until, sites, writeAllowed } = pairing;
    const browser = browserNames(placed, look.visit).get(install);
    return {
      ...said,
      pairing: id,
      ...(browser === undefined ? {} : { browser }),
      ...(until === undefined ? {} : { until }),
      ...(sites === undefined ? {} : { sites }),
      ...(writeAllowed === undefined ? {} : { writeNow: writeAllowed }),
    };
  }

  /** No browser takes it from this device: those that know nothing of its agent, and the computer to open it on. */
  private elsewhere({ visit, remote }: LinkLook, { agent, codeUntil }: Pairing): Told {
    const strangers = [...visit.facts]
      .filter(([browser]) => remote?.strangers.has(browser))
      .map(([, { name }]) => name);
    return { state: 'computer', agent, until: codeUntil, strangers };
  }

  private async refresh(look: LinkLook, renew = false): Promise<void> {
    const waits = this.read(look);
    if (waits === undefined) return;
    look.turn += 1;
    const { turn } = look;
    const { pairing, remote, takers } = waits;
    if (!remote.met)
      return look.say(this.maybe(look.visit, remote) ? { state: 'checking' } : this.elsewhere(look, pairing));
    if (takers.length === 0) return look.say(this.elsewhere(look, pairing));
    await Promise.all(takers.map(({ browser }) => this.number(look, waits, browser, renew)));
    const now = this.read(look);
    if (now === undefined || turn !== look.turn) return;
    const told = now.takers.flatMap((taker): TalkTaker[] => {
      const [newest] = look.numbers(taker.browser);
      if (newest === undefined || ago(this.host.now(), newest.at) >= NONCE_MS) return [];
      const { name, since } = taker.card;
      const known =
        name === undefined ? {} : { known: { name: shownName(name), since: timeOf(since, pairing.created) } };
      return [{ browser: look.visit.idOf(taker.browser.install), ...known, nonce: newest.nonce }];
    });
    if (told.length === 0) return look.say(this.elsewhere(look, pairing));
    look.say(this.opened(look, now, told));
  }

  private opened(look: LinkLook, { pairing, remote, takers }: Waits, told: TalkTaker[]): Told {
    const { agent, codeUntil, sites = [], forMs } = pairing;
    const typed = remote.typedOn.has(placeOf(look.visit));
    const code = !takers.some(({ card }) => card.needsCode)
      ? 'none'
      : typed
        ? 'right'
        : look.wrong
          ? 'wrong'
          : 'needed';
    const { left } = remote.code;
    return {
      ...{ state: 'open', agent, agentKey: remote.proof?.agentFingerprint ?? '', until: codeUntil, sites, forMs },
      ...{ takers: told, code },
      ...(left < CODE_TRIES && (code === 'needed' || code === 'wrong') ? { triesLeft: left } : {}),
      ...(look.failed === undefined ? {} : { failed: look.failed }),
    };
  }

  /** A new number of a browser's for the next Allow, unless the last is young. */
  private async number(look: LinkLook, { home, device }: Waits, browser: Browser, renew: boolean): Promise<void> {
    const at = this.host.now();
    const [newest] = look.numbers(browser);
    if (!renew && newest !== undefined && ago(at, newest.at) < NONCE_AGAIN_MS) return;
    const args = { hub: home.hub, credential: device.credential, link: look.link };
    const answer: unknown = await browser.link.request('deviceNonce', args, this.askMs).catch(() => undefined);
    const { nonce } = partsOf(answer);
    if (isNonce(nonce)) look.keep(browser, { nonce, at });
  }

  /** The link while it waits, and its device while it is there. */
  private read(look: LinkLook): Waits | undefined {
    const { visit, link, remote } = look;
    const placed = this.host.placed(visit);
    const { asks, host } = this.host.allow();
    const pairing = host.pairings.waitingOne(link);
    if (!look.on || placed === undefined || pairing === undefined || remote === undefined) return undefined;
    if (asks.get(link)?.remote !== remote) return undefined;
    return { ...placed, pairing, remote, takers: this.takersOf(placed, visit, remote, pairing) };
  }

  /** Whether a browser of this device's may take a link whose agent has not come yet. */
  private maybe({ facts }: Said, { shared, takers }: RemoteAsk): boolean {
    return shared ? facts.size > 0 : takers.some(({ browser }) => facts.has(browser));
  }

  /** The browsers that may take a link's Allow from this device: connected, holding it, its hub on there; and each knows
   * the agent, or lets a device allow a new one whose name is like no saved agent's. */
  private takersOf({ device }: Placed, { facts }: Said, { takers }: RemoteAsk, { sites }: Pairing): RemoteCard[] {
    if (sites === undefined) return [];
    return takers.filter(({ browser, card }) => {
      const said = facts.get(browser);
      if (said === undefined || !device.installs.includes(browser.install) || !this.isHere(browser)) return false;
      if (card.agentKey === undefined || card.noKey || card.forgotten || !card.open || card.clashWith !== undefined)
        return false;
      return card.name !== undefined || said.newAgents;
    });
  }

  private isHere(browser: Browser): boolean {
    return this.host.allow().host.browsers.includes(browser);
  }

  private get askMs(): number {
    return this.host.allow().host.options.keyAskMs ?? KEY_ASK_MS;
  }

  // ---- the person's answer -----------------------------------------------------------------------------------------

  /** The agent's code, typed there: right for this device alone, and its tries are the link's. */
  private async code(look: LinkLook, typed: string): Promise<void> {
    const waits = this.read(look);
    if (waits === undefined) return;
    const { pairing, remote, takers } = waits;
    const place = placeOf(look.visit);
    if (!remote.met || remote.typedOn.has(place) || !takers.some(({ card }) => card.needsCode))
      return this.refresh(look);
    const result = remote.code.typed(typed);
    look.wrong = result !== 'matched';
    if (result === 'matched') remote.typedOn.add(place);
    if (result !== 'locked') return showCard(this.host.allow(), pairing);
    log(`${pairing.agent}: three wrong codes; the remote link ends`);
    await this.host.allow().host.endPairing(pairing, CODE_LOCKED);
  }

  private async refuse(look: LinkLook): Promise<void> {
    const waits = this.read(look);
    if (waits === undefined || !look.live) return;
    log(`${waits.pairing.agent}: refused from ${waits.device.name}`);
    look.mine = true;
    await refuseLink(this.host.allow(), waits.pairing, waits.device.name);
  }

  /** The person's Allow: what may be read here is checked first, the passkey's answer last, and then its browser is
   * asked, one Allow of a link at a time. */
  private async allow(look: LinkLook, asked: Allowed): Promise<void> {
    const waits = this.read(look);
    if (waits === undefined) return; // it is over, and the device heard so
    const { pairing, device, home } = waits;
    const taker = this.takerOf(look, waits, asked);
    if (typeof taker === 'string') return this.fail(look, taker);
    const grant = grantFrom({ sites: pairing.sites ?? [], askedForMs: pairing.forMs, writeNow: true }, asked.grant);
    if (grant === undefined) return this.fail(look, 'grant');
    let signed: { drawn: Drawn; count: number } | undefined;
    for (const drawn of look.numbers(taker.browser)) {
      const { name, assertion } = asked;
      const allow = {
        ...{ link: pairing.id, agent: pairing.agent, agentKey: taker.card.agentKey ?? '', nonce: drawn.nonce, grant },
        ...(name === undefined ? {} : { name }),
      };
      const challenge = await allowChallenge(signingOf(look.visit, home), allow);
      const held = await assertionHolds(keyOf(device), home.host, challenge, assertion);
      if (held !== undefined) signed = { drawn, count: held.count };
      if (signed !== undefined) break;
    }
    if (signed === undefined) {
      this.fail(look, 'passkey');
      this.host.wrong(look.visit);
      return;
    }
    const { drawn, count } = signed;
    if (ago(this.host.now(), drawn.at) >= NONCE_MS) return this.fail(look, 'late');
    await recordInTurn(waits.remote, () => this.record(look, waits, { asked, taker, grant, drawn, count }));
  }

  /** The browser it names, when it may take this Allow; else why not. */
  private takerOf(look: LinkLook, waits: Waits, { browser: id, name }: Allowed): RemoteCard | FailedWhy {
    const { visit } = look;
    const taker = waits.takers.find(({ browser }) => visit.idOf(browser.install) === id);
    // it closed, or it is there and takes this agent no more
    if (taker === undefined)
      return [...visit.facts.keys()].some(({ install }) => visit.idOf(install) === id) ? 'changed' : 'browser';
    const { card } = taker;
    if (card.needsCode && !waits.remote.typedOn.has(placeOf(visit))) return 'changed';
    // a new agent is kept under a name, and one the browser knows has its own
    return (card.name === undefined) === (name === undefined) ? 'name' : taker;
  }

  /** Records an Allow whose passkey holds, once its browser took it: nothing is, if anything it stands on changed. */
  private async record(
    look: LinkLook,
    { pairing, remote, device, home }: Waits,
    {
      asked,
      taker,
      grant,
      drawn,
      count,
    }: { asked: Allowed; taker: RemoteCard; grant: PairGrant; drawn: Drawn; count: number },
  ): Promise<void> {
    const { visit, link } = look;
    const allow = this.host.allow();
    const { browser, card } = taker;
    /** Whether it still waits as it did, and why not when it is not over. */
    const stands = (): 'over' | FailedWhy | undefined => {
      const now = this.host.placed(visit);
      if (allow.asks.get(link)?.remote !== remote || allow.host.pairings.waitingOne(link) !== pairing) return 'over';
      if (now?.device.key !== device.key) return 'over';
      if (!this.isHere(browser)) return 'browser';
      if (!this.takersOf(now, visit, remote, pairing).includes(taker)) return 'changed';
      return isLater(count, now.device) ? undefined : 'passkey';
    };
    const before = stands();
    if (before !== undefined) return before === 'over' ? undefined : this.fail(look, before);
    const { name, assertion } = asked;
    look.spend(browser, drawn);
    const answer: unknown = await browser.link
      .request(
        'deviceAllow',
        {
          ...{ hub: home.hub, credential: device.credential, link, h: visit.h, grant, nonce: drawn.nonce, assertion },
          ...(name === undefined ? {} : { name }),
        },
        this.askMs,
      )
      // it answered: its hub was switched off, or it holds the device no more; else it closed, or said nothing in time
      .catch((error: unknown) => (error instanceof ExtensionError ? { taken: false, why: 'changed' } : undefined));
    const { taken, why } = partsOf(answer);
    if (taken !== true) {
      const known = FAILED_WHY.find((each) => each === why) ?? 'browser';
      this.fail(look, known);
      if (known === 'passkey') this.host.wrong(visit);
      return;
    }
    const after = stands();
    if (after !== undefined) return after === 'over' ? undefined : this.fail(look, after);
    // nothing waits from here to the last word: one answer is recorded, and it is this one
    const called = visit.facts.get(browser)?.name ?? browser.link.browser;
    const result = allow.host.pairings.answerTo(pairing, true, browser.install, browser.name, grant, {
      ...(card.agentKey === undefined ? {} : { agentKey: card.agentKey }),
      knownAs: card.name ?? name ?? pairing.agent,
      device: { credential: device.credential, name: device.name },
    });
    if (result.state !== 'allowed') return this.fail(look, 'grant');
    this.host.count(visit, count);
    look.mine = true;
    allow.host.confirmRemote(pairing);
    // a prompt of the computer's about a tab's Allow of it stops
    osEnd(allow, link);
    for (const surface of closeAsk(allow, link)) surface.show(link, 'used', pairing, { by: device.name });
    log(
      `${pairing.agent}: paired with ${called} through ${home.host} until ${pairing.until}, allowed from ${device.name}`,
    );
    tellAllowed(allow, browser, pairing, called);
  }

  /** Nothing was recorded: the device hears why, with new numbers where one was used. When a browser takes the agent no
   * more, all of them are asked again what they take now, so that the device is offered no such browser. */
  private fail(look: LinkLook, why: FailedWhy): void {
    look.failed = why;
    const asked = why === 'changed' ? this.host.learn(look.visit) : Promise.resolve();
    asked
      .then(() => this.refresh(look))
      .catch((error: unknown) => log('a device was not told how a link stands:', error));
  }
}

/** A time as a device reads it. */
function timeOf(since: string | undefined, other: string): string {
  const at = Date.parse(since ?? '');
  return Number.isNaN(at) ? other : new Date(at).toISOString();
}
