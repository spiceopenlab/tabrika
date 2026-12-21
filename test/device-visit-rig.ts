// What the tests of the page of a device that was added run it in (broker/page/visit.ts): the tab of device-page-rig.ts,
// a passkey that signs as a phone's does (fake-passkey.ts), and the words the relay says of a link and of its home.
import assert from 'node:assert/strict';
import { HOMES_KEPT, type Home, Kept, LINK_KEPT, type Shelf } from '../broker/page/kept.ts';
import type { OldPasskey, PasskeyAnswer } from '../broker/page/passkey.ts';
import type { Press, VisitView } from '../broker/page/view.ts';
import { Visit, type Visited } from '../broker/page/visit.ts';
import { visitView } from '../broker/page/visit-words.ts';
import { type Bytes, fromBase64url, joined, toBase64url } from '../extension/src/bytes.ts';
import { enterChallenge, newNonce, type Signing } from '../extension/src/device-allow.ts';
import { ARM_MS } from '../extension/src/pairing.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import type { FromDevice, TalkAsk, TalkHome } from '../src/relay/device-talk.ts';
import { HOST, invite, named, own, type RelayEnd, settled, Tab } from './device-page-rig.ts';
import { FakePasskey, type Wrong } from './fake-passkey.ts';

const random = (size: number): string => toBase64url(crypto.getRandomValues(new Uint8Array(size)));
export const id = (letter: string): string => letter.repeat(21).concat('A');

export const LINK = id('k');
export const PAIRING = id('p');
const CODE = random(32);
export const SITES = 'w:crm.example.com,r:docs.example.com';
/** What the public page leaves in the tab (here.ts). */
export const keptLink = (sites = `.${SITES}`): string => `${LINK}#${CODE}.research-bot.3600${sites}`;
export const [LAPTOP, HOME, BRAVE] = [id('b'), id('c'), id('d')];
const AGENT_KEY = toBase64url(new Uint8Array(32).fill(7));
const since = '2026-12-12T08:00:00.000Z';
export const known = { name: 'research-bot', since };
export const UNTIL = '2026-12-21T12:10:00.000Z';

export type Open = Extract<TalkAsk, { state: 'open' }>;
/** An open ask of an agent the one browser knows, with new numbers. */
export const openAsk = (more: Partial<Open> = {}): Open => ({
  ...{ link: LINK, state: 'open', agent: 'research-bot', agentKey: AGENT_KEY, until: UNTIL, forMs: 3_600_000 },
  sites: [
    { host: 'crm.example.com', write: true },
    { host: 'docs.example.com', write: false },
  ],
  takers: [{ browser: LAPTOP, known, nonce: newNonce() }],
  code: 'none',
  ...more,
});

/** The browser's own storage, by name. */
const shelf = (kept: Map<string, string>): Shelf => ({
  getItem: (name) => kept.get(name) ?? null,
  setItem: (name, text) => void kept.set(name, text),
  removeItem: (name) => void kept.delete(name),
});

const bufferOf = (text: string): ArrayBuffer => (fromBase64url(text, text.length) ?? new Uint8Array(0)).buffer;

/** What the browser does with the page's next ask for a passkey: the person's own answer, a wrong one, or none. */
export type Answers = 'right' | 'none' | Wrong | { by: FakePasskey } | Promise<void>;

export class Phone extends Tab<Visited> {
  readonly tab = new Map<string, string>();
  readonly store = new Map<string, string>();
  readonly passkey = new FakePasskey();
  readonly asks: OldPasskey[] = [];
  readonly visit: Visit;
  readonly computer: Home;
  answers: Answers = 'right';
  /** What the passkey was made with; as another site's, when a test says so. */
  user: Bytes;
  seen = true;

