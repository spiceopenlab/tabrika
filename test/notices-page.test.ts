// The notifications of a device, on the hub's page (0.24.0; broker/page/notices.ts, notices-words.ts,
// notices-browser.ts), run in Node against the relay's own channel and a browser of the test's own: what the card says,
// what the switch does and in which order, when an address is made anew without a click, and what the computer hears of
// what the person has in front of them. The computer's part is test/push.test.ts's; the script that shows a notification
// is run in test/broker-page.test.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Browser } from '../broker/page/connection.ts';
import { NOTICES_OFF_KEPT } from '../broker/page/kept.ts';
import { type Held, type NoticesBrowser, type NoticesParts, noticesBrowser } from '../broker/page/notices-browser.ts';
import type { NoticesCard, VisitView } from '../broker/page/view.ts';
import { visitView } from '../broker/page/visit-words.ts';
import { toBase64url } from '../extension/src/bytes.ts';
import { newNonce } from '../extension/src/device-allow.ts';
import { type FromDevice, pushId, type TalkHome, type TalkPush, type TalkWrite } from '../src/relay/device-talk.ts';
import { invite, type RelayEnd, settled, TEST } from './device-page-rig.ts';
import { id, LAPTOP, LINK, PAIRING, Phone, UNTIL, wordOf } from './device-visit-rig.ts';

const random = (size: number): string => toBase64url(crypto.getRandomValues(new Uint8Array(size)));
const newKey = (): string => toBase64url(new Uint8Array([4, ...crypto.getRandomValues(new Uint8Array(64))]));
const [KEY, OTHER_KEY] = [newKey(), newKey()];
const { room: ROOM } = invite;
/** How long no press counts once a list came. */
const ARM = 1_000;

let made = 0;
/** An address as a push service gives one, for a computer with this key. */
const address = (key = KEY): Held => {
  made += 1;
  const endpoint = `https://web.push.apple.com/${made}-${random(16)}`;
  return { to: { endpoint, p256dh: newKey(), auth: random(16) }, key };
};
const idOf = (held: Held | undefined): Promise<string> => pushId(held?.to.endpoint ?? assert.fail('no address'));

/** A browser that shows notifications, whose person says yes, and what was done to it, in its order. */
class FakeNotices implements NoticesBrowser {
  can: NoticesBrowser['can'] = 'yes';
  says: NotificationPermission = 'granted';
  /** What the person answers when they are asked, and that moment when a test holds it. */
  answer: NotificationPermission = 'granted';
  asking: Promise<void> = Promise.resolve();
  /** What it holds, by room, and the rooms whose worker stands with no address. */
  readonly holds = new Map<string, Held>();
  readonly workers = new Set<string>();
  readonly done: string[] = [];
  /** How it makes an address, and whether it lets one go. */
  makes: (key: string) => Promise<Held> = async (key) => address(key);
  keeps = false;

  permission(): NotificationPermission {
    return this.says;
  }
  async ask(): Promise<void> {
    this.done.push('ask');
    await this.asking;
    this.says = this.answer;
  }
  async held(room: string): Promise<Held | undefined> {
    return this.holds.get(room);
  }
  async registered(room: string): Promise<boolean> {
    return this.holds.has(room) || this.workers.has(room);
  }
  async subscribe(room: string, key: string): Promise<Held> {
    this.done.push(`subscribe ${room} ${key}`);
    const before = this.holds.get(room);
    if (before !== undefined && before.key !== key) throw new Error('InvalidStateError');
    this.workers.add(room);
    const held = await this.makes(key);
    this.holds.set(room, held);
    return held;
  }
  async unsubscribe(room: string): Promise<void> {
    this.done.push(`unsubscribe ${room}`);
    if (!this.keeps) this.holds.delete(room);
  }
  async unregister(room: string): Promise<void> {
    this.done.push(`unregister ${room}`);
    if (this.keeps) return;
    this.holds.delete(room);
    this.workers.delete(room);
  }
  /** What was done since the last look. */
  did(): string[] {
    return this.done.splice(0);
  }
}
const SUBSCRIBES = [`unsubscribe ${ROOM}`, `subscribe ${ROOM} ${KEY}`];
const DROPS = [`unsubscribe ${ROOM}`, `unregister ${ROOM}`];

/** The page before, when the next page opens in its browser: the same storage, passkey and notifications. */
let inBrowser: Noticed | undefined;

/** A phone of device-visit-rig.ts, in a browser that has notifications. */
class Noticed extends Phone {
  // made as the page is, before this class has fields of its own
  declare notices: FakeNotices;

