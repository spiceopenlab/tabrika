// An open ask on the page of a device that was added (broker/page/ask.ts and visit.ts, 0.22.0), run in Node against the
// relay's own channel: what Allow signs is what the page shows at the click and what the relay would build itself; an ask
// that moved never goes with the old click; and each way it is not allowed says so and lets the person try again.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { allowChallenge, type DeviceAllow, NONCE_AGAIN_MS, NONCE_MS, newNonce } from '../extension/src/device-allow.ts';
import { ARM_MS } from '../extension/src/pairing.ts';
import type { Site } from '../extension/src/protocol.ts';
import { assertionHolds } from '../extension/src/webauthn.ts';
import { FAILED_WHY, type FromDevice } from '../src/relay/device-talk.ts';
import { HOST, type RelayEnd, settled, TEST } from './device-page-rig.ts';
import { BRAVE, HOME, known, LAPTOP, LINK, type Open, openAsk, Phone, wordOf } from './device-visit-rig.ts';

type Allowed = Extract<FromDevice, { t: 'allow' }>;
const HOUR = 3_600_000;
const [CRM, DOCS] = ['crm.example.com', 'docs.example.com'];

/** The person allows, and what the page sent. */
async function allow(phone: Phone, end: RelayEnd): Promise<Allowed> {
  assert.equal(phone.press('allow').off, false);
  void phone.visit.allow();
  const word = await end.hear();
  assert.ok(word?.t === 'allow');
  return word;
}

/** Whether the passkey signed this Allow, as the relay builds it from what it knows and what the page sent. */
async function signedFor(
  phone: Phone,
  end: RelayEnd,
  sent: Allowed,
  ask: Open,
  other: Partial<DeviceAllow> = {},
): Promise<boolean> {
  const { agent, agentKey, takers, link } = ask;
  const nonce = takers.find(({ browser }) => browser === sent.browser)?.nonce ?? '';
  const { grant, name } = sent;
  const statement = { link, agent, agentKey, nonce, grant, ...(name === undefined ? {} : { name }), ...other };
  const challenge = await allowChallenge(phone.signing(end), statement);
  return (await assertionHolds(phone.key, HOST, challenge, sent.assertion)) !== undefined;
}

const fresh = [{ browser: LAPTOP, nonce: newNonce() }];

