// The parts of a device's tests joined as they are in life: the extension's own background on the relay's socket, the
// relay, a hub's room, and the pages a phone opens (0.21.0, 0.22.0), each the real one. What stands in is the browser's
// own (chrome.*, the passkey's window), the computer's check and the hub's transport.
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import type { Line } from '../broker/page/connection.ts';
import { Kept, LINK_KEPT, type Shelf } from '../broker/page/kept.ts';
import type { MadePasskey, NewPasskey, OldPasskey, PasskeyAnswer } from '../broker/page/passkey.ts';
import { KEPT, type Shown, Talk } from '../broker/page/talk.ts';
import { Visit, type Visited } from '../broker/page/visit.ts';
import { type Bytes, fromBase64url, toBase64url } from '../extension/src/bytes.ts';
import { writeCardAddress, writeNoticeId } from '../extension/src/grant-rules.ts';
import type { HomeAdding, HomeState } from '../extension/src/home.ts';
import { ARM_MS } from '../extension/src/pairing.ts';
import type { Site } from '../extension/src/protocol.ts';
import type { TalkAsk } from '../src/relay/device-talk.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { ANA, type Rig } from './device-rig.ts';
import { FakePasskey } from './fake-passkey.ts';
import { ID, PAIR, settled, startWorker, type Worker } from './fake-worker.ts';
import { until } from './helpers.ts';

type At<S extends HomeAdding['step']> = Extract<HomeAdding, { step: S }>;

/** What the browser's rules hold of a pairing. */
export interface Held {
  id: string;
  sites: Site[];
  until: string;
  writeAllowed: string[];
}

/** A browser profile: the extension's background, on the relay's own socket. */
export class Browser {
  readonly worker: Worker;
  private readonly socket: Socket;

  private constructor(worker: Worker, socket: Socket) {
    this.worker = worker;
    this.socket = socket;
    const reader = new FrameReader();
    socket.on('data', (chunk: Buffer) => {
      for (const { id, ...request } of reader.push(chunk) as ({ id: number } & Record<string, unknown>)[])
        void worker.request(request).then((result) => {
          const failed = typeof result === 'object' && result !== null && 'error' in result;
          socket.write(encodeFrame(failed ? { id, error: result.error } : { id, result }));
        });
    });
    // what it says of itself goes to the relay as it says it; what it said before the socket was there goes first
    const { sent } = worker;
    const tell = (message: Record<string, unknown>) => 'event' in message && socket.write(encodeFrame(message));
    sent.forEach(tell);
    sent.push = (...messages) => {
      messages.forEach(tell);
      return Array.prototype.push.apply(sent, messages);
    };
  }

  /** `version`: its extension's own, which the relay asks no more of than it knows. */
  static async open(rig: Rig, email = ANA, version = '0.23.0'): Promise<Browser> {
    // the extension keeps a pairing's rules until its tabs are closed, so closing one is part of the browser
    const closes = async (ids: unknown): Promise<void> => {
      for (const id of [ids].flat()) {
        const at = worker.tabs.findIndex((tab) => tab.id === id);
        if (at !== -1) worker.tabs.splice(at, 1);
      }
    };
    const worker: Worker = await startWorker(
      {},
      {
        'runtime.getManifest': () => ({ version }),
        'identity.getProfileUserInfo': async () => ({ email }),
        'tabs.remove': closes,
      },
    );
    const socket = connect(rig.test.config.socketPath);
    await new Promise((done) => socket.once('connect', done));
    const browser = new Browser(worker, socket);
    await browser.until(({ link, devices }) => link === 'up' && devices !== undefined, 'the browser on the relay');
    return browser;
  }

  /** The browser is closed: its background hears nothing more. */
  close(): void {
    this.socket.removeAllListeners('data');
    this.socket.destroy();
  }

  async state(): Promise<HomeState> {
    return (await this.worker.ask({ kind: 'home' })) as HomeState;
  }