  override browser(canTalk = true): Browser & { notices: NoticesBrowser } {
    this.notices = inBrowser?.notices ?? new FakeNotices();
    // the page's storage is made next, with this one
    if (inBrowser !== undefined) {
      const { store, passkey, computer } = inBrowser;
      Object.assign(this, { store, passkey, computer });
    }
    return { ...super.browser(canTalk), notices: this.notices };
  }

  /** What the computer says with these notifications, and what waits. */
  with(push: Partial<TalkPush> = {}, more: Partial<TalkHome> = {}): TalkHome {
    return this.homeOf({ push: { key: KEY, ...push }, ...more });
  }
  get card(): NoticesCard | undefined {
    return this.view.lists?.notices;
  }
  /** How the switch is: undefined with none. */
  get switch(): string | undefined {
    const toggle = this.card?.toggle;
    if (toggle === undefined) return undefined;
    const { on, blocked, press } = toggle;
    return [on ? 'on' : 'off', ...(blocked ? ['blocked'] : []), ...(press.busy ? ['busy'] : [])].join(' ');
  }
  /** The person's click on it. */
  async turn(): Promise<void> {
    const act = this.card?.toggle?.press.act;
    assert.ok(act?.does === 'notices');
    this.visit.notices(act.on);
    await settled();
  }
}

/** The page with no link, in, whose browser holds this for the computer. */
async function on(
  held?: Held,
  more: { home?: (phone: Noticed) => TalkHome; set?: (notices: FakeNotices) => void } = {},
): Promise<{ phone: Noticed; end: RelayEnd; notices: FakeNotices }> {
  const phone = new Noticed({ link: '' });
  const { notices } = phone;
  if (held !== undefined) notices.holds.set(ROOM, held);
  more.set?.(notices);
  const end = await phone.in((more.home ?? ((each) => each.with()))(phone));
  await settled();
  phone.pass(ARM);
  return { phone, end, notices };
}
/** Another page of the browser of `before`, loaded again or in a tab beside it: what the browser keeps is the same. */
function besides(before: Noticed, home: (phone: Noticed) => TalkHome) {
  inBrowser = before;
  try {
    return on(undefined, { home });
  } finally {
    inBrowser = undefined;
  }
}

/** The next words of the page, all of them. */
async function words(end: RelayEnd): Promise<FromDevice[]> {
  const all: FromDevice[] = [];
  for (let word = await wordOf(end); word !== undefined; word = await wordOf(end)) all.push(word);
  return all;
}

const waitingLink = { waiting: [{ link: LINK, agent: 'research-bot', until: UNTIL }] };
const write = (state: 'open' | 'kept'): TalkWrite => ({
  ...{ pairing: PAIRING, agent: 'research-bot', name: 'Research bot', browser: LAPTOP, site: 'crm.example.com' },
  until: '2026-12-21T13:00:00.000Z',
  ...(state === 'open' ? { state, ends: '2026-12-21T12:05:00.000Z', nonce: newNonce() } : { state, here: true }),
});

