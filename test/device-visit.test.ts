// The page of a device that was added (broker/page/visit.ts, 0.22.0), run in Node against the relay's own channel: how
// it finds the person's computer and is let in, each way it stops, and the page with no link. What it does of an open
// ask is test/device-ask.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HOMES_KEPT, Kept, LINK_KEPT } from '../broker/page/kept.ts';
import { removeChallenge } from '../extension/src/device-allow.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import { ENDED_WHY, type TalkAsk, type TalkHome } from '../src/relay/device-talk.ts';
import { HOST, type RelayEnd, settled, TEST } from './device-page-rig.ts';
import {
  HOME,
  id,
  keptLink,
  known,
  LAPTOP,
  LINK,
  openAsk,
  PAIRING,
  Phone,
  SITES,
  UNTIL,
  wordOf,
} from './device-visit-rig.ts';
import { FakePasskey } from './fake-passkey.ts';

const WHO = /^Confirm it's you to see/;

/** The computer's end is there, and closes before it asks who is there, as an older relay does. */
async function turnedAway(phone: Phone, end: RelayEnd, code = 1000): Promise<void> {
  await end.shake();
  await end.hear();
  end.hears.closed(code);
  await settled();
  assert.ok(phone.drawn.length > 0);
}

describe('a device that comes back', () => {
  it('tells its person nothing before their passkey answered over this very connection', TEST, async () => {
    const phone = new Phone();
    const end = await phone.asked();
    assert.match(phone.view.title, WHO);
    assert.equal(phone.asks.length, 0, 'the page never asks a passkey by itself');
    await phone.entered(end);
    assert.equal(phone.view.loading, true);
    await end.say({ t: 'home', ...phone.homeOf() });
    const open = await end.hear();
    const { id: link, ...rest } = open?.t === 'open' ? open.link : { id: '' };
    assert.equal(link, LINK);
    assert.deepEqual(Object.keys(rest).sort(), ['agent', 'code', 'forMs', 'sites']);
    assert.deepEqual({ ...rest, code: '' }, { code: '', agent: 'research-bot', forMs: 3_600_000, sites: SITES });
  });

  it('asks the passkey in the click itself, of the kept credential, with the person checked', TEST, async () => {
    const phone = new Phone();
    await phone.asked();
    void phone.visit.enter();
    assert.equal(phone.asks.length, 1, 'a browser refuses one asked after an await');
    const [ask] = phone.asks;
    assert.equal(ask?.publicKey.rpId, HOST);
    assert.equal(ask?.publicKey.userVerification, 'required');
    assert.equal(ask?.publicKey.allowCredentials?.length, 1);
    void phone.visit.enter();
    assert.equal(phone.asks.length, 1, 'and once');
  });

  it('hears a word out of its place as no word: before its passkey, a home shows nothing', TEST, async () => {
    const phone = new Phone();
    const end = await phone.asked();
    await end.say({ t: 'home', ...phone.homeOf({ device: 'Somebody else' }) });
    await settled();
    assert.equal(end.closed, true);
    assert.equal(phone.shown.home, undefined);
    assert.equal(phone.shown.link, 'lost');
  });

  it('asks which computer with none kept, and learns it from the passkey alone', TEST, async () => {
    const phone = new Phone({ homes: 0 });
    void phone.visit.start();
    await phone.at('which');
    assert.equal(phone.opened, 0);
    void phone.visit.find();
    assert.deepEqual(phone.asks[0]?.publicKey.allowCredentials, [], 'any passkey of this hub');
    const end = await phone.lines.take();
    assert.deepEqual(JSON.parse(phone.store.get(HOMES_KEPT) ?? ''), [phone.computer]);
    await phone.in(phone.homeOf(), end);
    assert.ok(
      phone.drawn.some(({ place }) => place.at === 'who' && place.again),
      'it says why it asks once more',
    );
  });

  it('says which passkey is none of its own, and lets the person pick again', TEST, async () => {
    const phone = new Phone({ homes: 0 });
    phone.user = new Uint8Array(16);
    void phone.visit.start();
    await phone.at('which');
    await phone.visit.find();
    assert.match(phone.view.failed?.head ?? '', /not one of Tabrika/);
    assert.deepEqual([phone.opened, phone.store.size], [0, 0]);
  });

  it('is a device that was never added when it has no passkey at all', TEST, async () => {
    const phone = new Phone({ homes: 0 });
    phone.answers = 'none';
    void phone.visit.start();
    await phone.at('which');
    await phone.visit.find();
    assert.match(phone.view.title, /can't allow agents yet/);
    assert.equal(phone.view.ways, true);
    assert.equal(phone.visit.linkText(), `https://${HOST}/pair/${phone.tab.get(LINK_KEPT)}`);
    phone.press('copy');
  });

  it('asks which of several computers, and says so when the person gave none', TEST, async () => {
    const phone = new Phone({ homes: 2 });
    phone.answers = 'none';
    void phone.visit.start();
    await phone.at('which');
    await phone.visit.find();
    assert.match(phone.view.failed?.head ?? '', /did not confirm/);
    assert.equal(phone.press('find').busy, false);
  });

  it('stays at the door when the passkey gave no answer, and goes in at the next', TEST, async () => {
    const phone = new Phone();
    const end = await phone.asked();
    phone.answers = 'none';
    await phone.visit.enter();
    assert.match(phone.view.failed?.text ?? '', /passcode/);
    phone.press('other');
    phone.answers = 'right';
    await phone.entered(end);
    await phone.home(end, phone.homeOf());
    assert.equal(phone.shown.place.at, 'in');
  });

  it('forgets the computer that does not know it, whenever it says so', TEST, async () => {
    const phone = new Phone();
    const end = await phone.asked();
    await phone.entered(end);
    await end.say({ t: 'no' });
    await phone.titled(/can't allow agents yet/);
    assert.equal(phone.store.has(HOMES_KEPT), false);

    const later = new Phone({ link: '' });
    const line = await later.in();
    await line.say({ t: 'no' });
    await later.titled(/can't allow agents yet/);
    assert.equal(later.shown.home, undefined, 'and nothing of it is left on the page');
  });

  it('says what each close of the hub means', TEST, async () => {
    for (const [code, title] of [
      [4403, /use another email/],
      [4404, /can't allow agents yet/],
      [4429, /Too many pages/],
      [4503, /isn't answering/],
    ] as const) {
      const phone = new Phone();
      void phone.visit.start();
      const end = await phone.lines.take();
      end.hears.closed(code);
      await phone.titled(title);
    }
  });

  it('says why it cannot start, before any connection', TEST, async () => {
    for (const [phone, title] of [
      [new Phone({ passkeys: false }), /no passkeys/],
      [new Phone({ canTalk: false }), /too old/],
      [new Phone({ link: keptLink('') }), /on your computer/],
    ] as const) {
      await phone.visit.start();
      assert.match(phone.view.title, title);
      assert.equal(phone.opened, 0);
    }
    for (const [who, title] of [
      ['sign-in', /Sign in again/],
      ['not-ready', /not ready for devices/],
    ] as const) {
      const phone = new Phone();
      phone.who = who;
      await phone.visit.start();
      await phone.titled(title);
      assert.equal(phone.opened, 0);
    }
  });

  it('says that a computer twice ended the connection before it asked who is there, and why it may', TEST, async () => {
    const phone = new Phone();
    void phone.visit.start();
    await turnedAway(phone, await phone.lines.take());
    assert.equal(phone.shown.place.at, 'opening', 'once may be an accident');
    await turnedAway(phone, await phone.again());
    assert.match(phone.view.title, /did not let this page in$/);
    assert.match(phone.view.notice?.text ?? '', /older than 0\.22\.0.*no device is left.*three other pages wait/);
    phone.pass(3_600_000);
    assert.equal(phone.opened, 2, 'and tries no more by itself');
  });

  it('takes no lost network for an old computer', TEST, async () => {
    const phone = new Phone();
    void phone.visit.start();
    for (const wait of [1_000, 2_000, 4_000]) {
      await turnedAway(phone, await phone.lines.take(), 1006);
      phone.pass(wait);
    }
    assert.equal(phone.shown.place.at, 'opening');
  });

  it('connects again when it is lost, only while the person looks, and asks them again', TEST, async () => {
    const phone = new Phone({ link: '' });
    const end = await phone.in();
    phone.seen = false;
    end.hears.closed(1006);
    await settled();
    assert.equal(phone.shown.home, undefined, 'what it knew is not shown as if it stood');
    phone.pass(60_000);
    await settled();
    assert.equal(phone.opened, 1);
    phone.seen = true;
    void phone.visit.wake();
    await phone.asked(await phone.lines.take());
    assert.equal(phone.asks.length, 1, 'the passkey waits for their click');
  });

  it('goes to rest once nobody touched it for half an hour, and goes on at a click', TEST, async () => {
    const phone = new Phone();
    void phone.visit.start();
    for (;;) {
      const end = await phone.lines.take();
      end.hears.closed(4503);
      await settled();
      if (phone.shown.place.at === 'stopped') break;
      phone.pass(5 * 60_000);
    }
    assert.match(phone.view.title, /went to rest/);
    void phone.visit.again();
    await phone.asked(await phone.lines.take());
  });

  it('takes nothing it reads back from its storage on trust', () => {
    const { computer } = new Phone();
    for (const text of [
      'no json',
      '{}',
      '[null]',
      JSON.stringify([{ ...computer, room: 'x' }]),
      JSON.stringify([{ ...computer, credential: '<b>' }]),
    ]) {
      const kept = new Map([[HOMES_KEPT, text]]);
      const shelf = {
        getItem: (name: string) => kept.get(name) ?? null,
        setItem: (name: string, value: string) => void kept.set(name, value),
        removeItem: (name: string) => void kept.delete(name),
      };
      assert.deepEqual(new Kept(shelf, shelf).homes(), [], text);
      new Kept(shelf, shelf).keep(computer);
      assert.deepEqual(new Kept(shelf, shelf).homes(), [computer]);
    }
    const none = { getItem: () => assert.fail('SecurityError'), setItem: () => assert.fail(), removeItem: () => {} };
    assert.deepEqual([new Kept(none, none).homes(), new Kept(none, none).link()], [[], undefined]);
  });
});

describe('a link that is not open', () => {
  /** What the page says of a link the computer tells this of. */
  const says = async (ask: TalkAsk): Promise<Phone> => {
    const phone = new Phone();
    await phone.open(ask);
    return phone;
  };

  it('is said in its own words, state by state', TEST, async () => {
    const link = LINK;
    const allowed = { agent: 'research-bot', browser: 'Work laptop', pairing: PAIRING, until: UNTIL };
    const cases: [TalkAsk, RegExp, RegExp][] = [
      [{ link, state: 'checking' }, /^Checking with your computer/, /research-bot to connect/],
      [{ link, state: 'ended', why: 'late' }, /has ended/, /nothing was allowed/],
      [{ link, state: 'ended', why: 'left' }, /has ended/, /nothing was allowed/],
      [
        { link, state: 'ended', why: 'unknown' },
        /can't be used/,
        /answered before.*another computer.*could not check the agent/,
      ],
      [{ link, state: 'ended', why: 'tries' }, /wrong codes/, /Nothing was allowed/],
      [{ link, state: 'refused' }, /^Already refused on your computer/, /got nothing/],
      [{ link, state: 'refused', by: 'Old iPad' }, /^Already refused from Old iPad/, /got nothing/],
      [{ link, state: 'refused', by: 'iPhone' }, /^Already refused from this iPhone/, /got nothing/],
      [{ link, state: 'computer', agent: 'x', until: UNTIL, strangers: ['Work laptop'] }, /first$/, /never used Work/],
      [{ link, state: 'computer', agent: 'x', until: UNTIL, strangers: [] }, /first$/, /answered there alone/],
      [{ link, state: 'allowed', ...allowed }, /can start/, /^In Work laptop, until/],
      [{ link, state: 'answered', ...allowed }, /answered on your computer/, /works in Work laptop until/],
      [{ link, state: 'answered', ...allowed, by: 'Old iPad' }, /answered from Old iPad/, /works in Work laptop/],
      [{ link, state: 'answered', agent: 'x' }, /answered on your computer/, /nothing to do/],
    ];
    for (const [ask, title, lead] of cases) {
      const { view } = await says(ask);
      assert.match(view.title, title);
      assert.match(view.lead ?? '', lead);
      assert.doesNotMatch(JSON.stringify(view), /undefined|\u2014/);
      assert.deepEqual(view.bar, [], 'and offers no Allow');
    }
    assert.equal(ENDED_WHY.length, 4);
  });

  it('is kept in the tab until the computer took it', TEST, async () => {
    const waits = await says({ link: LINK, state: 'checking' });
    assert.equal(waits.tab.has(LINK_KEPT), true);
    assert.equal((await says(openAsk())).tab.has(LINK_KEPT), false);
    assert.equal((await says({ link: LINK, state: 'ended', why: 'late' })).tab.has(LINK_KEPT), false);
  });

  it('is refused while its agent has not come', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open({ link: LINK, state: 'checking' });
    phone.visit.refuse();
    phone.visit.refuse();
    assert.deepEqual(await wordOf(end), { t: 'refuse', link: LINK });
    assert.equal(end.frames.size, 0, 'once');
    await phone.hears(end, { link: LINK, state: 'refused' });
    assert.equal(phone.view.title, 'Refused');
  });

  it('is left alone by a word of another link', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    await phone.hears(end, { link: id('z'), state: 'ended', why: 'late' });
    assert.match(phone.view.title, /wants to use/);
  });

  it(
    'says what was allowed still stands when the computer went to sleep, and asks nothing of the link again',
    TEST,
    async () => {
      const allowed = { agent: 'research-bot', browser: 'Work laptop', pairing: PAIRING, until: UNTIL } as const;
      for (const state of ['allowed', 'answered'] as const) {
        const phone = new Phone();
        const end = await phone.open({ link: LINK, state, ...allowed });
        end.hears.closed(1006);
        await settled();
        phone.pass(1_000);
        (await phone.lines.take()).hears.closed(4503);
        await phone.titled(/isn't answering/);
        assert.match(phone.view.lead ?? '', /^research-bot was allowed until /);
        assert.doesNotMatch(JSON.stringify(phone.view), /Nothing was allowed|asks to use|the link works/);
        phone.pass(5_000);
        await phone.asked(await phone.lines.take());
        assert.equal(phone.view.title, "Confirm it's you to see your agents");
      }
    },
  );

  it('says the agent it allowed is stopped, or has finished, and connects no more by itself', TEST, async () => {
    const working = [{ pairing: PAIRING, agent: 'research-bot', until: UNTIL, browser: LAPTOP, sites: [] }];
    const allowed = { state: 'allowed', agent: 'research-bot', browser: 'Work laptop', pairing: PAIRING } as const;
    for (const stops of [true, false]) {
      const phone = new Phone();
      const end = await phone.open({ link: LINK, ...allowed, until: UNTIL });
      await phone.home(end, phone.homeOf({ working }));
      if (stops) {
        phone.visit.stop([PAIRING]);
        assert.deepEqual(await wordOf(end), { t: 'stop', pairing: PAIRING });
        assert.equal(phone.press('stop').busy, true);
      }
      await phone.home(end, phone.homeOf());
      assert.match(phone.view.title, stops ? /is stopped$/ : /has finished$/);
      end.hears.closed(1006);
      phone.pass(60_000);
      await settled();
      assert.deepEqual([phone.opened, phone.shown.place.at], [1, 'in']);
    }
  });
});

describe('the page with no link', () => {
  const working: TalkHome['working'] = [
    {
      ...{ pairing: PAIRING, agent: 'research-bot', until: UNTIL, browser: LAPTOP, from: 'Old iPad', more: 2 },
      sites: [{ host: 'crm.example.com', write: true }],
    },
    { pairing: id('q'), agent: 'invoice-sync', until: UNTIL, browser: HOME, sites: [] },
  ];
  const other = { credential: id('o'), name: 'Old iPad', added: known.since, used: known.since, own: false };
  const full = (phone: Phone): TalkHome => {
    const { devices, ...home } = phone.homeOf();
    const waiting = [{ link: LINK, agent: 'price-watch', until: UNTIL }];
    return { ...home, waiting, working, devices: [...devices, other] };
  };
  /** The page on this home, its lists answering. */
  const on = async (): Promise<{ phone: Phone; end: RelayEnd }> => {
    const phone = new Phone({ link: '' });
    const end = await phone.in(full(phone));
    phone.pass(1_000);
    phone.visit.show();
    return { phone, end };
  };

  it('lists what waits, what works and the devices, each with its own button', TEST, async () => {
    const { phone } = await on();
    const { lists } = phone.view;
    assert.deepEqual(
      lists?.waiting.map(({ name, press }) => [name, press?.act.does]),
      [['price-watch', 'open']],
    );
    assert.match(lists?.working[0]?.line ?? '', /^In Work laptop\. Changes crm\.example\.com, and 2 more sites\./);
    assert.match(lists?.working[0]?.line ?? '', /Allowed from Old iPad\.$/);
    assert.deepEqual(lists?.stopAll?.act, { does: 'stop', pairings: [PAIRING, id('q')] });
    assert.deepEqual(
      lists?.devices.map(({ name, press }) => [name, press?.act.does]),
      [
        ['iPhone', undefined],
        ['Old iPad', 'ask-removal'],
      ],
      "its own is the computer's to remove",
    );
    const [own, older] = lists?.devices.map(({ line }) => line) ?? [];
    assert.match(own ?? '', /^Added [^.]+\.$/, 'it is in use now');
    assert.match(older ?? '', /^Added .+, not used yet\.$/);
    assert.doesNotMatch(JSON.stringify(phone.view), /undefined|\u2014|notif/i);
  });

  it('says when another device was last used', TEST, async () => {
    const phone = new Phone({ link: '' });
    const home = full(phone);
    const devices = home.devices.map((each) => ({ ...each, used: UNTIL }));
    await phone.in({ ...home, devices });
    assert.match(phone.view.lists?.devices[1]?.line ?? '', /^Added .+\. Last used .+\.$/);
  });

  it('shows the agents in the tab of a link it could not use, at a click and as it loads again', TEST, async () => {
    const phone = new Phone({ link: keptLink('') });
    await phone.visit.start();
    assert.equal(phone.press('again').text, 'See all your agents');
    void phone.visit.again();
    await phone.asked(await phone.lines.take());
    assert.equal(phone.view.title, "Confirm it's you to see your agents");
    assert.equal(phone.tab.size, 0, 'the tab keeps the link no more');
  });

  it('holds its buttons back for a moment as a list moves under the finger', TEST, async () => {
    const { phone, end } = await on();
    assert.equal(phone.view.lists?.stopAll?.off, false);
    await phone.home(end, { ...full(phone), working: [...working].reverse() });
    assert.equal(phone.view.lists?.stopAll?.off, true);
    phone.pass(1_000);
    assert.equal(phone.view.lists?.stopAll?.off, false);
  });

  it('opens a link that waits by its id alone, and goes back to the lists', TEST, async () => {
    const { phone, end } = await on();
    phone.visit.open(id('z'));
    assert.equal(await wordOf(end), undefined, 'one that does not wait is not asked for');
    phone.visit.open(LINK);
    assert.deepEqual(await wordOf(end), { t: 'open', link: { id: LINK } });
    await phone.hears(end, { link: LINK, state: 'ended', why: 'late' });
    assert.match(phone.view.title, /has ended/);
    assert.ok(!phone.presses.some(({ act }) => act.does === 'copy'), 'this page never held that link');
    await phone.visit.list();
    assert.equal(phone.view.title, 'Your agents');
  });

  it('stops all it lists, each once', TEST, async () => {
    const { phone, end } = await on();
    phone.visit.stop([PAIRING, id('q')]);
    phone.visit.stop([PAIRING, id('q')]);
    await settled();
    assert.deepEqual(
      [await end.hear(), await end.hear(), end.frames.size],
      [{ t: 'stop', pairing: PAIRING }, { t: 'stop', pairing: id('q') }, 0],
    );
  });

  it('takes a device off with a passkey that signed that very thing', TEST, async () => {
    const { phone, end } = await on();
    phone.visit.askRemoval(other.credential);
    await settled();
    assert.match(phone.view.dialog?.title ?? '', /Remove Old iPad\?/);
    assert.equal(phone.asks.length, 1, 'only the click asks the passkey');
    void phone.visit.remove();
    assert.equal(phone.asks.length, 2, 'and at once');
    const word = await end.hear();
    assert.ok(word?.t === 'remove' && word.credential === other.credential);
    const [signing, key] = [phone.signing(end), phone.key];
    assert.ok(await assertionHolds(key, HOST, await removeChallenge(signing, other.credential), word.assertion));
    assert.equal(
      await assertionHolds(key, HOST, await removeChallenge(signing, id('x')), word.assertion),
      undefined,
      'no other device goes with it',
    );
    await phone.home(end, phone.homeOf());
    assert.equal(phone.view.dialog, undefined);
  });

  it('says that a device was not removed, and never asks for its own', TEST, async () => {
    const { phone, end } = await on();
    phone.visit.askRemoval(phone.passkey.credential);
    assert.equal(typeof phone.view.dialog, 'undefined');
    phone.visit.askRemoval(other.credential);
    await settled();
    phone.answers = 'none';
    await phone.visit.remove();
    assert.match(phone.view.dialog?.failed?.head ?? '', /was not removed/);
    assert.equal(await wordOf(end), undefined);
    phone.answers = 'right';
    await phone.visit.remove();
    await end.hear();
    phone.pass(10_000);
    assert.match(phone.view.dialog?.failed?.head ?? '', /was not removed/, 'the computer did not do it');
    phone.visit.keepDevice();
    assert.equal(phone.view.dialog, undefined);
  });

  it('sends no answer of a passkey the person closed the question of', TEST, async () => {
    const { phone, end } = await on();
    let give = (): void => undefined;
    phone.answers = new Promise<void>((done) => {
      give = done;
    });
    phone.visit.askRemoval(other.credential);
    await settled();
    void phone.visit.remove();
    phone.visit.keepDevice();
    give();
    assert.equal(await wordOf(end), undefined);
    assert.equal(phone.asks.at(-1)?.signal.aborted, true);
  });

  it('is let in by no other passkey: the answer is the one its computer checks', TEST, async () => {
    const phone = new Phone({ link: '' });
    const end = await phone.asked();
    phone.answers = { by: new FakePasskey() };
    void phone.visit.enter();
    const enter = await end.hear();
    assert.ok(enter?.t === 'enter');
    assert.equal(enter.credential, phone.passkey.credential, 'and says whose it must be');
  });
});
