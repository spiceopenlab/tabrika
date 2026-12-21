// An agent's first change on a site, on the page of the device that allowed the agent (0.23.0; broker/page/writes.ts,
// writes-words.ts), run in Node against the relay's own channel: what the card says, which press counts and what it
// signs, when new numbers are asked, and how it ends. The relay's part is test/device-writes-relay.test.ts's.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WriteCard } from '../broker/page/view.ts';
import { GONE_MS } from '../broker/page/writes.ts';
import { NONCE_AGAIN_MS, NONCE_MS, newNonce, writeChallenge } from '../extension/src/device-allow.ts';
import { whenText } from '../extension/src/pairing.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import { type FromDevice, type TalkHome, type TalkWrite, WRITE_ENDS, WRITE_FAILED } from '../src/relay/device-talk.ts';
import { HOST, type RelayEnd, settled, TEST } from './device-page-rig.ts';
import { id, LAPTOP, LINK, openAsk, PAIRING, Phone, wordOf } from './device-visit-rig.ts';

type Open = Extract<TalkWrite, { state: 'open' }>;
const CRM = 'crm.example.com';
const MAIL = 'mail.example.com';
const ENDS = '2026-12-21T12:05:00.000Z';
const OVER = '2026-12-21T13:00:00.000Z';
/** How long no press counts once a card shows, or changed. */
const ARM = 1_000;

const what = { pairing: PAIRING, agent: 'research-bot', name: 'Research bot', browser: LAPTOP, site: CRM, until: OVER };
/** One that waits, with a new number. */
const waits = (more: Partial<Open> = {}): Open => ({ ...what, state: 'open', ends: ENDS, nonce: newNonce(), ...more });
const ended = (state: (typeof WRITE_ENDS)[number], here: boolean): TalkWrite => ({ ...what, state, here });

/** What the computer says with these: their agent works there. */
const homeWith = (phone: Phone, writes: TalkWrite[], more: Partial<TalkHome> = {}): TalkHome =>
  phone.homeOf({
    working: [{ pairing: PAIRING, agent: 'Research bot', until: OVER, browser: LAPTOP, sites: [] }],
    writes,
    ...more,
  });

/** The page with no link, in, with these on it, once a press counts. */
async function on(...writes: TalkWrite[]): Promise<{ phone: Phone; end: RelayEnd }> {
  const phone = new Phone({ link: '' });
  const end = await phone.in(homeWith(phone, writes));
  phone.pass(ARM);
  return { phone, end };
}
const tells = (phone: Phone, end: RelayEnd, ...writes: TalkWrite[]) => phone.home(end, homeWith(phone, writes));

const cards = (phone: Phone): WriteCard[] => phone.view.writes ?? [];
const card = (phone: Phone, at = 0): WriteCard => {
  const found = cards(phone)[at];
  assert.ok(found, `card ${at}`);
  return found;
};
/** Whether "Allow changes" and "Keep it read-only" answer a press now. */
const answers = (phone: Phone, at = 0): boolean[] => card(phone, at).presses.map(({ off, busy }) => !off && !busy);
const allow = (phone: Phone, { pairing, site }: { pairing: string; site: string } = what) =>
  phone.visit.allowChange(pairing, site);
const keep = (phone: Phone, { pairing, site }: { pairing: string; site: string } = what) =>
  phone.visit.keepChange(pairing, site);

/** What the page said is the Allow of this one, signed on this connection. */
async function signedFor(phone: Phone, end: RelayEnd, write: Open, said: FromDevice | undefined): Promise<void> {
  assert.ok(said?.t === 'write');
  assert.deepEqual([said.pairing, said.site], [write.pairing, write.site]);
  const { pairing, agent, site, nonce } = write;
  const challenge = await writeChallenge(phone.signing(end), { pairing, agent, site, nonce });
  assert.ok(await assertionHolds(phone.key, HOST, challenge, said.assertion));
}