describe('the card of the notifications', () => {
  it(
    'has one switch, off at first, which asks the person in the click and turns once the computer said so',
    TEST,
    async () => {
      const { phone, end, notices } = await on(undefined, { set: (each) => (each.says = 'default') });
      assert.deepEqual(phone.card, {
        key: 'notices',
        toggle: {
          ...{ on: false, blocked: false, hint: 'The message never names the agent or the site.' },
          press: {
            ...{ key: 'notices', text: 'Tell me when an agent is waiting', about: '', look: 'secondary' },
            ...{ off: false, busy: false, act: { does: 'notices', on: true } },
          },
        },
        ...{ text: undefined, status: undefined, wrong: false },
      });
      assert.deepEqual([notices.did(), await words(end)], [[], []], 'nothing is asked before the click');
      let yes = (): void => {};
      notices.asking = new Promise((done) => (yes = done));
      phone.visit.notices(true);
      assert.deepEqual(notices.did(), ['ask'], 'Safari refuses it after an await');
      assert.deepEqual([phone.switch, phone.card?.status], ['off busy', 'Turning them on…']);
      phone.visit.notices(true);
      phone.visit.notices(false);
      await settled();
      assert.deepEqual(notices.did(), [], 'a second press does nothing');
      yes();
      await settled();
      assert.deepEqual(notices.did(), SUBSCRIBES);
      const held = notices.holds.get(ROOM);
      assert.deepEqual(await words(end), [{ t: 'push', to: held?.to }]);
      assert.equal(phone.switch, 'off busy', 'the computer did not say that it holds it');
      // a word that was on its way says nothing of it
      await phone.home(end, phone.with({}, waitingLink));
      assert.equal(phone.switch, 'off busy');
      await phone.home(end, phone.with({ id: await idOf(held) }));
      assert.deepEqual([phone.switch, phone.card?.status, notices.did()], ['on', undefined, []]);
    },
  );

  it(
    'is on at the next visit by what the browser and the computer hold, with nothing asked or said',
    TEST,
    async () => {
      const held = address();
      const id = await idOf(held);
      const { phone, end, notices } = await on(held, { home: (each) => each.with({ id }) });
      assert.deepEqual([phone.switch, notices.did(), await words(end)], ['on', [], []]);
      // the browser's settings took it away while the person was there
      notices.holds.clear();
      notices.says = 'default';
      await phone.visit.wake();
      await settled();
      assert.deepEqual([phone.switch, notices.did(), await words(end)], ['off', [], []]);
    },
  );

  it('is turned off at the click: the browser lets the address go first, then the computer is told', TEST, async () => {
    const held = address();
    const id = await idOf(held);
    const { phone, end, notices } = await on(held, { home: (each) => each.with({ id }) });
    phone.visit.notices(false);
    assert.deepEqual([phone.switch, phone.card?.status], ['on busy', 'Turning them off…']);
    await settled();
    assert.deepEqual([notices.did(), notices.holds.size], [DROPS, 0]);
    assert.deepEqual(await words(end), [{ t: 'push' }]);
    await phone.home(end, phone.with());
    assert.deepEqual([phone.switch, phone.card?.status, phone.card?.wrong], ['off', undefined, false]);
    assert.deepEqual([notices.did(), await words(end)], [[], []]);
  });

  it('is turned off though the page is cut off at that moment', TEST, async () => {
    const held = address();
    const id = await idOf(held);
    const { phone, end, notices } = await on(held, { home: (each) => each.with({ id }) });
    phone.visit.notices(false);
    end.hears.closed(1006);
    await settled();
    assert.deepEqual([notices.did(), notices.holds.size], [DROPS, 0]);
    const next = await phone.in(phone.with({ id }), await phone.again());
    await settled();
    assert.deepEqual([phone.switch, notices.did(), await words(next)], ['off', [], []]);
  });

  it('is nowhere for a computer that says nothing of them, which is told nothing it does not know', TEST, async () => {
    const { phone, end, notices } = await on(address(), {
      home: (each) => each.homeOf({ ...waitingLink, writes: [write('kept')] }),
    });
    await phone.visit.wake();
    phone.visit.notices(true);
    await settled();
    assert.deepEqual([phone.card, notices.did(), await words(end)], [undefined, [], []]);
    assert.equal(phone.view.lists?.waiting.length, 1);
  });

  it('says to put the page on the Home Screen first on an iPhone and an iPad, with no switch', TEST, async () => {
    const { phone, notices } = await on(undefined, { set: (each) => (each.can = 'home-screen') });
    const card = (it: string): NoticesCard | undefined => visitView(phone.shown, it, phone.now).lists?.notices;
    for (const [it, system] of [
      ['iPhone', 'iOS'],
      ['iPad', 'iPadOS'],
    ] as const) {
      const { text, ...rest } = card(it) ?? assert.fail('no card');
      assert.deepEqual(rest, { key: 'notices', wrong: false });
      assert.match(
        text ?? '',
        new RegExp(`^Notifications on an ${it} need ${system} 16\\.4 or later, and this page on`),
      );
      assert.match(text ?? '', /: tap Share, then Add to Home Screen\. Open Tabrika from there and turn this on\./);
      assert.match(text ?? '', /\. The first time, it has you sign in and confirm it is you again\.$/);
    }
    phone.visit.notices(true);
    await settled();
    assert.deepEqual(notices.did(), []);
  });

  it('says that the system needs an update, on an iPhone opened from the Home Screen that has none', TEST, async () => {
    const { phone, notices } = await on(undefined, { set: (each) => (each.can = 'update') });
    const { text, ...rest } = phone.card ?? assert.fail('no card');
    assert.deepEqual(rest, { key: 'notices', wrong: false });
    assert.match(text ?? '', /^Notifications on an iPhone need iOS 16\.4 or later\. Update this iPhone in Settings, /);
    assert.match(visitView(phone.shown, 'iPad', phone.now).lists?.notices?.text ?? '', /need iPadOS 16\.4 or later/);
    phone.visit.notices(true);
    await settled();
    assert.deepEqual(notices.did(), []);
  });

  it('is not there in a browser that has none', TEST, async () => {
    const { phone } = await on(undefined, { set: (each) => (each.can = 'no') });
    assert.deepEqual([phone.view.title, phone.card], ['Your agents', undefined]);
  });

  it(
    'says that they are blocked, and how to allow them, and is right again once the person comes back',
    TEST,
    async () => {
      const { phone, notices } = await on(undefined, { set: (each) => (each.says = 'denied') });
      assert.equal(phone.switch, 'off blocked');
      assert.equal(
        phone.card?.text,
        "Notifications are blocked for this page. Allow them in this iPhone's settings, then come back.",
      );
      phone.visit.notices(true);
      assert.deepEqual(notices.did(), []);
      notices.says = 'granted';
      await phone.visit.wake();
      await settled();
      assert.deepEqual([phone.switch, phone.card?.text], ['off', undefined]);
    },
  );

  it('turns off, though blocked, the address this browser still holds', TEST, async () => {
    const held = address();
    const id = await idOf(held);
    const { phone, end, notices } = await on(held, {
      home: (each) => each.with({ id }),
      set: (each) => (each.says = 'denied'),
    });
    assert.equal(phone.switch, 'on');
    assert.match(phone.card?.text ?? '', /^Notifications are blocked for this page\./);
    await phone.turn();
    assert.deepEqual([notices.did(), await words(end)], [DROPS, [{ t: 'push' }]]);
    await phone.home(end, phone.with());
    assert.equal(phone.switch, 'off blocked');
    phone.visit.notices(true);
    assert.deepEqual(notices.did(), [], 'and only off');
  });

  it('answers no press while the lists above it just moved', TEST, async () => {
    const { phone, end } = await on();
    const off = () => phone.card?.toggle?.press.off;
    assert.equal(off(), false);
    await phone.home(end, phone.with({}, waitingLink));
    assert.equal(off(), true);
    phone.pass(ARM);
    assert.equal(off(), false);
  });
});