  async until(holds: (state: HomeState) => boolean, what: string): Promise<HomeState> {
    for (let turn = 0; turn < 600; turn += 1) {
      const state = await this.state();
      if (holds(state)) return state;
      await new Promise((done) => setTimeout(done, 5));
    }
    throw new Error(`${what}: ${JSON.stringify(await this.state())}`);
  }

  async adding<S extends HomeAdding['step']>(step: S, more: (adding: At<S>) => boolean = () => true): Promise<At<S>> {
    const holds = ({ adding }: HomeState): boolean => adding?.step === step && more(adding as At<S>);
    return (await this.until(holds, `the invite at ${step}`)).adding as At<S>;
  }

  click(kind: string, more: Record<string, unknown>): Promise<unknown> {
    return this.worker.ask({ kind, ...more });
  }

  async names(): Promise<string[]> {
    return ((await this.state()).devices?.list ?? []).map(({ name, here }) => `${name}: ${here}`);
  }

  /** What the browser's rules hold now. */
  get holds(): Held[] {
    const grants = (this.worker.stored.local.grants ?? []) as Held[];
    return grants.map(({ id, sites, until, writeAllowed }) => ({ id, sites, until, writeAllowed }));
  }

  /** The agents this profile saved, by name. */
  get saved(): string[] {
    return ((this.worker.stored.local.knownAgents ?? []) as { name: string }[]).map(({ name }) => name);
  }

  /** The person opens an agent's link in a tab, which the extension may send to its own page first. */
  async opens(url: string, tab = 40): Promise<void> {
    this.worker.tabs.push({ id: tab, groupId: -1, windowId: 1, url: 'about:blank' });
    this.worker.event('webNavigation.onBeforeNavigate').fire({ tabId: tab, frameId: 0, url });
    await settled();
    const sent = this.worker.calls.findLast(({ name, args }) => name === 'tabs.update' && args[0] === tab);
    const address = (sent?.args[1] as { url?: string } | undefined)?.url ?? url;
    this.worker.event('tabs.onUpdated').fire(tab, { url: address }, {});
    await settled();
  }

  /** The person's answer on that tab's Allow page. */
  answers(more: Record<string, unknown>, tab = 40): Promise<unknown> {
    const sender = { id: ID, url: PAIR, frameId: 0, tab: { id: tab } };
    return this.worker.ask(more, sender);
  }

  /** An agent has a tab here, and its page tries to change this site: the rules block it. */
  async blocks(agent: string, site: string, tab = 7): Promise<void> {
    if (!this.worker.tabs.some(({ id }) => id === tab)) {
      this.worker.tabs.push({ id: tab, groupId: 5, windowId: 1, url: `https://${site}/` });
      const owners = (this.worker.stored.local.owners ?? {}) as object;
      this.worker.stored.local.owners = { ...owners, [tab]: { agent, groupId: 5 } };
    }
    this.worker.event('webRequest.onErrorOccurred').fire({
      ...{ tabId: tab, method: 'POST', url: `https://${site}/contacts` },
      ...{ initiator: `https://${site}`, error: 'net::ERR_BLOCKED_BY_CLIENT' },
    });
    await settled();
  }

  /** The person opens the question of a first change from its notification, and answers it on the computer. */
  async answersWrite(link: string, site: string, allow: boolean): Promise<unknown> {
    this.worker.event('notifications.onClicked').fire(writeNoticeId(link, site));
    await settled();
    const { id: tab = 0, url = '' } = this.worker.tabs.at(-1) ?? {};
    assert.equal(url, writeCardAddress(PAIR, link, site));
    return this.worker.ask({ kind: 'pairAnswer', allow }, { id: ID, url, frameId: 0, tab: { id: tab } });
  }