describe('the card of a first change', () => {
  it('says who wants to change what, in which browser, until when, and what no answer does', TEST, async () => {
    const { phone } = await on(waits());
    const [until, ends] = [whenText(OVER, new Date(phone.now)), whenText(ENDS, new Date(phone.now))];
    const { presses, key: _key, ...says } = card(phone);
    assert.deepEqual(says, {
      ...{ title: 'Research bot wants to change crm.example.com', failed: undefined, status: undefined },
      lead: 'In Work laptop. Until now it could only look.',
      notice: {
        tone: 'warning',
        head: `It could then act as you there until ${until}`,
        text: `It could save, edit and delete. Without an answer by ${ends}, it stays read-only and asks again later.`,
      },
      note: 'Your iPhone then asks for your face, finger or passcode.',
    });
    assert.deepEqual(
      presses.map(({ text, look, act, off, busy }) => ({ text, look, act, off, busy })),
      [
        { text: 'Allow changes', look: 'primary', act: { does: 'allow-write', pairing: PAIRING, site: CRM } },
        { text: 'Keep it read-only', look: 'secondary', act: { does: 'keep-write', pairing: PAIRING, site: CRM } },
      ].map((each) => ({ ...each, off: false, busy: false })),
    );
    // the page with its lists is under it, as it is with none
    assert.deepEqual([phone.view.title, phone.view.lists?.working.length], ['Your agents', 1]);
  });

  it(
    'is allowed by the passkey, asked in the click itself, over what the card names, which alone is sent',
    TEST,
    async () => {
      const write = waits();
      const { phone, end } = await on(write);
      await settled();
      const asked = phone.asks.length;
      const done = allow(phone);
      assert.equal(phone.asks.length, asked + 1, 'a browser refuses one asked after an await');
      assert.deepEqual([answers(phone), card(phone).status], [[false, false], 'Confirm on this iPhone…']);
      await done;
      assert.equal(card(phone).status, 'Asking your computer…');
      await signedFor(phone, end, write, await wordOf(end));
      assert.equal(await wordOf(end), undefined);
      // a second press of either says nothing
      await allow(phone);
      keep(phone);
      assert.deepEqual([phone.asks.length, await wordOf(end)], [asked + 1, undefined]);
      await tells(phone, end, ended('allowed', true));
      assert.deepEqual(card(phone).notice, {
        tone: 'success',
        text: `Research bot may now change ${CRM} until ${whenText(OVER, new Date(phone.now))}.`,
      });
      assert.deepEqual(card(phone).presses, []);
    },
  );

  it('is kept read-only at a click, which asks no passkey', TEST, async () => {
    const { phone, end } = await on(waits());
    const asked = phone.asks.length;
    keep(phone);
    assert.deepEqual([answers(phone), card(phone).status], [[false, false], 'Telling your computer…']);
    assert.deepEqual(await wordOf(end), { t: 'keep', pairing: PAIRING, site: CRM });
    assert.equal(phone.asks.length, asked);
    await tells(phone, end, ended('kept', true));
    assert.deepEqual(card(phone).notice, { tone: 'info', text: `It stays read-only on ${CRM}.` });
  });

  it('says how it ended, and that it was answered on the computer when it was', TEST, async () => {
    const { phone, end } = await on(waits());
    const until = whenText(OVER, new Date(phone.now));
    const says = {
      allowed: `Answered on your computer: Research bot may now change ${CRM} until ${until}.`,
      kept: `Answered on your computer: it stays read-only on ${CRM}.`,
      late: `No answer came in time: it stays read-only on ${CRM}. Research bot may ask again at a later change there.`,
    };
    for (const state of WRITE_ENDS) {
      await tells(phone, end, ended(state, false));
      assert.deepEqual([card(phone).title, card(phone).notice?.text], [`Research bot on ${CRM}`, says[state]]);
      await allow(phone);
      keep(phone);
      assert.equal(await wordOf(end), undefined, 'nothing is left to answer');
    }
    await tells(phone, end);
    assert.deepEqual(cards(phone), []);
  });

  it('is one of several, in the order the computer says, and one passkey is asked at a time', TEST, async () => {
    const [first, second] = [waits(), waits({ site: MAIL })];
    const { phone, end } = await on(first, second);
    assert.deepEqual(
      cards(phone).map(({ title }) => title),
      [`Research bot wants to change ${CRM}`, `Research bot wants to change ${MAIL}`],
    );
    let give = () => {};
    phone.answers = new Promise<void>((done) => (give = done));
    const done = allow(phone, second);
    assert.deepEqual(
      [answers(phone, 0), answers(phone, 1)],
      [
        [false, true],
        [false, false],
      ],
    );
    await allow(phone, first);
    give();
    await done;
    await signedFor(phone, end, second, await wordOf(end));
    assert.equal(await wordOf(end), undefined, 'the other was not asked meanwhile');
    keep(phone, first);
    assert.deepEqual(await wordOf(end), { t: 'keep', pairing: PAIRING, site: CRM });
  });
});