describe('an open ask', () => {
  it('is allowed as the page shows it, signed for that link, agent, key, number and grant alone', TEST, async () => {
    const phone = new Phone();
    const ask = openAsk();
    const end = await phone.open(ask);
    assert.match(phone.view.title, /^research-bot wants to use your browser$/);
    assert.equal(phone.view.summary?.does, 'Changes');
    const sent = await allow(phone, end);
    assert.deepEqual([sent.link, sent.browser, sent.name], [LINK, LAPTOP, undefined]);
    assert.deepEqual(sent.grant, { sites: ask.sites, forMs: HOUR });
    assert.ok(await signedFor(phone, end, sent, ask));
    const { grant } = sent;
    for (const other of [
      { link: 'z'.repeat(21).concat('A') },
      { agent: 'other-bot' },
      { agentKey: newNonce() },
      { nonce: newNonce() },
      { name: 'Research' },
      { grant: { ...grant, forMs: 2 * HOUR } },
      { grant: { ...grant, writeNow: [CRM] } },
      { grant: { ...grant, sites: [...grant.sites, { host: 'mail.example.com', write: false }] } },
    ] satisfies Partial<DeviceAllow>[]) {
      assert.equal(await signedFor(phone, end, sent, ask, other), false, JSON.stringify(other));
    }
  });

  it('is allowed with what the person kept of it, and no more', TEST, async () => {
    const phone = new Phone();
    const ask = openAsk();
    const end = await phone.open(ask);
    phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
    phone.visit.change({ kind: 'access', host: DOCS, access: 'change' });
    phone.visit.change({ kind: 'skip', host: CRM, skip: true });
    phone.visit.change({ kind: 'length', forMs: 15 * 60_000 });
    assert.match(phone.view.summary?.text ?? '', /^crm\.example\.com\. No second question.*for 15 minutes\.$/);
    const sent = await allow(phone, end);
    assert.deepEqual(sent.grant, { sites: [{ host: CRM, write: true }], forMs: 15 * 60_000, writeNow: [CRM] });
    assert.ok(await signedFor(phone, end, sent, ask));
  });

  it('asks the passkey in the click itself, once, and locks every choice until the answer', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    let give = (): void => undefined;
    phone.answers = new Promise<void>((done) => {
      give = done;
    });
    void phone.visit.allow();
    assert.equal(phone.asks.length, 2, 'a browser refuses one asked after an await');
    void phone.visit.allow();
    assert.equal(phone.asks.length, 2);
    assert.deepEqual([phone.view.locked, phone.press('allow').busy, phone.press('refuse').off], [true, true, true]);
    phone.visit.change({ kind: 'access', host: CRM, access: 'off' });
    assert.equal(phone.view.summary?.does, 'Changes', 'the page shows what is being signed');
    phone.visit.refuse();
    give();
    const word = await end.hear();
    assert.ok(word?.t === 'allow');
    assert.equal(word.grant.sites.length, 2, 'a choice made meanwhile is none');
    assert.equal(await wordOf(end), undefined);
    assert.equal(phone.view.status, 'Asking your computer…');
  });

  it('is not allowed in its first moment, with no site, or with numbers that are too old', TEST, async () => {
    const phone = new Phone();
    const end = await phone.in();
    await end.hear();
    const nothing = async (why: string): Promise<void> => {
      assert.equal(phone.press('allow').off, true, why);
      await phone.visit.allow();
      assert.equal(phone.asks.length, 1, why);
    };
    await phone.hears(end, openAsk());
    await nothing('it just showed');
    phone.pass(ARM_MS);
    assert.equal(phone.press('allow').off, false);
    phone.visit.changeAll('off');
    assert.match(phone.view.hint ?? '', /at least one site/);
    await nothing('no site');
    phone.visit.changeAll('read');
    assert.equal(phone.press('allow').off, false);
    phone.seen = false;
    phone.pass(NONCE_MS);
    await nothing('old numbers');
    assert.equal(await wordOf(end), undefined);
  });

  it('lowers its button for a moment as it changed, and says so', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.visit.change({ kind: 'access', host: CRM, access: 'read' });
    const changed = async (ask: Open): Promise<void> => {
      await phone.hears(end, ask);
      assert.match(phone.view.failed?.head ?? '', /What is asked changed/);
      assert.equal(phone.press('allow').off, true);
      await phone.visit.allow();
      assert.equal(phone.asks.length, 1);
      phone.pass(ARM_MS);
    };
    // the same sites, of an agent this browser now has another name for: the person's choice stays
    await changed(openAsk({ takers: [{ browser: LAPTOP, known: { ...known, name: 'Research' }, nonce: newNonce() }] }));
    assert.match(phone.view.summary?.text ?? '', /^crm\.example\.com and docs/);
    // other sites: another ask, whose choice starts over, as on the computer
    const mail: Site = { host: 'mail.example.com', write: false };
    const other = openAsk({ sites: [...openAsk().sites, mail] });
    await changed(other);
    assert.equal(phone.view.summary?.does, 'Changes');
    const sent = await allow(phone, end);
    assert.equal(sent.grant.sites.length, 3);
    assert.ok(await signedFor(phone, end, sent, other));
  });

  it('is not lowered by new numbers alone, and signs the newest', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    const ask = openAsk();
    await phone.hears(end, ask);
    assert.equal(phone.press('allow').off, false);
    assert.ok(await signedFor(phone, end, await allow(phone, end), ask));
  });

  it('that moved while the person confirmed goes nowhere with that answer', TEST, async () => {
    const moves: Partial<Open>[] = [
      { forMs: 8 * HOUR },
      { sites: [{ host: CRM, write: true }] },
      { agentKey: newNonce().concat(newNonce()).slice(0, 42).concat('A') },
      { takers: [{ browser: LAPTOP, known: { ...known, name: 'Research' }, nonce: newNonce() }] },
    ];
    for (const more of moves) {
      const phone = new Phone();
      const end = await phone.open();
      let give = (): void => undefined;
      phone.answers = new Promise<void>((done) => {
        give = done;
      });
      void phone.visit.allow();
      await phone.hears(end, openAsk(more));
      give();
      assert.equal(await wordOf(end), undefined, JSON.stringify(more));
      assert.equal(phone.view.title, 'Nothing was allowed');
      assert.match(phone.view.lead ?? '', /changed while you confirmed/);
      assert.equal(phone.press('allow').off, true);
      phone.pass(ARM_MS);
      phone.answers = 'right';
      await allow(phone, end);
    }
  });

  it('answered elsewhere while the person confirmed takes the question back', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.answers = new Promise<void>(() => undefined);
    void phone.visit.allow();
    await phone.hears(end, { link: LINK, state: 'answered', agent: 'research-bot' });
    assert.equal(phone.asks.at(-1)?.signal.aborted, true);
    assert.equal(await wordOf(end), undefined);
    assert.match(phone.view.title, /^Already answered/);
  });

  it('stays when the passkey gave none, and says so', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.answers = 'none';
    await phone.visit.allow();
    assert.deepEqual(
      [phone.view.title, phone.view.lead],
      ['Nothing was allowed', 'Your iPhone did not confirm it was you.'],
    );
    assert.match(phone.view.failed?.text ?? '', /still waiting, until/);
    assert.equal(phone.press('allow').text, 'Try again');
    assert.ok(phone.view.choice, 'what would be signed is still on the page');
    phone.answers = 'right';
    await allow(phone, end);
  });

  it('says each reason the computer gives, and the next try is a whole new one', TEST, async () => {
    const heads = new Set<string>();
    for (const failed of FAILED_WHY) {
      const phone = new Phone();
      const end = await phone.open();
      await allow(phone, end);
      const again = openAsk({ failed });
      await phone.hears(end, again);
      assert.equal(phone.view.title, 'Nothing was allowed', failed);
      assert.doesNotMatch(JSON.stringify(phone.view), /undefined|\u2014/);
      heads.add(`${phone.view.lead} ${phone.view.failed?.head}`);
      phone.pass(ARM_MS);
      assert.ok(await signedFor(phone, end, await allow(phone, end), again), failed);
    }
    assert.equal(heads.size, FAILED_WHY.length, 'each in its own words');
  });

  it('says a failure once: a word that names it with no Allow under way is none', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open(openAsk({ failed: 'late' }));
    assert.match(phone.view.title, /wants to use/);
    await allow(phone, end);
    await phone.hears(end, openAsk({ failed: 'late' }));
    assert.equal(phone.view.title, 'Nothing was allowed');
    phone.visit.change({ kind: 'length', forMs: HOUR });
    assert.match(phone.view.title, /wants to use/);
  });

  it('is refused at a click, with no passkey', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.visit.refuse();
    phone.visit.refuse();
    assert.deepEqual(await wordOf(end), { t: 'refuse', link: LINK });
    assert.equal(end.frames.size, 0);
    assert.equal(phone.asks.length, 1);
    await phone.hears(end, { link: LINK, state: 'refused' });
    assert.equal(phone.view.title, 'Refused');
    end.hears.closed(1006);
    await settled();
    assert.equal(phone.view.title, 'Refused', 'also once the connection is over');
  });
});