describe('an address that does not hold any more', () => {
  it(
    'is made anew with no click, and once a connection, when the computer has another key or no such address',
    TEST,
    async () => {
      for (const { key, id } of [
        { key: OTHER_KEY, id: 'its own' },
        { key: KEY, id: 'none' },
        { key: KEY, id: random(16) },
      ]) {
        const held = address(key);
        const said = id === 'none' ? {} : { id: id === 'its own' ? await idOf(held) : id };
        const { phone, end, notices } = await on(held, { home: (each) => each.with(said) });
        // the old one goes first: a browser refuses another key while one stands
        assert.deepEqual(notices.did(), SUBSCRIBES);
        assert.equal(phone.switch, 'off busy');
        const next = notices.holds.get(ROOM);
        assert.notEqual(next?.to.endpoint, held.to.endpoint);
        assert.deepEqual(await words(end), [{ t: 'push', to: next?.to }]);
        await phone.home(end, phone.with({ id: await idOf(next) }));
        assert.equal(phone.switch, 'on');
        await phone.home(end, phone.with());
        assert.deepEqual([phone.switch, notices.did(), await words(end)], ['off', [], []], 'once');
        // and once more on the next connection
        end.hears.closed(1006);
        await settled();
        const again = await phone.in(phone.with(), await phone.again());
        await settled();
        assert.deepEqual(notices.did(), SUBSCRIBES);
        assert.equal((await words(again))[0]?.t, 'push');
      }
    },
  );

  it('is made anew when its worker stands with no address, which the browser let go by itself', TEST, async () => {
    for (const worker of [true, false]) {
      const { phone, end, notices } = await on(undefined, {
        home: (each) => each.with({ id: random(16) }),
        set: (each) => (worker ? each.workers.add(ROOM) : undefined),
      });
      if (!worker) {
        assert.deepEqual([phone.switch, notices.did(), await words(end)], ['off', [], []], 'another browser');
        continue;
      }
      assert.deepEqual(notices.did(), SUBSCRIBES);
      assert.deepEqual(await words(end), [{ t: 'push', to: notices.holds.get(ROOM)?.to }]);
    }
  });

  it('shows off, and why, when the browser makes none', TEST, async () => {
    const { phone, end } = await on(address(OTHER_KEY), {
      set: (each) => (each.makes = () => Promise.reject(new Error('AbortError'))),
    });
    assert.equal(phone.switch, 'off');
    assert.match(phone.card?.status ?? '', /^This iPhone could not turn them on\. .* try again\.$/);
    assert.deepEqual(await words(end), []);
  });

  it('is left alone while the browser gives this page no notifications', TEST, async () => {
    const { phone, end, notices } = await on(address(OTHER_KEY), { set: (each) => (each.says = 'default') });
    assert.deepEqual([phone.switch, notices.did(), await words(end)], ['off', [], []]);
  });

  it('never comes back after the person turned them off here, though the browser kept it', TEST, async () => {
    const held = address();
    const id = await idOf(held);
    const { phone, end, notices } = await on(held, { home: (each) => each.with({ id }) });
    // and though its storage keeps nothing of that for this page: the page itself remembers
    const { store } = phone;
    const [get, set] = [store.get.bind(store), store.set.bind(store)];
    const refuses = (): never => {
      throw new Error('SecurityError');
    };
    Object.assign(store, {
      get: (name: string) => (name === NOTICES_OFF_KEPT ? refuses() : get(name)),
      set: (name: string, text: string) => (name === NOTICES_OFF_KEPT ? refuses() : set(name, text)),
    });
    notices.keeps = true;
    await phone.turn();
    assert.deepEqual([notices.did(), await words(end)], [DROPS, [{ t: 'push' }]]);
    await phone.home(end, phone.with());
    assert.equal(phone.switch, 'off');
    assert.match(phone.card?.status ?? '', /did not let go of them\. .* block notifications for this page/);
    await phone.home(end, phone.with({}, waitingLink));
    end.hears.closed(1006);
    await settled();
    const next = await phone.in(phone.with(), await phone.again());
    await settled();
    phone.pass(ARM);
    assert.deepEqual([phone.switch, notices.did(), await words(next)], ['off', [], []]);
    // a click brings them back
    notices.keeps = false;
    await phone.turn();
    assert.deepEqual(notices.did(), ['ask', ...SUBSCRIBES]);
    assert.equal((await words(next))[0]?.t, 'push');
  });

  it('never comes back by itself after a reload, nor in another tab of the browser, until a click', TEST, async () => {
    const held = address();
    const id = await idOf(held);
    const { phone, end, notices } = await on(held, { home: (each) => each.with({ id }) });
    const tab = await besides(phone, (each) => each.with({ id }));
    assert.equal(tab.phone.switch, 'on');
    notices.keeps = true;
    await phone.turn();
    assert.deepEqual([notices.did(), await words(end)], [DROPS, [{ t: 'push' }]]);
    await phone.home(end, phone.with());
    for (const page of [tab, await besides(phone, (each) => each.with())]) {
      if (page === tab) await page.phone.home(page.end, page.phone.with());
      await page.phone.visit.wake();
      await settled();
      assert.deepEqual([page.phone.switch, notices.did(), await words(page.end)], ['off', [], []]);
    }
    // a click, on any of them, brings them back everywhere
    notices.keeps = false;
    await tab.phone.turn();
    assert.deepEqual(notices.did(), ['ask', ...SUBSCRIBES]);
    notices.holds.clear();
    const after = await besides(phone, (each) => each.with());
    assert.deepEqual([after.phone.switch, notices.did()], ['off busy', SUBSCRIBES], 'made anew by itself again');
  });
});