  /** What that tab's Allow page was last told: its state, `matched` once the relay took its code. */
  card(tab = 40): string | undefined {
    const told = this.worker.calls.findLast(({ name, args }) => name === 'tabs.sendMessage' && args[0] === tab);
    const { prompt } = (told?.args[1] ?? {}) as { prompt?: { state: string; card?: { matched?: boolean } } | null };
    return prompt?.card?.matched === true ? 'matched' : prompt?.state;
  }
}

const bufferOf = (text: string): ArrayBuffer => (fromBase64url(text, text.length) ?? new Uint8Array(0)).buffer;
const shelf = (kept: Map<string, string>): Shelf => ({
  getItem: (name) => kept.get(name) ?? null,
  setItem: (name, text) => void kept.set(name, text),
  removeItem: (name) => void kept.delete(name),
});
type StepAt<S extends Shown['step']['at']> = Extract<Shown['step'], { at: S }>;
type AskAt<S extends TalkAsk['state'], Ask = TalkAsk> = Ask extends { state: infer Of }
  ? S extends Of
    ? Ask
    : never
  : never;

/** A phone of the person's: its browser, which keeps what it is given and makes passkeys, and one tab of it. */
export class Phone {
  readonly rig: Rig;
  readonly tab = new Map<string, string>();
  readonly store = new Map<string, string>();
  passkey: FakePasskey | undefined;
  /** What the passkey was made with. */
  user: Bytes = new Uint8Array(0);
  /** The person says no to the phone's own question. */
  says: 'yes' | 'no' = 'yes';
  talk!: Talk;
  shown: Shown | undefined;
  visit!: Visit;
  visited: Visited | undefined;
  private skew = 0;

  constructor(rig: Rig) {
    this.rig = rig;
  }

  get credential(): string {
    return this.passkey?.credential ?? '';
  }

  private get browser() {
    return {
      host: this.rig.a.host,
      signedIn: async () => ({ email: ANA }),
      open: (room: string, hears: Parameters<ConstructorParameters<typeof Visit>[0]['open']>[1]): Line => {
        const socket = this.rig.a.device(room, ANA).then((opened) => {
          opened.onText = (text) => hears.text(text);
          opened.onBytes = (bytes) => hears.frame(new Uint8Array(bytes));
          opened.onClose = (code) => hears.closed(code);
          opened.resume?.();
          return opened;
        });
        socket.catch(() => hears.closed(1006));
        return {
          send: (frame) => void socket.then((opened) => opened.send(Buffer.from(frame))),
          close: () => void socket.then((opened) => opened.close()),
        };
      },
      canTalk: async () => true,
      now: () => Date.now() + this.skew,
      later: (ms: number, work: () => void) => {
        const timer = setTimeout(work, ms);
        timer.unref();
        return () => clearTimeout(timer);
      },
    };
  }

  // ---- being added -------------------------------------------------------------------------------------------------

  /** The person opens an invite's link. */
  invited(link: string): this {
    this.tab.set(KEPT, new URL(link).hash.slice(1));
    this.talk = new Talk(
      {
        ...this.browser,
        passkeys: { create: (ask) => this.makes(ask) },
        kept: shelf(this.tab),
        added: (home) => new Kept(shelf(this.tab), shelf(this.store)).keep(home),
      },
      (shown) => {
        this.shown = shown;
      },
    );
    return this;
  }

  private async makes({ publicKey }: NewPasskey): Promise<MadePasskey> {
    const passkey = new FakePasskey();
    this.passkey = passkey;
    this.user = new Uint8Array(publicKey.user.id as Uint8Array<ArrayBuffer>);
    const data = new Uint8Array(37);
    data[32] = 0x05;
    return {
      rawId: bufferOf(passkey.credential),
      response: {
        getPublicKey: () => bufferOf(passkey.key),
        getPublicKeyAlgorithm: () => passkey.alg,
        getAuthenticatorData: () => data.buffer,
      },
    };
  }

  at<S extends Shown['step']['at']>(at: S): Promise<StepAt<S>> {
    return until(
      () => (this.shown?.step.at === at ? (this.shown.step as StepAt<S>) : undefined),
      `the phone at ${at}`,
      3000,
    );
  }