describe('an agent that must show its code', () => {
  const ask = (more: Partial<Open> = {}): Open => openAsk({ takers: fresh, code: 'needed', ...more });

  it('is allowed once the computer said the code matches, under the name on the page', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open(ask());
    assert.match(phone.view.title, /never used Work laptop$/);
    assert.equal(phone.view.focus, 'code');
    phone.visit.type('48291');
    assert.equal(await wordOf(end), undefined);
    phone.visit.type('482 915');
    phone.visit.type('482 916');
    assert.deepEqual(await wordOf(end), { t: 'code', link: LINK, typed: '482915' });
    assert.equal(end.frames.size, 0, 'one at a time');
    assert.equal(phone.press('allow').off, true);
    await phone.hears(end, ask({ code: 'wrong', triesLeft: 2 }));
    assert.match(phone.view.code?.note ?? '', /doesn't match.*2 tries left/);
    phone.visit.type('482916');
    await end.hear();
    const right = ask({ code: 'right' });
    await phone.hears(end, right);
    assert.deepEqual([phone.view.code?.value, phone.view.code?.locked], ['482916', true]);
    assert.equal(phone.press('allow').off, true, 'for a moment');
    phone.pass(ARM_MS);
    phone.visit.change({ kind: 'name', name: 'Researcher' });
    const sent = await allow(phone, end);
    assert.equal(sent.name, 'Researcher');
    assert.ok(await signedFor(phone, end, sent, right));
    assert.equal(await signedFor(phone, end, sent, right, { name: 'Another' }), false);
  });

  it('is allowed after the page was loaded again, which holds no digit of the code', TEST, async () => {
    const phone = new Phone();
    const right = ask({ code: 'right' });
    const end = await phone.open(right);
    assert.doesNotMatch(phone.view.code?.value ?? '', /\d/);
    assert.match(phone.view.code?.note ?? '', /matches/);
    const sent = await allow(phone, end);
    assert.deepEqual(Object.keys(sent).sort(), ['assertion', 'browser', 'grant', 'link', 'name', 't']);
    assert.ok(await signedFor(phone, end, sent, right));
  });

  it('is not allowed under no name, or one no list could show', TEST, async () => {
    const phone = new Phone();
    await phone.open(ask({ code: 'right' }));
    for (const name of ['', '   ', 'a‮b']) {
      phone.visit.change({ kind: 'name', name });
      assert.equal(phone.press('allow').off, true, JSON.stringify(name));
      await phone.visit.allow();
    }
    assert.equal(phone.asks.length, 1);
  });
});