describe('a switch that does not turn', () => {
  it('says that the person gave no yes, or that they are blocked from then on', TEST, async () => {
    for (const [answer, shown, says] of [
      [
        'default',
        'off',
        /notifications were not allowed\. Turn them on again, and choose Allow when this iPhone asks\.$/,
      ],
      ['denied', 'off blocked', undefined],
    ] as const) {
      const { phone, end, notices } = await on(undefined, {
        set: (each) => Object.assign(each, { says: 'default', answer }),
      });
      await phone.turn();
      assert.deepEqual([notices.did(), phone.switch, await words(end)], [['ask'], shown, []]);
      if (says === undefined) assert.deepEqual([phone.card?.status, phone.card?.wrong], [undefined, false]);
      else assert.match(phone.card?.status ?? '', says);
      assert.equal(phone.card?.wrong, says !== undefined);
    }
  });

  it('says so when the browser gives no address, or never answers', TEST, async () => {
    const { phone, end, notices } = await on();
    const failed =
      /^This iPhone could not turn them on\. Check that it is online and that this is not a private window, /;
    notices.makes = () => Promise.reject(new Error('AbortError'));
    await phone.turn();
    assert.deepEqual([phone.switch, phone.card?.wrong], ['off', true]);
    assert.match(phone.card?.status ?? '', failed);
    notices.makes = () => new Promise(() => {});
    await phone.turn();
    assert.equal(phone.switch, 'off busy');
    phone.pass(30_000);
    await settled();
    assert.equal(phone.switch, 'off');
    assert.match(phone.card?.status ?? '', failed);
    // the next click works, though the one before never ended
    notices.makes = async (key) => address(key);
    await phone.turn();
    assert.equal((await words(end))[0]?.t, 'push');
    assert.equal(phone.card?.wrong, false);
  });

  it('says when the computer sends nothing there, lets the address go, and offers it no more', TEST, async () => {
    const { phone, end, notices } = await on();
    await phone.turn();
    await words(end);
    notices.did();
    await phone.home(end, phone.with({ refused: true }));
    assert.equal(phone.switch, 'off');
    assert.equal(phone.card?.status, 'Tabrika cannot send notifications to this iPhone.');
    const elsewhere = visitView(phone.shown, 'phone', phone.now).lists?.notices?.status;
    assert.match(elsewhere ?? '', /^Tabrika cannot send to this browser\. Open this page in Safari, Chrome,/);
    assert.deepEqual([notices.did(), notices.holds.size], [DROPS, 0]);
    // the computer may say it again until the page's next word
    await phone.home(end, phone.with({ refused: true }, waitingLink));
    assert.match(phone.card?.status ?? '', /^Tabrika cannot send/);
    assert.deepEqual(notices.did(), []);
  });

  it(
    'says when the computer did not answer, with the connection as it was, and turns if it does later',
    TEST,
    async () => {
      const { phone, end, notices } = await on();
      await phone.turn();
      await words(end);
      phone.pass(15_000);
      await settled();
      assert.equal(phone.switch, 'off');
      assert.match(phone.card?.status ?? '', /^Your computer did not answer, so they may not come\. Try again/);
      phone.pass(60_000);
      await settled();
      assert.equal(end.closed, false, 'a passkey is not asked again for this');
      assert.deepEqual([phone.shown.place.at, await words(end)], ['in', []]);
      await phone.home(end, phone.with({ id: await idOf(notices.holds.get(ROOM)) }));
      assert.deepEqual([phone.switch, phone.card?.status], ['on', undefined]);
    },
  );

  it('is found again when the page was cut off meanwhile: the next connection gives the address', TEST, async () => {
    const { phone, end, notices } = await on();
    let give = (): void => {};
    notices.makes = (key) => new Promise((done) => (give = () => done(address(key))));
    await phone.turn();
    end.hears.closed(1006);
    await settled();
    const next = await phone.in(phone.with(), await phone.again());
    await settled();
    assert.equal(phone.card, undefined, 'the browser is asked one thing at a time');
    notices.did();
    notices.makes = async (key) => address(key);
    give();
    await settled();
    assert.deepEqual(notices.did(), SUBSCRIBES);
    const held = notices.holds.get(ROOM);
    assert.deepEqual(await words(next), [{ t: 'push', to: held?.to }]);
    await phone.home(next, phone.with({ id: await idOf(held) }));
    assert.equal(phone.switch, 'on');
  });
});