describe('a press on a card', () => {
  it('counts for nothing in its first second, nor in the first after what stands there changed', TEST, async () => {
    const phone = new Phone({ link: '' });
    const end = await phone.in(homeWith(phone, []));
    const nothing = async (why: string): Promise<void> => {
      const asked = phone.asks.length;
      assert.deepEqual(answers(phone), [false, false], why);
      await allow(phone);
      keep(phone);
      assert.deepEqual([phone.asks.length, await wordOf(end)], [asked, undefined], why);
    };
    await tells(phone, end, waits());
    await nothing('it just showed');
    phone.pass(ARM - 1);
    await nothing('not a second yet');
    assert.equal(phone.view.wakeAt, phone.now + 1, 'and it is drawn again then');
    phone.pass(1);
    assert.deepEqual(answers(phone), [true, true]);
    // a new number is nothing the person sees
    await tells(phone, end, waits());
    assert.deepEqual(answers(phone), [true, true]);
    await tells(phone, end, waits({ until: '2026-12-21T14:00:00.000Z' }));
    await nothing('it says another time');
    phone.pass(ARM);
    await tells(phone, end, waits({ site: MAIL }), waits({ until: '2026-12-21T14:00:00.000Z' }));
    await nothing('another card stands in its place');
    phone.pass(ARM);
    assert.deepEqual(answers(phone), [true, true]);
  });

  it('waits that second too once the person looks again, when it changed while they did not', TEST, async () => {
    const { phone, end } = await on(waits());
    phone.seen = false;
    await tells(phone, end, waits({ site: MAIL }));
    phone.pass(ARM);
    phone.seen = true;
    await phone.visit.wake();
    assert.deepEqual(answers(phone), [false, false]);
    phone.pass(ARM);
    assert.deepEqual(answers(phone), [true, true]);
  });

  it('is held back on the lists under it as well, which a card that comes or goes moves', TEST, async () => {
    const { phone, end } = await on();
    const stop = () => phone.view.lists?.working[0]?.press?.off;
    phone.pass(ARM);
    assert.equal(stop(), false);
    await tells(phone, end, waits());
    assert.equal(stop(), true);
    phone.pass(ARM);
    assert.equal(stop(), false);
    await tells(phone, end);
    assert.equal(stop(), true);
  });
});

