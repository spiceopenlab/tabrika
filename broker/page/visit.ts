// The hub's page on a device that was added (0.22.0), once the computer let it in (entry.ts): the agent's link it was
// opened with, the person's answer to it, the agents that work, and the other devices. What a passkey signs is ask.ts's,
// of exactly what the page shows at the click, and is made before that click, since a browser refuses a passkey asked
// later. An answer that comes for an ask that changed meanwhile goes nowhere. The first changes of the agents it allowed
// are writes.ts's (0.23.0). It draws nothing, so Node runs every rule.
import type { Bytes } from '../../extension/src/bytes.ts';
import { allowChallenge, allowText, NONCE_AGAIN_MS, removeChallenge } from '../../extension/src/device-allow.ts';
import { type PageChange, type RemoteLink, remoteLinkText } from '../../extension/src/pairing.ts';
import type { TalkAsk, TalkHome, TalkLink } from '../../src/relay/device-talk.ts';
import { type Asked, allowed, changed, changedAll, cutOff, heard, isStale, lookedAt, picked, typed } from './ask.ts';
import { Entry, type Place, type Told, type World } from './entry.ts';
import { type Noticed, Notices } from './notices.ts';
import { answerOf } from './passkey.ts';
import { type Waiting, Writes } from './writes.ts';

/** How long the computer may take to do what a stop or a removal asks. */
const DONE_MS = 10_000;
/** A list that just changed answers no press for this long: it may have moved under the person's finger. */
const LIST_ARM_MS = 1_000;
/** Numbers younger than this are not asked for again as the page is looked at. */
const YOUNG_MS = 5_000;

/** The question whether to take another device off the list. `failed`: the last try did not count. */
export interface Removing {
  credential: string;
  name: string;
  busy: boolean;
  failed: boolean;
}

/** All the page draws from. `link`: whether the computer is heard now; `about`: the link it is about, by the name its
 * agent gives and, once known, when it ends; `copy`: that link is there to copy; `asked`: it is open; `ask`: how it
 * stands in any other state; `mine`: the person refused it here; `over`: the agent it allowed works no more, stopped
 * here or not; `stopping`: the pairings asked to stop; `armsAt`: when the lists answer a press; `writes`: the first changes
 * the page asks about, or says how they ended; `notices`: how this device's notifications stand. */
export interface Visited {
  place: Place;
  link: Entry['link'];
  host: string;
  email?: string;
  about?: { agent: string; until?: string };
  copy: boolean;
  home?: TalkHome;
  asked?: Asked;
  ask?: TalkAsk;
  mine: boolean;
  over?: 'stopped' | 'finished';
  stopping: ReadonlySet<string>;
  removing?: Removing;
  armsAt: number;
  writes: Waiting;
  notices?: Noticed;
}

const untilOf = ({ until }: { until?: string }): { until?: string } => (until === undefined ? {} : { until });

export class Visit {
  readonly #world: World;
  readonly #draw: (visited: Visited) => void;
  readonly #entry: Entry;
  readonly #writes: Writes;
  readonly #notices: Notices;
  /** The link this page was opened with, and the one it is about now: `open` is what to say of it. */
  #given: RemoteLink | undefined;
  #current: { id: string; open: TalkLink | { id: string }; agent: string; until?: string } | undefined;
  #home: TalkHome | undefined;
  #asked: Asked | undefined;
  /** The open ask of a connection that is over: the person's choices, for when the computer says it again. */
  #before: Asked | undefined;
  #ask: TalkAsk | undefined;
  #mine = false;
  #live = false;
  #over: Visited['over'];
  readonly #stopping = new Set<string>();
  #removing: Removing | undefined;
  /** What the passkey signs to allow what the page shows, and to take a device off. */
  #ready: { text: string; challenge?: Bytes } | undefined;
  #removal: Bytes | undefined;
  #lists = '';
  #armsAt = 0;
  /** The ask changed while nobody looked. */
  #unseen = false;
  /** New numbers were asked and did not come yet. */
  #asksNumbers = false;
  #noFresh = (): void => undefined;