describe('what the person has in front of them', () => {
  const seen = { t: 'seen' };
  it('is said once at each word of the computer that lists something waiting, and at each look', TEST, async () => {
    const { phone, end } = await on(undefined, { home: (each) => each.with({}, waitingLink) });
    assert.deepEqual(await words(end), [seen]);
    await phone.home(end, phone.with({}, { writes: [write('open')] }));
    assert.deepEqual(await words(end), [seen]);
    phone.pass(10_000);
    phone.visit.show();
    await settled();
    assert.deepEqual(await words(end), [], 'not by itself');
    await phone.visit.wake();
    assert.deepEqual(
      (await words(end)).filter(({ t }) => t === 'seen'),
      [seen],
    );
    for (const more of [{}, { writes: [write('kept')] }]) {
      await phone.home(end, phone.with({}, more));
      await phone.visit.wake();
      assert.deepEqual(await words(end), [], 'nothing waits');
    }
  });

  it('is not said while nobody looks, and is once they do', TEST, async () => {
    const { phone, end } = await on();
    phone.seen = false;
    await phone.home(end, phone.with({}, waitingLink));
    await phone.visit.wake(); // the network is back, and the page is not looked at
    assert.deepEqual(await words(end), []);
    phone.seen = true;
    await phone.visit.wake();
    assert.deepEqual(await words(end), [seen]);
  });

  it(
    'is said by a browser with no notifications too, and ends no connection though nothing answers it',
    TEST,
    async () => {
      const { phone, end } = await on(undefined, {
        home: (each) => each.with({}, waitingLink),
        set: (each) => (each.can = 'no'),
      });
      assert.deepEqual(await words(end), [seen]);
      phone.pass(60_000);
      await settled();
      assert.deepEqual([end.closed, phone.shown.place.at], [false, 'in']);
    },
  );

  it(
    'waits for the word of each connection: a computer that went back to an older Tabrika hears nothing',
    TEST,
    async () => {
      const { phone, end } = await on(undefined, { home: (each) => each.with({}, waitingLink) });
      await words(end);
      end.hears.closed(1006);
      await settled();
      const next = await phone.in(phone.homeOf(waitingLink), await phone.again());
      await phone.visit.wake();
      assert.deepEqual([await words(next), phone.card], [[], undefined]);
    },
  );
});