describe('where it stands', () => {
  it('is above the state of the link that allowed its agent, and never over a link that is open', TEST, async () => {
    const phone = new Phone();
    const home = homeWith(phone, [waits()]);
    const end = await phone.in(home);
    const came = phone.now;
    assert.equal((await end.hear())?.t, 'open');
    const none = async (why: string): Promise<void> => {
      phone.pass(ARM);
      assert.deepEqual(cards(phone), [], why);
      await allow(phone);
      keep(phone);
      assert.equal(await wordOf(end), undefined, why);
    };
    await none('the computer did not say yet how the link stands');
    await phone.hears(end, { link: LINK, state: 'checking' });
    await none('its agent did not come yet');
    await phone.hears(end, openAsk());
    await none('the person is asked about the link');
    const allowed = { link: LINK, state: 'allowed' as const, agent: 'research-bot', pairing: PAIRING, until: OVER };
    await phone.hears(end, { ...allowed, browser: 'Work laptop', sites: [{ host: CRM, write: true }] });
    assert.deepEqual([phone.view.title, cards(phone).length], ['research-bot can start', 1]);
    const stop = () => phone.view.buttons.find(({ act }) => act.does === 'stop')?.off;
    assert.deepEqual([...answers(phone), stop()], [false, false, true], 'it just showed, and moved what is under it');
    assert.equal(phone.view.wakeAt, phone.now + ARM, 'it is drawn again as it answers');
    phone.pass(ARM);
    assert.deepEqual([...answers(phone), stop()], [true, true, false]);
    assert.equal(phone.view.wakeAt, came + NONCE_MS, 'and as its number is too old');
    // this computer asks here too, and the words of the Allow say so
    assert.match(phone.view.notice?.text ?? '', /and this page can too while it is open\.$/);
    // and no more once it was answered; one that ended with no answer may be asked again
    const text = async (state: (typeof WRITE_ENDS)[number]): Promise<string> => {
      await phone.home(end, homeWith(phone, [ended(state, true)]));
      return phone.view.notice?.text ?? '';
    };
    assert.match(await text('late'), /asked once more .* while it is open\.$/);
    for (const state of ['allowed', 'kept'] as const)
      assert.equal(await text(state), `Changes ${CRM}. It works in background tabs.`);
  });

  it('is nowhere for a computer that says nothing of them, which is sent nothing it does not know', TEST, async () => {
    const phone = new Phone();
    const { writes: _writes, ...old } = homeWith(phone, []);
    const end = await phone.open(openAsk(), old);
    assert.match(phone.view.detail.join(' '), /first change, not this page\./);
    await phone.hears(end, { link: LINK, state: 'refused' });
    phone.pass(ARM);
    await allow(phone);
    keep(phone);
    phone.pass(3 * NONCE_AGAIN_MS);
    await phone.visit.wake();
    assert.deepEqual([phone.view.writes, await wordOf(end)], [undefined, undefined]);
  });

  it('has the row of its agent say what it may do now: a site it may not change yet is read', TEST, async () => {
    const phone = new Phone({ link: '' });
    const works = { pairing: PAIRING, agent: 'Research bot', until: OVER, browser: LAPTOP };
    const sites = [CRM, MAIL].map((host) => ({ host, write: true }));
    const home = (...writes: TalkWrite[]) => homeWith(phone, writes, { working: [{ ...works, sites }] });
    const end = await phone.in(home());
    const line = (): string => phone.view.lists?.working[0]?.line ?? '';
    const [both, one] = [`Changes ${CRM} and ${MAIL}.`, `Changes ${MAIL}, reads ${CRM}.`];
    assert.ok(line().includes(both), line());
    for (const [write, says] of [
      [waits(), one],
      [ended('kept', true), one],
      [ended('late', true), one],
      [ended('allowed', true), both],
    ] as const) {
      await phone.home(end, home(write));
      assert.ok(line().includes(says), `${write.state}: ${line()}`);
    }
  });

  it('goes with the agent it is about', TEST, async () => {
    const { phone, end } = await on(waits());
    keep(phone);
    await wordOf(end);
    await phone.home(end, homeWith(phone, [], { working: [] }));
    assert.deepEqual(cards(phone), []);
  });
});