  /** Up to the code on its screen. */
  async asks(name = 'iPhone'): Promise<string> {
    await this.talk.start();
    await this.at('name');
    await this.talk.create(name);
    return (await this.at('code')).code;
  }

  /** All of it, from the click in a browser to both screens saying so. */
  static async added(rig: Rig, browser: Browser, name = 'iPhone'): Promise<Phone> {
    assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
    const phone = new Phone(rig).invited((await browser.adding('open')).link);
    const code = await phone.asks(name);
    const { device } = await browser.adding('open', ({ device: waits }) => waits !== undefined);
    assert.equal(await browser.click('deviceAdd', { hub: rig.work.id, code, knock: device?.knock }), 'done');
    await phone.at('added');
    return phone;
  }

  // ---- once added --------------------------------------------------------------------------------------------------

  /** The person opens the hub's page, with an agent's link or with none. */
  opens(link?: string): Visit {
    if (link !== undefined) {
      const { pathname, hash } = new URL(link);
      this.tab.set(LINK_KEPT, `${pathname.split('/').at(-1)}${hash}`);
    }
    this.visit = new Visit(
      {
        ...this.browser,
        passkeys: { get: (ask) => this.signs(ask) },
        kept: new Kept(shelf(this.tab), shelf(this.store)),
        seen: () => true,
      },
      (visited) => {
        this.visited = visited;
      },
    );
    void this.visit.start();
    return this.visit;
  }

  private async signs({ publicKey }: OldPasskey): Promise<PasskeyAnswer | null> {
    const allowed = publicKey.allowCredentials?.map(({ id }) => toBase64url(new Uint8Array(id as ArrayBuffer)));
    if (this.says === 'no' || this.passkey === undefined) return null;
    assert.ok(allowed === undefined || allowed.length === 0 || allowed.includes(this.credential), 'its own passkey');
    assert.equal(publicKey.userVerification, 'required');
    const { client, auth, sig } = this.passkey.answer(this.rig.a.host, new Uint8Array(publicKey.challenge as Bytes));
    return {
      rawId: bufferOf(this.credential),
      response: {
        clientDataJSON: bufferOf(client),
        authenticatorData: bufferOf(auth),
        signature: bufferOf(sig),
        userHandle: this.user.slice().buffer,
      },
    };
  }

  /** The page once what it draws from holds this. */
  until<T>(holds: (visited: Visited) => T | undefined | false, what: string): Promise<T> {
    return until(
      () => (this.visited === undefined ? undefined : holds(this.visited) || undefined),
      `the phone: ${what}, not ${JSON.stringify([this.visited?.place, this.visited?.ask, this.visited?.asked?.ask])}`,
      3000,
    );
  }

  /** The person opens the page and confirms who they are. */
  async enters(link?: string): Promise<void> {
    this.opens(link);
    await this.until(({ place }) => place.at === 'who', "the computer's question");
    await this.visit.enter();
    await this.until(({ place, home }) => place.at === 'in' && home !== undefined, 'the way in');
  }

  /** The person looks at the page long enough for its buttons to be on. */
  looks(): void {
    this.skew += ARM_MS;
    this.visit.show();
  }

  /** The link in this state on the page. */
  link<S extends Exclude<TalkAsk['state'], 'open'>>(state: S): Promise<AskAt<S>> {
    return this.until(({ ask }) => ask?.state === state && (ask as unknown as AskAt<S>), `the link ${state}`);
  }

  /** The link open on the page, and long enough for its Allow to be on. */
  async ask(code: Extract<TalkAsk, { state: 'open' }>['code']): Promise<Extract<TalkAsk, { state: 'open' }>> {
    const ask = await this.until(({ asked }) => asked?.ask.code === code && asked.ask, `the ask, its code ${code}`);
    this.looks();
    return ask;
  }
}