// ---- the browser itself ----------------------------------------------------------------------------------------------

const PAGE = 'https://tabrika.example.com';

/** A browser's registrations, as a page of this hub finds them. */
class FakeWorkers {
  readonly calls: string[] = [];
  readonly all = new Map<string, FakeRegistration>();
  /** Whether a new worker runs at once. */
  runs = true;

  async register(script: string | URL, { scope = '/' }: RegistrationOptions = {}): Promise<ServiceWorkerRegistration> {
    this.calls.push(`register ${script} ${scope}`);
    const found = this.all.get(scope) ?? new FakeRegistration(this, scope);
    this.all.set(scope, found);
    return found as unknown as ServiceWorkerRegistration;
  }
  /** As a browser does: the one with the longest scope the address is in. */
  async getRegistration(at: string | URL = '/'): Promise<ServiceWorkerRegistration | undefined> {
    const scopes = [...this.all.keys()].filter((scope) => String(at).startsWith(scope));
    const found = this.all.get(scopes.sort((a, b) => b.length - a.length)[0] ?? '');
    return found as unknown as ServiceWorkerRegistration | undefined;
  }
}
class FakeWorker extends EventTarget {
  state = 'installing';
  becomes(state: string): void {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}
class FakeRegistration {
  readonly scope: string;
  readonly installing: FakeWorker | null;
  readonly waiting = null;
  readonly active: object | null;
  own: PushSubscription | null = null;
  readonly #of: FakeWorkers;
  constructor(of: FakeWorkers, scope: string) {
    this.#of = of;
    this.scope = `${PAGE}${scope}`;
    this.active = of.runs ? {} : null;
    this.installing = of.runs ? null : new FakeWorker();
  }
  readonly pushManager = {
    getSubscription: async (): Promise<PushSubscription | null> => this.own,
    subscribe: async ({ userVisibleOnly, applicationServerKey }: PushSubscriptionOptionsInit) => {
      this.#of.calls.push(`subscribe ${userVisibleOnly}`);
      const { to } = address();
      const [p256dh, auth] = [Buffer.from(to.p256dh, 'base64url'), Buffer.from(to.auth, 'base64url')];
      const bytes = (part: Buffer): ArrayBuffer => new Uint8Array(part).buffer;
      this.own = {
        endpoint: to.endpoint,
        getKey: (name: string) => bytes(name === 'auth' ? auth : p256dh),
        options: { applicationServerKey: bytes(Buffer.from(applicationServerKey as Uint8Array<ArrayBuffer>)) },
        unsubscribe: async () => {
          this.#of.calls.push('unsubscribe');
          this.own = null;
          return true;
        },
      } as unknown as PushSubscription;
      return this.own;
    },
  };
  async unregister(): Promise<boolean> {
    this.#of.calls.push('unregister');
    return this.#of.all.delete(new URL(this.scope).pathname);
  }
}

describe("this browser's own notifications", () => {
  const asks = { permission: 'default' as NotificationPermission, requestPermission: async () => 'default' };
  const parts = (more: Partial<NoticesParts> = {}): NoticesParts => ({
    ...{ workers: new FakeWorkers(), asks, pushes: true, home: false },
    ...more,
  });

  it('are there, or need the Home Screen first on an iPhone or an iPad, or a newer system there, or are not', () => {
    const can = (more: Partial<NoticesParts>, it: string) => noticesBrowser(parts(more), it).can;
    for (const it of ['iPhone', 'iPad', 'Mac', 'phone', 'PC']) assert.equal(can({}, it), 'yes', it);
    for (const none of [{ pushes: false }, { asks: undefined }, { workers: undefined }]) {
      for (const it of ['iPhone', 'iPad']) {
        assert.equal(can(none, it), 'home-screen', it);
        assert.equal(can({ ...none, home: true }, it), 'update', `${it}, from its Home Screen already`);
      }
      for (const it of ['Mac', 'phone', 'PC', 'computer']) assert.equal(can(none, it), 'no', it);
    }
    assert.equal(noticesBrowser(parts({ asks: undefined }), 'Mac').permission(), 'denied');
  });

  it('are asked of the person in the call itself', () => {
    let asked = 0;
    const requestPermission = async () => {
      asked += 1;
    };
    void noticesBrowser(parts({ asks: { permission: 'default', requestPermission } }), 'iPhone').ask();
    assert.equal(asked, 1);
  });

  it('have a worker, an address and a key for each computer', async () => {
    const workers = new FakeWorkers();
    const browser = noticesBrowser(parts({ workers }), 'iPhone');
    const other = id('r');
    assert.deepEqual([await browser.held(ROOM), workers.calls], [undefined, []], 'a look registers nothing');
    assert.equal(await browser.registered(ROOM), false);
    const held = await browser.subscribe(ROOM, KEY);
    assert.deepEqual(workers.calls.splice(0), [`register /push.js /push/${ROOM}/`, 'subscribe true']);
    assert.equal(held.key, KEY);
    const second = await browser.subscribe(other, OTHER_KEY);
    assert.deepEqual([...workers.all.keys()], [`/push/${ROOM}/`, `/push/${other}/`]);
    assert.deepEqual([await browser.held(ROOM), await browser.held(other)], [held, second]);
    workers.calls.splice(0);
    await browser.unsubscribe(ROOM);
    assert.deepEqual([await browser.held(ROOM), await browser.held(other)], [undefined, second]);
    assert.equal(await browser.registered(ROOM), true, 'its worker stands with no address');
    await browser.unregister(ROOM);
    assert.equal(await browser.registered(ROOM), false);
    await browser.unregister(ROOM);
    await browser.unsubscribe(ROOM);
    assert.deepEqual([workers.calls, [...workers.all.keys()]], [['unsubscribe', 'unregister'], [`/push/${other}/`]]);
  });

  it('are none of another worker of this hub, whose scope the browser gives as the nearest', async () => {
    const workers = new FakeWorkers();
    await (await workers.register('/other.js')).pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(65),
    });
    const browser = noticesBrowser(parts({ workers }), 'iPhone');
    assert.deepEqual([await browser.held(ROOM), await browser.registered(ROOM)], [undefined, false]);
    await browser.unregister(ROOM);
    assert.equal(workers.all.size, 1);
  });