  constructor(world: World, draw: (visited: Visited) => void) {
    this.#world = world;
    this.#draw = draw;
    this.#entry = new Entry(world, {
      told: (message) => this.#told(message),
      cut: () => this.#cut(),
      settled: () => this.#settled(),
      show: () => this.show(),
    });
    this.#writes = new Writes({
      now: () => world.now(),
      later: (ms, work) => world.later(ms, work),
      seen: () => world.seen(),
      signing: () => this.#entry.signing,
      confirm: (challenge, credential) => this.#entry.confirm(challenge, credential),
      forget: () => this.#entry.forget(),
      touch: () => this.#entry.touch(),
      say: (message) => this.#entry.say(message),
      show: () => this.show(),
    });
    this.#notices = new Notices({
      browser: world.notices,
      later: (ms, work) => world.later(ms, work),
      seen: () => world.seen(),
      signing: () => this.#entry.signing,
      touch: () => this.#entry.touch(),
      unwanted: (room) => world.kept.noticesOff(room),
      wanted: (room, on) => world.kept.wantNotices(room, on),
      tell: (message) => this.#entry.tell(message),
      show: () => this.show(),
    });
  }

  // ---- the way in --------------------------------------------------------------------------------------------------

  /** Reads the link this tab keeps, then looks for the computer. */
  async start(): Promise<void> {
    this.#given = this.#world.kept.link();
    if (this.#given !== undefined) {
      const { sites, ...link } = this.#given;
      if (sites === undefined) {
        // nothing can be done with it here: this tab's next page shows the agents
        this.#world.kept.forgetLink();
        return this.#entry.stop('old-link');
      }
      this.#current = { id: link.id, open: { ...link, sites }, agent: link.agent };
    }
    await this.#entry.start();
  }

  find = (): Promise<void> => this.#entry.find();
  enter = (): Promise<void> => this.#entry.enter();
  again = (): Promise<void> => this.#entry.again();
  other = (): void => this.#entry.other();

  /** The page is looked at again, or the network is back: it connects at once, or makes the ask's numbers new. */
  async wake(): Promise<void> {
    await this.#entry.wake();
    const [asked, now] = [this.#asked, this.#world.now()];
    if (!this.#entry.in) return;
    this.#writes.wake();
    this.#notices.wake();
    if (asked === undefined) return this.show();
    if (this.#unseen && asked.doing === undefined) this.#asked = lookedAt(asked, now);
    this.#unseen = false;
    if (now - asked.numbersAt >= YOUNG_MS) this.#fresh(0);
    this.show();
  }

  // ---- the person's choices ----------------------------------------------------------------------------------------

  change(change: PageChange): void {
    this.#edit((asked) => changed(asked, change));
  }
  changeAll(access: 'read' | 'off'): void {
    this.#edit((asked) => changedAll(asked, access));
  }
  pick(browser: string): void {
    const [home, { host }] = [this.#home, this.#world];
    if (home !== undefined) this.#edit((asked) => picked(asked, browser, home, host, this.#world.now()));
  }
  type(text: string): void {
    if (this.#asked === undefined || !this.#entry.in) return;
    const { asked, send } = typed(this.#asked, text);
    this.#edit(() => asked);
    if (send !== undefined) this.#entry.say({ t: 'code', link: asked.ask.link, typed: send });
  }

  #edit(work: (asked: Asked) => Asked): void {
    if (this.#asked === undefined || !this.#entry.in) return;
    this.#entry.touch();
    this.#asked = work(this.#asked);
    this.show();
  }

  // ---- the person's answer -----------------------------------------------------------------------------------------

  /** The person's click on Allow: the passkey signs exactly what the page shows now, and that is all that is sent. The
   * browser is asked before anything else happens. */
  async allow(): Promise<void> {
    const [asked, signing] = [this.#asked, this.#entry.signing];
    const what = asked === undefined ? undefined : allowed(asked, this.#world.now());
    if (asked === undefined || signing === undefined || what === undefined) return;
    this.#entry.touch();
    const { credential, h } = signing;
    const { text, challenge } = this.#ready ?? {};
    const asking =
      challenge !== undefined && text === allowText(signing, what)
        ? this.#entry.confirm(challenge, credential)
        : allowChallenge(signing, what).then((made) => this.#entry.confirm(made, credential));
    this.#asked = { ...asked, doing: 'confirm', failed: undefined, changed: false };
    this.show();
    const answer = await asking;
    const after = this.#asked;
    if (this.#entry.signing?.h !== h || after?.ask.link !== what.link || after.doing !== 'confirm') return;
    const assertion = answer === undefined ? undefined : answerOf(answer);
    if (assertion === undefined || after.sees !== asked.sees) {
      const failed = assertion === undefined ? 'passkey' : 'moved';
      this.#asked = { ...after, doing: undefined, failed, changed: false };
      return this.show();
    }
    this.#asked = { ...after, doing: 'allow' };
    this.show();
    const { link, grant, name } = what;
    const kept = { link, browser: asked.browser, grant, ...(name === undefined ? {} : { name }) };
    this.#entry.say({ t: 'allow', ...kept, assertion });
  }

  /** The person's click on Refuse, of an open ask or of one whose agent has not come yet. */
  refuse(): void {
    const [asked, ask] = [this.#asked, this.#ask];
    if (!this.#entry.in || this.#mine || asked?.doing !== undefined) return;
    if (asked === undefined && ask?.state !== 'checking') return;
    this.#entry.touch();
    this.#mine = true;
    if (asked !== undefined) this.#asked = { ...asked, doing: 'refuse' };
    this.show();
    this.#entry.say({ t: 'refuse', link: asked?.ask.link ?? ask?.link ?? '' });
  }

  /** The person's click about an agent's first change on a site: their passkey allows it, or it stays at Read. */
  allowChange = (pairing: string, site: string): Promise<void> => this.#writes.allow(pairing, site);
  keepChange = (pairing: string, site: string): void => this.#writes.keep(pairing, site);

  /** The person's click on the switch of the notifications. */
  notices = (on: boolean): void => this.#notices.turn(on);

  /** The person's click on a link that waits: the page shows it. */
  open(link: string): void {
    const waits = this.#home?.waiting.find((each) => each.link === link);
    if (!this.#entry.in || waits === undefined) return;
    this.#entry.touch();
    this.#leave();
    this.#current = { id: link, open: { id: link }, agent: waits.agent, until: waits.until };
    this.show();
    this.#entry.say({ t: 'open', link: { id: link } });
  }

  /** The person's click: this link is left as it stands, and the page shows all there is. */
  async list(): Promise<void> {
    if (this.#asked !== undefined || this.#entry.place.at !== 'in') return;
    this.#entry.touch();
    this.#leave();
    if (this.#entry.in) this.show();
    else await this.#entry.again();
  }

  #leave(): void {
    this.#world.kept.forgetLink();
    this.#given = this.#current = this.#asked = this.#before = this.#ask = this.#over = undefined;
    this.#mine = this.#live = this.#unseen = false;
    this.#noFresh();
  }

  /** The person's click on Stop, for each of these pairings. */
  stop(pairings: readonly string[]): void {
    if (!this.#entry.in) return;
    this.#entry.touch();
    for (const pairing of pairings.filter((each) => !this.#stopping.has(each))) {
      this.#stopping.add(pairing);
      this.#entry.say({ t: 'stop', pairing });
    }
    this.#world.later(DONE_MS, () => {
      for (const pairing of pairings) this.#stopping.delete(pairing);
      this.show();
    });
    this.show();
  }

  // ---- another device ----------------------------------------------------------------------------------------------

  /** The question whether to take another device off, and its answer: No, or the person's passkey. */
  askRemoval(credential: string): void {
    const device = this.#home?.devices.find((each) => each.credential === credential && !each.own);
    const signing = this.#entry.signing;
    if (device === undefined || signing === undefined) return;
    this.#entry.touch();
    this.#removing = { credential, name: device.name, busy: false, failed: false };
    this.#removal = undefined;
    void removeChallenge(signing, credential).then((made) => {
      if (this.#removing?.credential === credential) this.#removal = made;
    });
    this.show();
  }
  keepDevice(): void {
    if (this.#removing?.busy === true) this.#entry.forget();
    this.#removing = undefined;
    this.show();
  }
  async remove(): Promise<void> {
    const [removing, removal, signing] = [this.#removing, this.#removal, this.#entry.signing];
    if (removing === undefined || removing.busy || removal === undefined || signing === undefined) return;
    this.#entry.touch();
    const asking = this.#entry.confirm(removal, signing.credential);
    const busy = { ...removing, busy: true, failed: false };
    this.#removing = busy;
    this.show();
    const answer = await asking;
    if (this.#removing !== busy) return;
    const failed = (): void => {
      if (this.#removing !== busy) return;
      this.#removing = { ...removing, busy: false, failed: true };
      this.show();
    };
    const assertion = answer === undefined ? undefined : answerOf(answer);
    if (assertion === undefined) return failed();
    this.#entry.say({ t: 'remove', credential: removing.credential, assertion });
    this.#world.later(DONE_MS, failed);
  }

  /** The link this page was opened with, as the agent sent it. */
  linkText(): string | undefined {
    return this.#given === undefined ? undefined : remoteLinkText(this.#given, this.#world.host);
  }

  // ---- what the computer says --------------------------------------------------------------------------------------

  #told(message: Told): void {
    if (message.t === 'ask') {
      this.#hasAsk(message.ask);
      return;
    }
    const { t: _t, ...home } = message;
    const first = this.#home === undefined;
    this.#hasHome(home);
    if (first && this.#current !== undefined) this.#entry.say({ t: 'open', link: this.#current.open });
  }

  #hasHome(home: TalkHome): void {
    const lists = JSON.stringify([
      home.waiting.map(({ link }) => link),
      home.working.map(({ pairing }) => pairing),
      home.devices.map(({ credential }) => credential),
    ]);
    if (lists !== this.#lists) this.#armsAt = this.#world.now() + LIST_ARM_MS;
    this.#lists = lists;
    this.#home = home;
    this.#writes.heard(home);
    this.#stands(home);
    if (home.devices.every(({ credential }) => credential !== this.#removing?.credential)) this.#removing = undefined;
    // an open ask is drawn with the browsers' names, which are this list's
    if (this.#asked !== undefined) this.#open(this.#asked.ask);
    this.#notices.heard(home);
    this.show();
  }

  /** Whether the agent the page's link allowed works still. */
  #stands({ working }: TalkHome): void {
    const { pairing } = { pairing: undefined, ...this.#ask };
    if (pairing === undefined || this.#over !== undefined) return;
    const live = working.some((each) => each.pairing === pairing);
    if (!live && this.#stopping.has(pairing)) this.#over = 'stopped';
    else if (!live && this.#live) this.#over = 'finished';
    this.#live = live;
  }

  #hasAsk(ask: TalkAsk): void {
    const current = this.#current;
    if (ask.link !== current?.id) return; // of a link the person left
    if ('agent' in ask) current.agent = ask.agent;
    if ('until' in ask && ask.until !== undefined) current.until = ask.until;
    // the computer holds it now: another connection finds it there, and a page loaded again does not start it over
    if (ask.state !== 'checking') this.#world.kept.forgetLink();
    if (ask.state === 'open') {
      this.#ask = undefined;
      this.#asksNumbers = false;
      this.#open(ask);
      this.#fresh();
    } else {
      if (this.#asked?.doing === 'confirm') this.#entry.forget();
      this.#asked = undefined;
      if (ask.state !== 'checking') this.#before = undefined;
      this.#ask = ask;
      this.#noFresh();
      if (this.#home !== undefined) this.#stands(this.#home);
    }
    this.show();
  }

  #open(ask: Extract<TalkAsk, { state: 'open' }>): void {
    if (this.#home === undefined) return;
    const before = this.#asked ?? this.#before;
    this.#before = undefined;
    this.#asked = heard(before, ask, this.#home, this.#world.host, this.#world.now());
    if (before?.shows !== this.#asked.shows && !this.#world.seen()) this.#unseen = true;
  }

  /** Asks new numbers for the open ask well before its own are too old, while the person looks: a passkey being asked
   * signs the ones it was given, so none are asked meanwhile. */
  #fresh(wait = NONCE_AGAIN_MS): void {
    this.#noFresh();
    this.#noFresh = this.#world.later(wait, () => {
      const asked = this.#asked;
      if (asked === undefined || !this.#entry.in || !this.#world.seen()) return;
      if (asked.doing !== undefined || this.#asksNumbers) return this.#fresh(YOUNG_MS);
      this.#asksNumbers = true;
      this.#entry.say({ t: 'fresh', link: asked.ask.link });
      this.#fresh();
    });
  }

  /** The connection is over, and what was on its way with it: the person's choices stay. */
  #cut(): void {
    this.#ready = this.#removal = this.#removing = this.#home = undefined;
    this.#stopping.clear();
    this.#asksNumbers = false;
    if (this.#ask?.state !== 'refused') this.#mine = false;
    this.#noFresh();
    this.#writes.cut();
    this.#notices.cut();
    if (this.#asked !== undefined) this.#before = cutOff(this.#asked);
    this.#asked = undefined;
  }

  /** The link the page shows is over, and nothing it did is left to stop, or to answer. */
  #settled(): boolean {
    const ask = this.#ask;
    if (this.#writes.waited) return false;
    if (ask === undefined || ask.state === 'checking') return false;
    return this.#over !== undefined || !('pairing' in ask) || ask.pairing === undefined;
  }

  // ---- what is drawn -----------------------------------------------------------------------------------------------

  /** Whether no link is open here: the person answers one thing at a time, and the link was opened first. */
  get #free(): boolean {
    if (this.#asked !== undefined) return false;
    return this.#current === undefined || (this.#ask !== undefined && this.#ask.state !== 'checking');
  }

  /** Makes what the passkey would sign now, so that the click asks for it at once. */
  #prepare(): void {
    const [signing, asked] = [this.#entry.signing, this.#asked];
    if (signing === undefined || asked === undefined) return;
    const what = allowed(asked, Math.max(this.#world.now(), asked.model.armsAt ?? 0));
    if (what === undefined) return;
    const text = allowText(signing, what);
    if (this.#ready?.text === text) return;
    this.#ready = { text };
    void allowChallenge(signing, what).then((challenge) => {
      if (this.#ready?.text === text) this.#ready = { text, challenge };
    });
  }

  /** Draws the page as things stand now: also once a moment it waited for has passed. */
  show(): void {
    this.#prepare();
    const [asked, ask, current, { place, link, email }] = [this.#asked, this.#ask, this.#current, this.#entry];
    if (asked !== undefined && isStale(asked, this.#world.now()) && !this.#asksNumbers) this.#fresh(0);
    const writes = this.#writes.stand(this.#free);
    const notices = this.#notices.stands;
    this.#draw({
      ...{ place, link, host: this.#world.host, copy: this.#given !== undefined, mine: this.#mine, writes },
      // a card above the lists moves them
      ...{ stopping: new Set(this.#stopping), armsAt: Math.max(this.#armsAt, writes.armsAt) },
      ...(email === undefined ? {} : { email }),
      ...(current === undefined ? {} : { about: { agent: current.agent, ...untilOf(current) } }),
      ...(this.#home === undefined ? {} : { home: this.#home }),
      ...(asked === undefined ? {} : { asked }),
      ...(ask === undefined ? {} : { ask }),
      ...(this.#over === undefined ? {} : { over: this.#over }),
      ...(this.#removing === undefined ? {} : { removing: this.#removing }),
      ...(notices === undefined ? {} : { notices }),
    });
  }
}
