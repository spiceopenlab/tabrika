// Adding a phone, whole (0.21.0): the extension's own background, the relay, a hub's room and the page the phone opens,
// each the real one, joined as they are in life: the extension by the relay's socket, the relay and the page by the hub.
// What stands in is the browser's own (chrome.*, the passkey's window), the computer's check and the hub's transport. The
// rules of each part are in the part's own tests; here is only what they must do together.
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, it, mock } from 'node:test';
import type { Shown, World } from '../broker/page/talk.ts';
import { KEPT, Talk } from '../broker/page/talk.ts';
import type { HomeAdding, HomeState } from '../extension/src/home.ts';
import { encodeFrame, FrameReader } from '../src/relay/frames.ts';
import { passkey } from './device-page-rig.ts';
import { A, ANA, Rig } from './device-rig.ts';
import { startWorker, type Worker } from './fake-worker.ts';
import { until } from './helpers.ts';

type At<S extends HomeAdding['step']> = Extract<HomeAdding, { step: S }>;

/** A browser profile: the extension's background, on the relay's own socket. */
class Browser {
  readonly worker: Worker;
  private readonly socket: Socket;

  private constructor(worker: Worker, socket: Socket) {
    this.worker = worker;
    this.socket = socket;
    const reader = new FrameReader();
    socket.on('data', (chunk: Buffer) => {
      for (const { id, ...request } of reader.push(chunk) as ({ id: number } & Record<string, unknown>)[])
        void worker.request(request).then((result) => socket.write(encodeFrame({ id, result })));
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

  static async open(rig: Rig, email = ANA): Promise<Browser> {
    const worker = await startWorker(
      {},
      {
        'runtime.getManifest': () => ({ version: '0.21.0' }),
        'identity.getProfileUserInfo': async () => ({ email }),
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
}

/** A phone: it opens a link, and its page is the hub's own. */
class Phone {
  readonly talk: Talk;
  shown: Shown | undefined;
  credential = '';

  constructor(rig: Rig, link: string) {
    const { host, hash } = new URL(link);
    const kept = new Map([[KEPT, hash.slice(1)]]);
    const world: World = {
      host,
      signedIn: async () => ({ email: ANA }),
      open: (room, hears) => {
        const socket = rig.a.device(room, ANA).then((opened) => {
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
      passkeys: {
        create: async () => {
          const made = await passkey();
          this.credential = Buffer.from(made.rawId).toString('base64url');
          return made;
        },
      },
      canTalk: async () => true,
      kept: { getItem: (key) => kept.get(key) ?? null, removeItem: (key) => void kept.delete(key) },
      now: Date.now,
      later: (ms, work) => {
        const timer = setTimeout(work, ms);
        timer.unref();
        return () => clearTimeout(timer);
      },
    };
    this.talk = new Talk(world, (shown) => {
      this.shown = shown;
    });
  }

  at<S extends Shown['step']['at']>(at: S): Promise<Extract<Shown['step'], { at: S }>> {
    return until(
      () => {
        const step = this.shown?.step;
        return step?.at === at ? (step as Extract<Shown['step'], { at: S }>) : undefined;
      },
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
}

/** The prompts the computer showed the person. */
const prompts = (rig: Rig): number => rig.verifier.calls.length;

let rig: Rig;
let browsers: Browser[] = [];
const started = async (): Promise<Browser> => {
  rig = await Rig.start();
  mock.method(console, 'warn', () => {});
  return opened();
};
const opened = async (email?: string): Promise<Browser> => {
  const browser = await Browser.open(rig, email);
  browsers.push(browser);
  return browser;
};
afterEach(async () => {
  for (const browser of browsers) browser.close();
  browsers = [];
  await rig.stop();
});

/** From the click to a device added. */
async function added(browser: Browser, name = 'iPhone'): Promise<Phone> {
  assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
  const phone = new Phone(rig, (await browser.adding('open')).link);
  const code = await phone.asks(name);
  const { device } = await browser.adding('open', ({ device: waits }) => waits !== undefined);
  assert.equal(await browser.click('deviceAdd', { hub: rig.work.id, code, knock: device?.knock }), 'done');
  await phone.at('added');
  return phone;
}

describe('a phone is added', () => {
  it('from the click to both screens saying so, and the hub reads nothing of it', async () => {
    const browser = await started();
    assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
    const { link, triesLeft } = await browser.adding('open');
    assert.ok(link.startsWith(`https://${A}/add#`), link);
    assert.ok(prompts(rig) > 0, 'the computer asked its person before there was a link');

    const phone = new Phone(rig, link);
    const code = await phone.asks();
    assert.match(code, /^\d{3} \d{3}$/);
    const waits = await browser.adding('open', ({ device }) => device !== undefined);
    assert.deepEqual([waits.device?.name, waits.device?.email, waits.waiting], ['iPhone', ANA, 1]);
    assert.deepEqual(await browser.names(), [], 'nothing is added before the code');
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0);

    const knock = waits.device?.knock;
    const wrong = code === '000 000' ? '111 111' : '000 000';
    await browser.click('deviceAdd', { hub: rig.work.id, code: wrong, knock });
    assert.equal((await browser.adding('open', (adding) => adding.triesLeft < triesLeft)).triesLeft, triesLeft - 1);
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0, 'a wrong code adds nothing');

    assert.equal(await browser.click('deviceAdd', { hub: rig.work.id, code, knock }), 'done');
    await phone.at('added');
    await browser.adding('added');
    await browser.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
    assert.deepEqual(await browser.names(), ['iPhone: yes']);
    const [kept] = rig.kept()?.flatMap(({ devices }) => devices) ?? [];
    assert.deepEqual([kept?.credential, kept?.email], [phone.credential, ANA]);

    const { heard, passed } = rig.a;
    const secret = link.split('.').at(-2) ?? '';
    for (const word of ['iPhone', code, code.replace(' ', ''), secret, phone.credential]) {
      assert.ok(word.length > 5 && !heard.some((line) => line.includes(word)), 'the hub was told it');
      assert.ok(!passed.some((frame) => frame.includes(word)), 'the hub could read it');
    }
    assert.ok(!rig.lines.some((line) => line.includes(code) || line.includes(secret)), 'the log says neither');
  });

  it('a second phone with the same link after it finds nothing to join', async () => {
    const browser = await started();
    assert.equal(await browser.click('deviceInvite', { hub: rig.work.id }), 'done');
    const { link } = await browser.adding('open');
    const first = new Phone(rig, link);
    const code = await first.asks();
    const { device } = await browser.adding('open', (adding) => adding.device !== undefined);
    await browser.click('deviceAdd', { hub: rig.work.id, code, knock: device?.knock });
    await first.at('added');
    const second = new Phone(rig, link);
    void second.talk.start();
    await second.at('stopped');
    assert.deepEqual(await browser.names(), ['iPhone: yes']);
  });
});

describe('when the person or the computer says no', () => {
  it('a refused check makes no link, no room and no device', async () => {
    const browser = await started();
    rig.verifier.answer = 'no';
    await browser.click('deviceInvite', { hub: rig.work.id });
    await browser.until(({ adding }) => adding?.step !== 'asking', 'the answer');
    assert.notEqual((await browser.state()).adding?.step, 'open');
    assert.deepEqual([rig.a.heard, rig.kept()?.length ?? 0], [[], 0]);
  });

  it('a window closed on the computer ends it on the phone too', async () => {
    const browser = await started();
    await browser.click('deviceInvite', { hub: rig.work.id });
    const phone = new Phone(rig, (await browser.adding('open')).link);
    await phone.asks();
    await browser.click('deviceClose', { hub: rig.work.id });
    await phone.at('stopped');
    assert.deepEqual(await browser.names(), []);
  });
});

describe('a device that was added', () => {
  it('is asked about once in the next browser, taken there after the check, and Remove takes it from the computer', async () => {
    const first = await started();
    await added(first);
    await first.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
    first.close();
    const second = await opened('bo@example.com');
    await second.until(({ devices }) => devices?.list[0]?.here === 'ask', 'the question');
    const { credential = '', addedIn = '' } = (await second.state()).devices?.list[0] ?? {};
    assert.ok(addedIn.includes(ANA), 'it says which browser added it');

    const before = prompts(rig);
    assert.equal(await second.click('deviceTrust', { hub: rig.work.id, credential }), 'done');
    assert.ok(prompts(rig) > before, 'the computer asked again');
    await second.until(({ devices }) => devices?.list[0]?.here === 'yes', 'the device held here');

    assert.equal(await second.click('deviceRemove', { hub: rig.work.id, credential }), 'done');
    await second.until(({ devices }) => devices?.list.length === 0, 'an empty list');
    assert.equal(rig.kept()?.flatMap(({ devices }) => devices).length ?? 0, 0);
  });

  it('is still there after the relay starts again', async () => {
    const first = await started();
    await added(first);
    first.close();
    await rig.restart();
    const again = await opened();
    await again.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
  });
});