  constructor({
    link = keptLink(),
    homes = 1,
    passkeys = true,
    canTalk = true,
  }: { link?: string | undefined; homes?: number; passkeys?: boolean; canTalk?: boolean } = {}) {
    super();
    const [room, key] = [invite.room, toBase64url(own.key)];
    this.computer = { room, key, credential: this.passkey.credential };
    this.user = joined(fromBase64url(room) ?? new Uint8Array(0), own.key, new Uint8Array(16));
    if (link !== '') this.tab.set(LINK_KEPT, link);
    const all = [this.computer, { ...this.computer, room: random(16) }].slice(0, homes);
    if (homes > 0) this.store.set(HOMES_KEPT, JSON.stringify(all));
    this.visit = new Visit(
      {
        ...this.browser(canTalk),
        passkeys: passkeys ? { get: (ask) => this.#answer(ask) } : undefined,
        kept: new Kept(shelf(this.tab), shelf(this.store)),
        seen: () => this.seen,
      },
      this.draw,
    );
  }

  async #answer(ask: OldPasskey): Promise<PasskeyAnswer | null> {
    this.asks.push(ask);
    const { answers } = this;
    const { challenge } = ask.publicKey;
    if (answers instanceof Promise) {
      const taken = new Promise<never>((_, no) => ask.signal.addEventListener('abort', () => no(named('AbortError'))));
      await Promise.race([answers, taken]);
    }
    if (answers === 'none') throw named('NotAllowedError');
    const by = typeof answers === 'object' && 'by' in answers ? answers.by : this.passkey;
    const wrong = typeof answers === 'object' && !('by' in answers) && !(answers instanceof Promise) ? answers : {};
    const { client, auth, sig } = by.answer(HOST, new Uint8Array(challenge as ArrayBuffer), wrong);
    return {
      rawId: bufferOf(by.credential),
      response: {
        clientDataJSON: bufferOf(client),
        authenticatorData: bufferOf(auth),
        signature: bufferOf(sig),
        userHandle: this.user.slice().buffer,
      },
    };
  }

  // ---- what the person sees and does -------------------------------------------------------------------------------

  get view(): VisitView {
    return visitView(this.shown, 'iPhone', this.now);
  }
  get presses(): Press[] {
    return [...this.view.bar, ...this.view.buttons];
  }
  press(does: string): Press {
    const found = this.presses.find(({ act }) => act.does === does);
    assert.ok(found, `no button that does ${does}`);
    return found;
  }
  /** The page once it says this title. */
  titled = (title: RegExp): Promise<Visited> =>
    this.until((visited) => title.test(visitView(visited, 'iPhone', this.now).title));
  /** The page once its place is this. */
  at = (place: Visited['place']['at']): Promise<Visited> => this.until((visited) => visited.place.at === place);

  // ---- the way in --------------------------------------------------------------------------------------------------

  homeOf(more: Partial<TalkHome> = {}): TalkHome {
    const own = { credential: this.passkey.credential, name: 'iPhone', added: since, used: since, own: true };
    return {
      device: 'iPhone',
      browsers: [{ id: LAPTOP, name: 'Work laptop', open: true }],
      ...{ waiting: [], working: [], devices: [own] },
      ...more,
    };
  }

  /** Up to the computer's question who is there. */
  async asked(end?: RelayEnd): Promise<RelayEnd> {
    if (end === undefined) void this.visit.start();
    const line = end ?? (await this.lines.take());
    await line.shake();
    assert.deepEqual(await line.hear(), { t: 'here' });
    await line.say({ t: 'sign' });
    await this.at('who');
    return line;
  }

  /** The person confirms, on this connection: the passkey's answer over its channel holds. */
  async entered(end: RelayEnd): Promise<void> {
    void this.visit.enter();
    const enter = await end.hear();
    assert.ok(enter?.t === 'enter');
    assert.equal(enter.credential, this.passkey.credential);
    assert.ok(await assertionHolds(this.key, HOST, await enterChallenge(end.h), enter.assertion));
  }

  /** Up to the computer's first word: the page is in. */
  async in(home = this.homeOf(), end?: RelayEnd): Promise<RelayEnd> {
    const line = await this.asked(end);
    await this.entered(line);
    await line.say({ t: 'home', ...home });
    await this.at('in');
    return line;
  }

  /** Up to an open ask, with Allow on. */
  async open(ask: TalkAsk = openAsk(), home = this.homeOf(), end?: RelayEnd): Promise<RelayEnd> {
    const line = await this.in(home, end);
    const open = await line.hear();
    assert.equal(open?.t, 'open');
    await this.hears(line, ask);
    this.pass(ARM_MS);
    return line;
  }

  /** The computer says how the link stands, and the page took it. */
  async hears(end: RelayEnd, ask: TalkAsk): Promise<void> {
    await end.say({ t: 'ask', ask });
    await settled();
  }
  async home(end: RelayEnd, home: TalkHome): Promise<void> {
    await end.say({ t: 'home', ...home });
    await settled();
  }

  get key(): { alg: number; key: string; count: number } {
    return { alg: this.passkey.alg, key: this.passkey.key, count: 0 };
  }
  signing(end: RelayEnd): Signing {
    return { host: HOST, ...this.computer, h: end.h };
  }
}

/** The page's next word, once it said it; undefined when it said none. */
export async function wordOf(end: RelayEnd): Promise<FromDevice | undefined> {
  await settled();
  return end.frames.size === 0 ? undefined : end.hear();
}