describe('a computer with several browsers', () => {
  const browsers = [
    { id: LAPTOP, name: 'Work laptop', open: true },
    { id: HOME, name: 'Home', open: true },
    { id: BRAVE, name: 'Brave', open: false },
  ];
  const takers = [
    { browser: LAPTOP, known, nonce: newNonce() },
    { browser: HOME, known: { ...known, name: 'Research' }, nonce: newNonce() },
  ];

  it('lets the person pick the one that takes it, and signs with the number of that one', TEST, async () => {
    const phone = new Phone();
    const ask = openAsk({ takers });
    const end = await phone.open(ask, phone.homeOf({ browsers }));
    assert.deepEqual(
      phone.view.browsers?.rows.map(({ text, off, picked }) => [text, off, picked]),
      [
        ['Work laptop', false, true],
        ['Home', false, false],
        ['Brave, not open on your computer', true, false],
      ],
    );
    phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
    phone.visit.pick(BRAVE);
    assert.equal(phone.view.browsers?.picked, 'Work laptop', 'one that is not open takes nothing');
    phone.visit.pick(HOME);
    assert.match(phone.view.title, /^Research wants/);
    assert.match(phone.view.summary?.text ?? '', /In Home, for 1 hour/);
    assert.equal(phone.press('allow').off, true, 'what is asked now is another thing');
    phone.pass(ARM_MS);
    const sent = await allow(phone, end);
    assert.deepEqual([sent.browser, sent.grant.sites.length], [HOME, 1]);
    assert.ok(await signedFor(phone, end, sent, ask));
  });

  it('moves to another browser when the one picked is gone, and waits for the person again', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open(openAsk({ takers }), phone.homeOf({ browsers }));
    phone.visit.pick(HOME);
    phone.pass(ARM_MS);
    assert.equal(phone.press('allow').off, false);
    await phone.hears(end, openAsk({ takers: takers.slice(0, 1) }));
    assert.equal(phone.view.browsers?.picked, 'Work laptop');
    assert.equal(phone.press('allow').off, true);
    assert.match(phone.view.failed?.head ?? '', /changed/);
  });

  it('says that the browser not knowing the agent is asked of as a new one', TEST, async () => {
    const phone = new Phone();
    const some = [takers[0] ?? assert.fail(), { browser: HOME, nonce: newNonce() }];
    await phone.open(openAsk({ takers: some, code: 'right' }), phone.homeOf({ browsers }));
    assert.equal(phone.view.name, undefined);
    phone.visit.pick(HOME);
    assert.match(phone.view.title, /never used Home$/);
    assert.ok(phone.view.name);
  });
});

