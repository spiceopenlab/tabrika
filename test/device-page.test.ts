// The page of a device being added (broker/page/talk.ts), run in Node against a relay played by device-page-rig.ts: the
// order of what is said, the one passkey, and each way it ends. No test sleeps: the page's timers run when a test moves
// its clock.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MadePasskey } from '../broker/page/passkey.ts';
import { KEPT, type Shown } from '../broker/page/talk.ts';
import { kindOf, viewOf } from '../broker/page/words.ts';
import { toBase64url } from '../extension/src/bytes.ts';
import { newSalt, passkeyChallenge } from '../extension/src/device-knock.ts';
import { OVER_WHY } from '../src/relay/device-talk.ts';
import {
  HOST,
  invite,
  named,
  PART,
  Page,
  passkey,
  SHARED,
  settled,
  stoppedFor,
  TEST,
  UNTIL,
  UP,
  VERIFIED,
} from './device-page-rig.ts';

describe('a device that is added', () => {
  it('says hello before any passkey, shows the code of its own channel, and is added', TEST, async () => {
    const page = new Page();
    void page.talk.start();
    const end = await page.lines.take();
    assert.equal(end.room, invite.room);
    await end.shake();
    assert.equal((await end.hear())?.t, 'hello');
    await page.talk.create('iPhone'); // no answer yet: the button does nothing
    assert.equal(page.asks.length, 0);
    await end.say({ t: 'ready', until: UNTIL });
    const ready = await page.at('name');
    assert.deepEqual([ready.hub, ready.email, ready.until], ['Work', 'ana@example.com', UNTIL]);

    page.answer = () => passkey(UP | VERIFIED | SHARED);
    void page.talk.create('iPhone');
    const knock = await end.knock();
    assert.deepEqual([knock.name, knock.shared, knock.alg], ['iPhone', true, -7]);
    assert.equal(page.kept.size, 0, 'the tab forgets the link as the passkey is made, so a reload makes no second one');
    const code = await end.code();
    const shown = await page.at('code');
    assert.deepEqual(shown.step, { at: 'code', code, again: false });
    assert.match(code, /^\d{3} \d{3}$/);
    assert.equal(page.homes.length, 0);
    await end.say({ t: 'added' });
    await page.at('added');
    assert.equal(end.closed, true);
    page.pass(3_600_000);
    assert.deepEqual([page.shown.step.at, page.opened], ['added', 1], 'nothing more is tried');
    assert.deepEqual(page.homes, [{ room: invite.room, key: invite.key, credential: knock.credential }]);
  });

  it('asks for exactly the passkey of the contract', TEST, async () => {
    const page = new Page();
    const end = await page.ready();
    void page.talk.create('iPhone');
    await end.knock();
    const [ask] = page.asks;
    assert.ok(ask);
    const { user, challenge, ...rest } = ask.publicKey;
    assert.deepEqual(rest, {
      rp: { id: HOST, name: 'Tabrika' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
    });
    assert.deepEqual([user.name, user.displayName], ['Work, 21 Dec 2026', 'Work, 21 Dec 2026']);
    const id = new Uint8Array(user.id as ArrayBuffer);
    assert.equal(id.length, 64);
    assert.equal(toBase64url(id.subarray(0, 16)), invite.room);
    assert.equal(toBase64url(id.subarray(16, 48)), invite.key);
    assert.ok(id.subarray(48).some((byte) => byte !== 0));
    assert.deepEqual(challenge, await passkeyChallenge(end.h));
  });

  it('names the hub by its host when the link had no name', TEST, async () => {
    const page = new Page();
    page.kept.set(KEPT, PART.split('.').slice(0, 3).join('.'));
    await page.ready();
    assert.equal(page.shown.hub, HOST);
  });
});

describe('an invite that is over', () => {
  for (const why of OVER_WHY) {
    it(`stops with its own words: ${why}`, TEST, async () => {
      for (const coded of [false, true]) {
        const page = new Page();
        const end = coded ? (await page.coded()).end : await page.ready();
        await end.say({ t: 'over', why });
        const shown = await page.at('stopped');
        assert.deepEqual(shown.step, { at: 'stopped', why, made: coded });
        assert.equal(page.kept.size, 0);
        assert.equal(end.closed, true);
        page.pass(3_600_000);
        assert.equal(page.opened, 1);
      }
    });
  }

  it('takes back the ask for a passkey, and uses none that comes all the same', TEST, async () => {
    const page = new Page();
    let give = (_made: MadePasskey): void => undefined;
    page.answer = () => new Promise<MadePasskey>((done) => (give = done));
    const end = await page.ready();
    const making = page.talk.create('iPhone');
    await end.say({ t: 'over', why: 'late' });
    await page.at('stopped');
    assert.equal(page.asks[0]?.signal.aborted, true);
    give(await passkey());
    await making;
    assert.deepEqual(page.shown.step, { at: 'stopped', why: 'late', made: true });
    assert.equal(end.frames.size, 0, 'nothing was asked with it');
  });

  it('is over by the clock when the computer never says so, and after a sleep too', TEST, async () => {
    const early = new Page();
    await early.ready();
    early.pass(5 * 60_000 + 10_000);
    assert.equal(stoppedFor(early.shown), 'late');
    const coded = new Page();
    await coded.coded();
    coded.now += 3_600_000; // its timers slept too
    await coded.talk.wake();
    assert.equal(stoppedFor(coded.shown), 'look', 'the person may have typed the code');
  });
});

describe('a connection that is lost', () => {
  it('is made again before the passkey, which is then asked for in the new channel', TEST, async () => {
    const page = new Page();
    const first = await page.ready();
    first.hears.closed(1006);
    await page.link('lost');
    assert.equal(page.shown.step.at, 'name');
    await page.talk.create('iPhone'); // no channel: the button does nothing
    assert.equal(page.asks.length, 0);
    const second = await page.again();
    await second.open();
    await page.link('up');
    void page.talk.create('iPhone');
    await second.knock();
    assert.deepEqual(page.asks[0]?.publicKey.challenge, await passkeyChallenge(second.h));
    assert.notEqual(second.h, first.h);
  });

  it('asks again with the same passkey, wherever the first connection ended', TEST, async () => {
    // while the browser asks the person
    const during = new Page();
    let give = (_made: MadePasskey): void => undefined;
    during.answer = () => new Promise<MadePasskey>((done) => (give = done));
    const first = await during.ready();
    void during.talk.create('iPhone');
    first.hears.closed(1006);
    await during.link('lost');
    const made = await passkey();
    give(made);
    await during.at('asking');
    const second = await during.again();
    await second.open();
    assert.equal((await second.knock()).credential, toBase64url(new Uint8Array(made.rawId)));

    // after the ask, and again after the code
    second.hears.closed(1006);
    await during.link('lost');
    const third = await during.again();
    await third.open();
    assert.equal((await third.knock()).credential, toBase64url(new Uint8Array(made.rawId)));
    const old = await third.code();
    assert.deepEqual((await during.at('code')).step, { at: 'code', code: old, again: false });
    third.hears.closed(1006);
    await during.link('lost');
    assert.equal(during.shown.step.at, 'code', 'the code stays: the computer may still take it');
    const fourth = await during.again();
    await fourth.open();
    await fourth.knock();
    const code = await fourth.code();
    await during.until(({ step }) => step.at === 'code' && step.again && step.code === code);
    assert.equal(during.asks.length, 1, 'one passkey for one invite');
  });

  it('is made again at once when the page is looked at again, and later each time it fails', TEST, async () => {
    const page = new Page();
    (await page.ready()).hears.closed(1006);
    await page.link('lost');
    void page.talk.wake();
    (await page.lines.take()).hears.closed(1006);
    for (const [index, wait] of [2_000, 4_000, 8_000, 8_000].entries()) {
      await page.until(() => page.opened === index + 2 && page.shown.link === 'lost');
      await settled();
      page.pass(wait - 1);
      assert.equal(page.opened, index + 2);
      (await page.again(1)).hears.closed(1006);
    }
  });

  it('goes on while the hub does not answer, and when a step takes too long', TEST, async () => {
    const page = new Page();
    page.who = 'offline';
    void page.talk.start();
    await page.link('lost');
    assert.equal(page.opened, 0);
    page.who = { email: 'ana@example.com' };
    const silent = await page.again();
    page.pass(20_000);
    assert.equal(silent.closed, true);
    await page.link('lost');
    const end = await page.again(2_000);
    await end.open();
    await page.at('name');
  });

  it('waits for a computer that is away', TEST, async () => {
    const page = new Page();
    void page.talk.start();
    (await page.lines.take()).hears.closed(4503);
    await page.link('away');
    page.pass(4_999);
    assert.equal(page.opened, 1);
    await (await page.again(1)).open();
    await page.at('name');
    assert.equal(page.shown.link, 'up');
  });
});

describe('what the page refuses', () => {
  it('ends a connection whose frame was changed, and shows nothing of it', TEST, async () => {
    const page = new Page();
    void page.talk.start();
    const first = await page.lines.take();
    await first.shake();
    await first.hear();
    const frame = await first.sealed({ t: 'ready', until: UNTIL });
    frame[0] = (frame[0] ?? 0) ^ 1;
    first.hears.frame(frame);
    await page.link('lost');
    assert.equal(first.closed, true);
    assert.equal(page.shown.step.at, 'opening');
    assert.equal(first.frames.size, 0, 'and says nothing');
    // the second time it is no accident: whoever has not the computer's key can only make an answer up
    const second = await page.again();
    second.hears.text('{"joined":true}');
    await second.frames.take();
    second.hears.frame(crypto.getRandomValues(new Uint8Array(48)));
    await page.at('stopped');
    assert.equal(stoppedFor(page.shown), 'refused');
  });

  it('ends a connection that says a word out of its place, or one nobody knows', TEST, async () => {
    for (const word of [{ t: 'added' }, { t: 'code', salt: toBase64url(newSalt()) }, { t: 'allow' }]) {
      const page = new Page();
      const end = await page.ready();
      await end.say(word);
      await page.link('lost');
      assert.equal(end.closed, true, word.t);
      assert.equal(page.shown.step.at, 'name', word.t);
    }
    const page = new Page();
    void page.talk.start();
    const early = await page.lines.take();
    early.hears.text('{"joined":false}');
    await page.link('lost');
    assert.equal(early.frames.size, 0);
  });

  it('refuses a passkey made with no check of the person, and makes no other', TEST, async () => {
    const page = new Page();
    page.answer = () => passkey(UP);
    const end = await page.ready();
    await page.talk.create('iPhone');
    assert.deepEqual(page.shown.step, { at: 'stopped', why: 'unverified', made: true });
    await page.talk.create('iPhone');
    assert.deepEqual([page.asks.length, end.frames.size, page.kept.size], [1, 0, 0]);
  });

  it('refuses a passkey of a kind the computer does not take', TEST, async () => {
    for (const made of [passkey(UP | VERIFIED, 'P-384', -35), passkey(UP | VERIFIED, 'P-256', -8)]) {
      const page = new Page();
      page.answer = () => made;
      const end = await page.ready();
      await page.talk.create('iPhone');
      assert.equal(stoppedFor(page.shown), 'other-key');
      assert.equal(end.frames.size, 0);
    }
  });

  it('asks with no passkey before the computer took the hello of that connection', TEST, async () => {
    const page = new Page();
    const made = await passkey();
    let give = (_: MadePasskey): void => undefined;
    page.answer = () => new Promise((done) => (give = done));
    const first = await page.ready();
    const making = page.talk.create('iPhone');
    first.hears.closed(1006);
    await page.link('lost');
    const next = await page.again();
    await next.shake();
    assert.equal((await next.hear())?.t, 'hello');
    give(made);
    await making;
    assert.equal(next.frames.size, 0);
    await next.say({ t: 'ready', until: UNTIL });
    await next.knock();
  });

  it('stays as it ended when the invite ran out while the passkey was read', TEST, async () => {
    const page = new Page();
    const made = await passkey();
    page.answer = () => made;
    const end = await page.ready();
    const making = page.talk.create('iPhone');
    // the browser gave it, and what it says is not read yet
    for (let turn = 0; turn < 50 && page.kept.size > 0; turn += 1) await Promise.resolve();
    assert.equal(page.kept.size, 0);
    page.pass(3_600_000);
    await making;
    assert.deepEqual(page.shown.step, { at: 'stopped', why: 'late', made: true });
    assert.equal(end.frames.size, 0);
  });

  it(
    'sends nobody to sign in again once the passkey is made, since the tab has no link to come back with',
    TEST,
    async () => {
      const page = new Page();
      const { end } = await page.coded();
      page.who = 'sign-in';
      end.hears.closed(1006);
      await page.link('lost');
      page.pass(1_000);
      await page.at('stopped');
      assert.equal(stoppedFor(page.shown), 'look');
    },
  );

  it('takes no name the computer would refuse', TEST, async () => {
    const page = new Page();
    await page.ready();
    for (const name of ['', ' iPhone', 'x'.repeat(41), 'a\nb']) await page.talk.create(name);
    assert.deepEqual([page.asks.length, page.shown.step.at], [0, 'name']);
  });
});

describe('no passkey was made', () => {
  it('lets the person who stopped it click again, with the link still kept', TEST, async () => {
    const page = new Page();
    const end = await page.ready();
    for (const [answer, note] of [
      [named('NotAllowedError'), 'cancelled'],
      [null, 'cancelled'],
      [named('ConstraintError'), 'no-lock'],
    ] as const) {
      page.answer = () => answer;
      await page.talk.create('iPhone');
      assert.deepEqual(page.shown.step, { at: 'name', note });
      assert.equal(page.kept.get(KEPT), PART);
    }
    page.answer = () => passkey();
    void page.talk.create('iPhone');
    await end.knock();
  });

  it('stops where the browser makes none of these passkeys', TEST, async () => {
    const page = new Page();
    page.answer = () => named('NotSupportedError');
    await page.ready();
    await page.talk.create('iPhone');
    assert.equal(stoppedFor(page.shown), 'no-passkey');
  });
});

describe('a page that cannot begin', () => {
  it('says why, and opens no socket', TEST, async () => {
    for (const [why, page, kept] of [
      ['no-passkey', new Page({ passkeys: false }), 0],
      ['old-browser', new Page({ talk: false }), 0],
      ['no-invite', new Page(), 0],
      ['sign-in', Object.assign(new Page(), { who: 'sign-in' as const }), 1],
      ['not-ready', Object.assign(new Page(), { who: 'not-ready' as const }), 0],
    ] as const) {
      if (why === 'no-invite') page.kept.clear();
      await page.talk.start();
      assert.equal(stoppedFor(page.shown), why);
      assert.deepEqual([page.opened, page.kept.size], [0, kept], why);
    }
  });

  it('says what the hub closed its socket for', TEST, async () => {
    for (const [code, why, kept] of [
      [4403, 'email', 1],
      [4404, 'refused', 0],
      [4429, 'many', 1],
    ] as const) {
      const page = new Page();
      void page.talk.start();
      (await page.lines.take()).hears.closed(code);
      await page.at('stopped');
      assert.deepEqual([stoppedFor(page.shown), page.kept.size], [why, kept]);
      page.pass(60_000);
      assert.equal(page.opened, 1, 'it asks no more by itself');
    }
  });

  it('tries again after too many pages, at the click', TEST, async () => {
    const page = new Page();
    void page.talk.start();
    (await page.lines.take()).hears.closed(4429);
    await page.at('stopped');
    void page.talk.again();
    await (await page.lines.take()).open();
    await page.at('name');
  });

  it('stops when the computer turns it away twice, and says to look there once a code was shown', TEST, async () => {
    const early = new Page();
    void early.talk.start();
    const first = await early.lines.take();
    await first.shake();
    await first.hear();
    first.hears.closed(4001);
    await early.link('lost');
    const second = await early.again();
    await second.shake();
    await second.hear();
    second.hears.closed(4001);
    await early.at('stopped');
    assert.equal(stoppedFor(early.shown), 'refused');

    const late = new Page();
    const { end } = await late.coded();
    end.hears.closed(4503);
    await late.link('away');
    for (const wait of [5_000, 2_000]) {
      const next = await late.again(wait);
      await next.shake();
      await next.hear();
      next.hears.closed(4001);
      if (wait === 5_000) await late.link('lost');
    }
    await late.at('stopped');
    assert.equal(stoppedFor(late.shown), 'look');
  });

  it('reads a last word before the close that follows it', TEST, async () => {
    const page = new Page();
    const { end } = await page.coded();
    const last = await end.sealed({ t: 'added' });
    end.hears.frame(last);
    end.hears.closed(4404);
    await page.until(({ step }) => step.at === 'added' || step.at === 'stopped');
    assert.equal(page.shown.step.at, 'added');
  });
});

describe('the words of the page', () => {
  const base: Shown = {
    step: { at: 'opening' },
    link: 'up',
    hub: 'Work',
    host: HOST,
    name: 'iPhone',
    email: 'ana@example.com',
    until: UNTIL,
  };
  const STOPS = [
    ...['no-invite', 'no-passkey', 'old-browser', 'sign-in', 'not-ready', 'email', 'many', 'refused', 'look'],
    ...['unverified', 'other-key', ...OVER_WHY],
  ] as Extract<Shown['step'], { at: 'stopped' }>['why'][];
  const steps: Shown['step'][] = [
    { at: 'opening' },
    { at: 'name' },
    { at: 'name', note: 'cancelled' },
    { at: 'name', note: 'no-lock' },
    { at: 'making' },
    { at: 'asking' },
    { at: 'code', code: '482 915', again: false },
    { at: 'code', code: '482 915', again: true },
    { at: 'added' },
    ...STOPS.flatMap((why) => [false, true].map((made) => ({ at: 'stopped', why, made }) as const)),
  ];
  const clock = (): string => '10:35';
  const views = steps.flatMap((step) =>
    (['up', 'lost', 'away'] as const).map((link) => viewOf({ ...base, step, link }, 'iPhone', clock)),
  );

  it('say what the device is for once it was added, and nothing of it before', () => {
    const added = viewOf({ ...base, step: { at: 'added' } }, 'iPhone', clock);
    assert.match(added.notice?.text ?? '', /an agent sends you a link, you can open it here/);
    assert.deepEqual(added.press, { does: 'go-on', text: 'See your agents' });
    for (const view of views) {
      const text = JSON.stringify(view);
      assert.doesNotMatch(text, /will be able|notif|\u2014/i);
      if (view.title !== added.title) assert.doesNotMatch(text, /allow|agent/i);
    }
  });

  it('say what to do next at each way to stop, each in words of its own', () => {
    const stops = STOPS.map((why) => viewOf({ ...base, step: { at: 'stopped', why, made: false } }, 'iPhone', clock));
    assert.equal(new Set(stops.map(({ notice }) => notice?.head)).size, STOPS.length);
    for (const { notice, press } of stops) {
      assert.match(notice?.text ?? '', /scan|sign in|ask the person|try again/i, notice?.head);
      if (press !== undefined) assert.notEqual(press.text, '');
    }
    assert.match(
      viewOf({ ...base, step: { at: 'stopped', why: 'old-browser', made: false } }, 'x', clock).notice?.text ?? '',
      /Safari 17, Chrome or Edge 133, Firefox 130/,
    );
  });

  it('name no other email than the one signed in', () => {
    const view = viewOf({ ...base, step: { at: 'stopped', why: 'email', made: false } }, 'iPhone', clock);
    assert.deepEqual(JSON.stringify(view).match(/[\w.]+@[\w.]+\w/g), ['ana@example.com']);
  });

  it('show the code with its end, and that a page that is not heard is trying again', () => {
    const step = { at: 'code', code: '482 915', again: false } as const;
    const view = viewOf({ ...base, step }, 'iPhone', clock);
    assert.equal(view.code?.digits, '482 915');
    assert.match(view.code?.text ?? '', /until 10:35/);
    assert.match(viewOf({ ...base, step, link: 'lost' }, 'iPhone', clock).notice?.text ?? '', /Trying again/);
    assert.match(viewOf({ ...base, step, link: 'away' }, 'iPhone', clock).notice?.text ?? '', /was added/);
  });

  it('propose the name of what the browser says it is', () => {
    const apple = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
    for (const [agent, touch, name, noun] of [
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1', 5, 'iPhone', 'iPhone'],
      [apple, 5, 'iPad', 'iPad'],
      [apple, 0, 'Mac', 'Mac'],
      ['Mozilla/5.0 (Linux; Android 10; K) Chrome/140.0.0.0 Mobile Safari/537.36', 5, 'Android phone', 'phone'],
      ['Mozilla/5.0 (Linux; Android 10; K) Chrome/140.0.0.0 Safari/537.36', 5, 'Tablet', 'tablet'],
      ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0', 0, 'Windows PC', 'PC'],
      ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/140.0.0.0', 0, 'Chromebook', 'Chromebook'],
      ['Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0', 0, 'Linux computer', 'computer'],
      ['', 0, 'My device', 'device'],
    ] as const) {
      assert.deepEqual(kindOf(agent, touch), { name, noun }, agent);
    }
  });
});