describe('an answer that did not count', () => {
  it('says why and what to do next, and the next one is signed with a number that was never used', TEST, async () => {
    const says = {
      passkey: 'Your iPhone did not confirm it was you. Try again, or use your passcode.',
      late: 'Your answer came too late. Try again, a little faster.',
      changed: 'The question had moved on in Work laptop. Look at it again, or answer it on your computer.',
      browser: 'Work laptop did not answer. Try again, or answer it on your computer.',
    };
    let write = waits();
    const { phone, end } = await on(write);
    for (const failed of WRITE_FAILED) {
      await allow(phone);
      await signedFor(phone, end, write, await wordOf(end));
      // a list that was on its way says nothing of the answer
      await tells(phone, end, write);
      assert.equal(card(phone).status, 'Asking your computer…');
      // the browser gave no new number: Allow waits, and the page asks for one
      await tells(phone, end, { ...write, failed });
      phone.pass(ARM);
      assert.deepEqual(card(phone).failed, { tone: 'warning', head: 'Nothing was allowed', text: says[failed] });
      assert.deepEqual([answers(phone), card(phone).status], [[false, true], 'Asking your computer again…']);
      assert.deepEqual(await wordOf(end), { t: 'numbers' });
      write = waits();
      await tells(phone, end, write);
      assert.deepEqual([answers(phone), card(phone).failed?.text], [[true, true], says[failed]]);
      phone.pass(5_000);
    }
    keep(phone);
    assert.equal(card(phone).failed, undefined);
    assert.equal((await wordOf(end))?.t, 'keep');
    await tells(phone, end, { ...write, failed: 'browser' });
    assert.equal(card(phone).failed?.text, says.browser);
    // of an answer that was not given here, it says nothing
    phone.pass(ARM);
    await allow(phone);
    await wordOf(end);
    await tells(phone, end, waits({ site: MAIL, failed: 'late' }));
    assert.equal(card(phone).failed, undefined);
  });

  it('is no answer of the passkey, or one to what changed meanwhile, which goes nowhere', TEST, async () => {
    const { phone, end } = await on(waits());
    phone.answers = 'none';
    await allow(phone);
    assert.match(card(phone).failed?.text ?? '', /^Your iPhone did not confirm it was you\./);
    assert.equal(await wordOf(end), undefined);
    phone.pass(ARM);
    let give = () => {};
    phone.answers = new Promise<void>((done) => (give = done));
    const done = allow(phone);
    await tells(phone, end, waits({ until: '2026-12-21T18:00:00.000Z' }));
    give();
    await done;
    assert.match(card(phone).failed?.text ?? '', /^What is asked changed while you confirmed, so nothing was sent\./);
    assert.equal(await wordOf(end), undefined);
  });

  it('is one the computer ended first: the question to the passkey is taken back', TEST, async () => {
    const { phone, end } = await on(waits());
    phone.answers = new Promise<void>(() => {});
    const done = allow(phone);
    await tells(phone, end, ended('kept', false));
    assert.equal(phone.asks.at(-1)?.signal.aborted, true);
    await done;
    assert.equal(card(phone).notice?.text, `Answered on your computer: it stays read-only on ${CRM}.`);
    assert.equal(await wordOf(end), undefined);
  });

  it('is said to be nobody knows how, when the computer says no more of the question', TEST, async () => {
    const { phone, end } = await on(waits());
    await allow(phone);
    await wordOf(end);
    await tells(phone, end);
    assert.deepEqual([card(phone).title, card(phone).presses], [`Research bot on ${CRM}`, []]);
    assert.match(card(phone).notice?.text ?? '', /did not say whether it took your answer\. Look at it there\.$/);
    // it goes by itself once it was there for a minute
    phone.pass(GONE_MS - 1);
    assert.equal(phone.view.writes?.length, 1);
    phone.pass(1);
    assert.deepEqual(phone.view.writes ?? [], []);
    // and once there is a word of it, or another ask of the same
    await tells(phone, end, waits());
    phone.pass(ARM);
    assert.deepEqual(answers(phone), [true, true]);
    phone.answers = new Promise<void>(() => {});
    const done = allow(phone);
    await tells(phone, end);
    await done;
    assert.match(card(phone).notice?.text ?? '', /took it back before you answered, so nothing was allowed from here/);
  });
});