describe('the numbers and the connection of an open ask', () => {
  const asksNew = { t: 'fresh', link: LINK };

  it('are asked again well before they are too old, while the person looks', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.pass(NONCE_AGAIN_MS - ARM_MS);
    assert.deepEqual(await wordOf(end), asksNew);
    await phone.hears(end, openAsk());
    phone.seen = false;
    phone.pass(10 * NONCE_AGAIN_MS);
    assert.equal(await wordOf(end), undefined, 'nothing is asked for a page nobody looks at');
    phone.seen = true;
    await phone.visit.wake();
    phone.pass(0);
    assert.deepEqual(await wordOf(end), asksNew, 'and at once as they come back');
    assert.equal(phone.press('allow').off, true);
    await phone.hears(end, openAsk());
    assert.equal(phone.press('allow').off, false);
  });

  it('are left alone while the passkey is asked: it signs those it was given', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    let give = (): void => undefined;
    phone.answers = new Promise<void>((done) => {
      give = done;
    });
    void phone.visit.allow();
    phone.pass(NONCE_AGAIN_MS);
    assert.equal(await wordOf(end), undefined);
    give();
    assert.equal((await end.hear())?.t, 'allow');
  });

  it('wait for a look when the ask changed unseen', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    phone.seen = false;
    await phone.hears(end, openAsk({ forMs: 8 * HOUR }));
    phone.pass(ARM_MS);
    phone.seen = true;
    await phone.visit.wake();
    assert.equal(phone.press('allow').off, true);
    phone.pass(ARM_MS);
    assert.equal(phone.press('allow').off, false);
  });

  it(
    'come back after a lost connection with the choices of the person, and their passkey asked anew',
    TEST,
    async () => {
      const phone = new Phone();
      const first = await phone.open();
      phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
      void phone.visit.allow();
      first.hears.closed(1006);
      await settled();
      assert.equal(phone.shown.asked, undefined);
      const ask = openAsk({ takers: [{ browser: HOME, known, nonce: newNonce() }] });
      const home = phone.homeOf({ browsers: [{ id: HOME, name: 'Work laptop', open: true }] });
      const end = await phone.open(ask, home, await phone.again());
      assert.equal(phone.press('allow').busy, false, 'nothing of the last click is left');
      const sent = await allow(phone, end);
      assert.equal(sent.grant.sites.length, 1);
      assert.ok(await signedFor(phone, end, sent, ask), 'over the new channel');
    },
  );

  it('end with a computer that says nothing for a while after an Allow', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open();
    await allow(phone, end);
    phone.pass(20_000);
    await settled();
    assert.equal(end.closed, true);
    assert.equal(phone.shown.link, 'lost');
  });
});

describe('an ask of many sites', () => {
  const sites = [
    ...Array.from({ length: 11 }, (_, at) => ({ host: `site-${at}.example.com`, write: false })),
    { host: CRM, write: true },
  ];

  it('folds none that is asked at Change, and says what the folded ones are at', TEST, async () => {
    const phone = new Phone();
    const end = await phone.open(openAsk({ sites }));
    const { many, choice } = phone.view;
    assert.equal(choice?.sites[0]?.host, CRM);
    assert.deepEqual([many?.folded.has(CRM), many?.folded.size, many?.text], [false, 9, 'Show 9 more, all at Read']);
    phone.visit.changeAll('off');
    assert.equal(phone.view.many?.text, 'Show 9 more, all off');
    phone.visit.changeAll('read');
    phone.visit.change({ kind: 'access', host: 'site-9.example.com', access: 'off' });
    assert.equal(phone.view.many?.text, 'Show 9 more, 8 at Read, 1 off');
    const { grant } = await allow(phone, end);
    assert.equal(grant.sites.length, 11);
    assert.ok(
      grant.sites.every(({ write }) => !write),
      'All to Read takes Change away',
    );
  });
});