  it('wait for the worker to run, and fail when it does not, or with a key that is none', async () => {
    const workers = new FakeWorkers();
    workers.runs = false;
    const browser = noticesBrowser(parts({ workers }), 'iPhone');
    const started = async (state: string): Promise<{ made: Promise<Held>; subscribed: () => boolean }> => {
      workers.all.clear();
      workers.calls.splice(0);
      const made = browser.subscribe(ROOM, KEY);
      made.catch(() => {});
      await settled();
      assert.equal(workers.calls.includes('subscribe true'), false, 'a browser refuses it before');
      const { installing } = workers.all.get(`/push/${ROOM}/`) ?? assert.fail('not registered');
      installing?.becomes('installed');
      installing?.becomes(state);
      return { made, subscribed: () => workers.calls.includes('subscribe true') };
    };
    const good = await started('activated');
    assert.equal((await good.made).key, KEY);
    const bad = await started('redundant');
    await assert.rejects(bad.made);
    assert.equal(bad.subscribed(), false);
    await assert.rejects(browser.subscribe(ROOM, 'not a key!'));
  });
});

describe('the words of the card', () => {
  it('hold no word a person does not use', TEST, async () => {
    const seen = new Set<string>();
    const note = ({ lists }: VisitView): void => {
      const card = lists?.notices;
      for (const text of [card?.text, card?.status, card?.toggle?.hint, card?.toggle?.press.text]) seen.add(text ?? '');
    };
    for (const can of ['yes', 'home-screen', 'update'] as const) {
      const { phone } = await on(undefined, { set: (each) => (each.can = can) });
      const { notices, ...rest } = phone.shown;
      assert.ok(notices);
      const fails = ['no-yes', 'browser', 'refused', 'silent', 'left'] as const;
      const all = [
        notices,
        ...fails.map((failed) => ({ can: 'yes', on: false, blocked: false, failed }) as const),
        ...(['on', 'off'] as const).map((doing) => ({ can: 'yes', on: false, blocked: false, doing }) as const),
        { can: 'yes', on: false, blocked: true } as const,
      ];
      for (const it of ['phone', 'iPhone'])
        for (const each of all) note(visitView({ ...rest, notices: each }, it, phone.now));
    }
    assert.ok(seen.size >= 14, `${seen.size}`);
    for (const text of seen) assert.doesNotMatch(text, /push|subscri|worker|endpoint|token|key\b|\u2014/i);
  });
});