describe('the numbers it signs with', () => {
  it('are asked anew after 90 seconds, once, while the person looks and no passkey is asked', TEST, async () => {
    const write = waits();
    const { phone, end } = await on(write);
    phone.pass(NONCE_AGAIN_MS - ARM - 1);
    // said again, it is no younger
    await tells(phone, end, write);
    assert.equal(await wordOf(end), undefined);
    phone.pass(1);
    assert.deepEqual([await wordOf(end), await wordOf(end)], [{ t: 'numbers' }, undefined]);
    const next = waits();
    await tells(phone, end, next);
    // as the passkey is asked, the number it signs stays the one
    let give = () => {};
    phone.answers = new Promise<void>((done) => (give = done));
    const done = allow(phone);
    phone.pass(NONCE_AGAIN_MS);
    assert.equal(await wordOf(end), undefined);
    give();
    await done;
    await signedFor(phone, end, next, await wordOf(end));
  });

  it('are asked at the return of a person who did not look, and not when they are young', TEST, async () => {
    const { phone, end } = await on(waits());
    await phone.visit.wake();
    assert.equal(await wordOf(end), undefined, 'they are young');
    phone.seen = false;
    phone.pass(2 * NONCE_AGAIN_MS);
    assert.equal(await wordOf(end), undefined, 'nobody looks');
    phone.seen = true;
    await phone.visit.wake();
    assert.deepEqual([await wordOf(end), await wordOf(end)], [{ t: 'numbers' }, undefined]);
  });

  it('that are two minutes old sign nothing: Allow waits for new ones, and Read does not', TEST, async () => {
    const { phone, end } = await on(waits());
    const asked = phone.asks.length;
    phone.pass(NONCE_MS - ARM);
    phone.visit.show();
    assert.deepEqual([answers(phone), card(phone).status], [[false, true], 'Asking your computer again…']);
    await allow(phone);
    assert.equal(phone.asks.length, asked);
    // asked again every few seconds, no more, until they come
    const times: string[] = [];
    for (let word = await wordOf(end); word !== undefined; word = await wordOf(end)) times.push(word.t);
    assert.ok(times.length > 1 && times.length <= 8 && times.every((t) => t === 'numbers'), times.join());
    await tells(phone, end, waits());
    assert.deepEqual(answers(phone), [true, true]);
  });

  it('are asked for nothing that ended', TEST, async () => {
    const { phone, end } = await on(ended('kept', true));
    phone.pass(2 * NONCE_MS);
    await phone.visit.wake();
    assert.equal(await wordOf(end), undefined);
  });
});

describe('a connection that is lost', () => {
  it('is made again while one waits, though the link of the page is over', TEST, async () => {
    const phone = new Phone();
    const end = await phone.in(homeWith(phone, [waits()]));
    await end.hear();
    await phone.hears(end, { link: LINK, state: 'refused' });
    assert.equal(cards(phone).length, 1);
    end.hears.closed(1006);
    await settled();
    assert.equal(phone.shown.link, 'lost');
    assert.deepEqual(cards(phone), []);
    // with none that waits, there is nothing to connect again for
    const next = await phone.in(homeWith(phone, [ended('kept', true)]), await phone.again());
    await next.hear();
    await phone.hears(next, { link: LINK, state: 'refused' });
    next.hears.closed(1006);
    await settled();
    assert.equal(phone.view.title, 'Already refused on your computer');
  });

  it('with an answer on its way is said to have ended nobody knows how, or is asked again', TEST, async () => {
    const { phone, end } = await on(waits(), waits({ site: MAIL }));
    keep(phone);
    keep(phone, { pairing: PAIRING, site: MAIL });
    end.hears.closed(1006);
    await settled();
    const next = await phone.in(homeWith(phone, [waits({ site: MAIL })]), await phone.again());
    phone.pass(ARM);
    assert.deepEqual(
      cards(phone).map(({ title }) => title),
      [`Research bot wants to change ${MAIL}`, `Research bot on ${CRM}`],
    );
    assert.deepEqual(answers(phone), [true, true]);
    assert.match(card(phone, 1).notice?.text ?? '', /did not say whether it took your answer/);
    assert.equal(await wordOf(next), undefined);
  });
});

describe('a name the computer has no more', () => {
  it('leaves the card to say the browser on the computer', TEST, async () => {
    const { phone } = await on(waits({ browser: id('z') }));
    assert.equal(card(phone).lead, 'In your browser. Until now it could only look.');
  });
});
