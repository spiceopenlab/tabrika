// A pairing link on a device (0.22.0; src/relay/first-contact.ts, device-links.ts, device-look.ts): which browsers may
// take its Allow and which of them answers the agent, what the device is told, the agent's code, and what is recorded.
// Each reason an Allow is not recorded is device-refused-relay.test.ts's, and the races device-races-relay.test.ts's. The
// clock is the test's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { CODE_MS } from '../src/relay/pairing.ts';
import { AGENT_SILENT_MS } from '../src/relay/relay.ts';
import { randomSecret } from '../src/relay/remote.ts';
import { A, ANA, B, Rig } from './device-rig.ts';
import { ALL, type AskIn, BrowserPart, HOUR, Link, Phone, pairings } from './device-side.ts';
import { AgentClient, type FakeExtension, until } from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let elsewhere: MemoryMeetingPoint;
let notes: string[];
let p1: FakeExtension;
let work: BrowserPart;
let phone: Phone;
beforeEach(async () => {
  notes = [];
  meeting = new MemoryMeetingPoint(A);
  elsewhere = new MemoryMeetingPoint(B);
  rig = await Rig.start({
    meetingPoint: (host) => (host === A ? meeting : elsewhere),
    notify: (text) => notes.push(text),
  });
  p1 = await rig.profile('p1', '0.22.0');
  work = new BrowserPart(rig, p1, 'Work laptop');
  phone = await Phone.added(rig, work);
});
afterEach(() => rig.stop());

type Open = AskIn<'open'>;
const state = (link: Link) => pairings(rig).find(({ id }) => id === link.id)?.state;

/** The person opens the link of an agent this browser knows on the phone, and its agent comes. */
async function opened(link: Link, name = 'Research bot', trusts = true): Promise<Open> {
  work.knows(link.signer, name);
  await phone.enter();
  await phone.open(link);
  await phone.ask(link, 'checking');
  await link.arrives(trusts);
  return phone.ask(link, 'open');
}

describe('a link of an agent its browser knows', () => {
  it('is read, allowed and at work from the device, and everyone who should hears so', async () => {
    const link = await Link.made(meeting);
    const ask = await opened(link);
    const { until: end, agentKey, takers, ...rest } = ask;
    assert.deepEqual(rest, {
      ...{ link: link.id, state: 'open', agent: 'research-bot', sites: ALL.sites, forMs: HOUR, code: 'none' },
    });
    assert.equal(agentKey, link.signer.fingerprint);
    assert.ok(Math.abs(Date.parse(end) - rig.now() - CODE_MS) < 5000);
    const { browsers } = await phone.home();
    assert.deepEqual(
      takers.map(({ browser, known }) => ({ browser, known })),
      [{ browser: browsers[0]?.id, known: { name: 'Research bot', since: '2026-01-02T03:04:05.000Z' } }],
    );
    const grant = {
      sites: [{ host: 'crm.example.com', write: true }],
      forMs: 15 * 60_000,
      writeNow: ['crm.example.com'],
    };
    await phone.allow(link, ask, { grant });
    const done = await phone.ask(link, 'allowed');
    const [kept] = pairings(rig);
    assert.deepEqual(done, {
      ...{ link: link.id, state: 'allowed', agent: 'Research bot', browser: 'Work laptop', pairing: link.id },
      ...{ until: kept?.until, sites: grant.sites, writeNow: grant.writeNow },
    });
    // the browser took exactly that, on this channel, and the record names the device
    const [took] = work.took;
    assert.deepEqual([took?.grant, took?.h, took?.name], [grant, phone.page.h, undefined]);
    assert.deepEqual(kept?.device, { credential: phone.facts.credential, name: 'iPhone' });
    assert.deepEqual([kept?.state, kept?.agentKey, kept?.knownAs], ['allowed', agentKey, 'Research bot']);
    const listed = await until(() => p1.sent('pairings').at(-1)?.list[0], 'the browser hearing its pairing');
    assert.deepEqual(listed.device, kept?.device);
    assert.match(notes[0] ?? '', /^Tabrika: research-bot can now use Work laptop until .+, allowed from iPhone$/);
    assert.ok(
      meeting.heard.some((line) => line.includes('"confirm"')),
      'its room is confirmed',
    );
    rig.pass(1000);
    const home = await phone.home(({ working }) => working.length === 1, 'the agent at work');
    assert.deepEqual(
      home.working.map(({ agent, from }) => [agent, from]),
      [['Research bot', 'iPhone']],
    );
    // the computer's own check was asked for the device alone, never at its Allow
    assert.equal(rig.verifier.asks().length, 1);
  });

  it('asks for its code when the agent does not trust that browser, and takes no Allow before it', async () => {
    const link = await Link.made(meeting);
    work.knows(link.signer, 'Research bot');
    await phone.enter();
    await phone.open(link);
    const { code } = await link.arrives(false);
    const needed = await phone.ask(link, 'open', (ask) => ask.code === 'needed');
    await phone.allow(link, needed);
    await phone.ask(link, 'open', (ask) => ask.failed === 'changed');
    assert.deepEqual([state(link), work.took.length], ['waiting', 0]);
    await phone.page.say({ t: 'code', link: link.id, typed: code });
    await phone.allow(link, await phone.ask(link, 'open', (ask) => ask.code === 'right'));
    await phone.ask(link, 'allowed');
  });

  it('is refused there, and its room ends', async () => {
    const link = await Link.made(meeting);
    await opened(link);
    await phone.page.say({ t: 'refuse', link: link.id });
    assert.deepEqual(await phone.ask(link, 'refused'), { link: link.id, state: 'refused' });
    assert.equal(state(link), 'refused');
    await until(() => meeting.heard.some((line) => line.startsWith(`end ${link.id} `)) || undefined, 'its room ending');
    assert.deepEqual(notes, []);
  });
});

describe('a new agent', () => {
  it('may be allowed from a device where the switch is on: with its code, under a name', async () => {
    work.newAgents = true;
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    const { code } = await link.arrives();
    const first = await phone.ask(link, 'open');
    assert.deepEqual([first.code, first.triesLeft, first.takers[0]?.known], ['needed', undefined, undefined]);
    await phone.page.say({ t: 'code', link: link.id, typed: Link.other(code) });
    assert.equal((await phone.ask(link, 'open', (ask) => ask.code === 'wrong')).triesLeft, 2);
    await phone.page.say({ t: 'code', link: link.id, typed: code });
    const ask = await phone.ask(link, 'open', (each) => each.code === 'right');
    assert.equal(ask.triesLeft, undefined);
    await phone.allow(link, ask);
    const again = await phone.ask(link, 'open', (each) => each.failed === 'name');
    assert.equal(state(link), 'waiting');
    await phone.allow(link, again, { name: 'My research' });
    assert.equal((await phone.ask(link, 'allowed')).agent, 'My research');
    assert.equal(work.took[0]?.name, 'My research');
  });

  it('is the computer to allow where it is off, and the link works there as if it was never opened', async () => {
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    const lost = link.arrives().then(
      () => 'answered',
      () => 'nothing',
    );
    const told = await phone.ask(link, 'computer');
    assert.deepEqual([told.agent, told.strangers], ['research-bot', ['Work laptop']]);
    assert.equal(await lost, 'nothing', 'the agent is not answered');
    assert.deepEqual(pairings(rig), []);
    assert.ok(!meeting.heard.some((line) => line.startsWith('end ')), 'its room is left as it was');
    link.openIn(p1);
    await link.page(p1, 'waiting-agent');
    const { code } = await link.arrives();
    await link.page(p1, 'new');
    // the device may look at it again, and there is nothing for it to answer
    await phone.open(link);
    assert.deepEqual((await phone.ask(link, 'computer', () => phone.asks(link).length > 3)).strangers, ['Work laptop']);
    const { id, talk } = link;
    const answer = { typed: code, name: 'research-bot', grant: ALL };
    p1.send({ event: 'pairAnswer', id, code: talk.code, allow: true, ...answer });
    await link.page(p1, 'allowed');
    const heard = await phone.ask(link, 'answered');
    assert.deepEqual([heard.by, heard.browser, heard.pairing], [undefined, 'Work laptop', id]);
  });

  it('is the computer too when its name looks like that of a saved one, whatever the switch', async () => {
    work.newAgents = true;
    work.knows({ fingerprint: 'another' }, 'research');
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    void link.arrives().catch(() => {});
    assert.deepEqual((await phone.ask(link, 'computer')).strangers, []);
    // opened in a tab, where the person says it is another: a device takes it no more than before
    link.openIn(p1);
    await link.page(p1, 'waiting-agent');
    await link.arrives();
    await link.page(p1, 'name-clash');
    p1.send({ event: 'pairDifferent', id: link.id, code: link.talk.code });
    await link.page(p1, 'new');
    const asked = p1.sent('deviceNonce').length;
    await phone.open(link);
    await phone.ask(link, 'computer', () => phone.asks(link).length > 3);
    assert.equal(p1.sent('deviceNonce').length, asked);
  });

  it('that shows no key is the computer to allow', async () => {
    work.newAgents = true;
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    const lost = link.connect(null).then(
      (socket) => socket.destroy(),
      () => {},
    );
    await phone.ask(link, 'computer');
    assert.equal(p1.sent('nameCheck').length, 0, 'no browser is asked about it');
    await lost;
    assert.deepEqual(pairings(rig), []);
  });
});

describe('the browsers of a device', () => {
  /** Two more that hold the phone, the last to connect last. */
  async function three(): Promise<[BrowserPart, BrowserPart]> {
    const home = new BrowserPart(rig, await rig.profile('p2', '0.22.0'), 'Home');
    const last = new BrowserPart(rig, await rig.profile('p3', '0.22.0'), 'Last');
    for (const part of [home, last]) await phone.trustedIn(part);
    return [home, last];
  }
  const names = async (ask: Open) => {
    const { browsers } = await phone.home();
    return ask.takers.map(({ browser }) => browsers.find(({ id }) => id === browser)?.name);
  };

  it('are asked at once, and the agent is answered by one that knows it, else by the last to connect', async () => {
    const [home, last] = await three();
    for (const part of [work, home, last]) part.newAgents = true;
    const link = await Link.made(meeting);
    home.knows(link.signer, 'Research bot');
    await phone.enter();
    await phone.open(link);
    const proof = await link.arrives();
    assert.equal(proof.browserKey, home.extension.browserKey.key, 'the one that knows it');
    assert.deepEqual(await names(await phone.ask(link, 'open')), ['Home', 'Last', 'Work laptop']);
    const other = await Link.made(meeting, 'other-bot');
    await phone.open(other);
    assert.equal((await other.arrives()).browserKey, last.extension.browserKey.key);
    // and the one the person picks takes the Allow, not the one that answered
    const ask = await phone.ask(other, 'open');
    await phone.page.say({ t: 'code', link: other.id, typed: '000000' });
    assert.deepEqual(await names(ask), ['Last', 'Home', 'Work laptop']);
  });

  it('take it each by itself: the one the person picks alone hears of the Allow', async () => {
    const [home, last] = await three();
    const link = await Link.made(meeting);
    for (const part of [work, home]) part.knows(link.signer, 'Research bot');
    await phone.enter();
    await phone.open(link);
    await link.arrives(true);
    const ask = await phone.ask(link, 'open');
    assert.deepEqual(await names(ask), ['Home', 'Work laptop'], 'one that does not know it takes nothing');
    await phone.allow(link, ask, { at: 1 });
    await phone.ask(link, 'allowed');
    assert.deepEqual([work.took.length, home.took.length, last.took.length], [1, 0, 0]);
  });

  it('are those that know the agent alone when it shows no code, as any other would ask for one', async () => {
    const [home, last] = await three();
    for (const part of [home, last]) part.newAgents = true;
    last.extension.close();
    const link = await Link.made(meeting);
    work.knows(link.signer, 'Research bot');
    await phone.enter();
    await phone.home(({ browsers }) => browsers.filter(({ open }) => open).length === 2, 'two of them open');
    await phone.open(link);
    await link.arrives(true);
    const ask = await phone.ask(link, 'open');
    assert.deepEqual([ask.code, await names(ask)], ['none', ['Work laptop']]);
    // nor one that connects once the agent came: it is asked, and says that it may take a new one
    const back = await last.back('p3');
    await until(() => back.sent('deviceOpened')[0], 'its being asked');
    await phone.page.say({ t: 'fresh', link: link.id });
    const fresh = await phone.ask(link, 'open', ({ takers }) => takers[0]?.nonce !== ask.takers[0]?.nonce);
    assert.deepEqual([fresh.code, await names(fresh)], ['none', ['Work laptop']]);
  });

  it('are those that hold it, whose hub is on there and whose extension knows of this: no other is asked', async () => {
    const [home] = await three();
    home.on = false;
    const old = await rig.profile('p4', '0.21.0');
    const older = new BrowserPart(rig, old, 'Older');
    await phone.trustedIn(older);
    const stranger = await rig.profile('p5', '0.22.0');
    const link = await Link.made(meeting);
    for (const part of [work, home, older]) part.knows(link.signer, 'Research bot');
    await phone.enter();
    await phone.open(link);
    await link.arrives(true);
    assert.deepEqual(await names(await phone.ask(link, 'open')), ['Work laptop']);
    for (const each of [old, stranger])
      assert.deepEqual(
        each.requests.filter(({ op }) => ['deviceEntered', 'deviceOpened', 'deviceNonce', 'deviceAllow'].includes(op)),
        [],
      );
  });

  it('must sign the very value the agent did: an answer that does not check is no answer', async () => {
    const link = await Link.made(meeting);
    work.knows(link.signer, 'Research bot');
    const answer = p1.device;
    p1.device = async (request) => {
      const said = (await answer(request)) as Record<string, unknown>;
      return request.op === 'deviceOpened' ? { ...said, sig: Buffer.alloc(64, 1).toString('base64url') } : said;
    };
    await phone.enter();
    await phone.open(link);
    await assert.rejects(link.arrives(true));
    await phone.ask(link, 'computer');
  });

  it('may close and come back: the link is then open there again, its agent asked nothing', async () => {
    const link = await Link.made(meeting);
    await opened(link);
    p1.close();
    await phone.ask(link, 'computer');
    assert.equal(state(link), 'waiting');
    p1 = await work.back();
    await phone.allow(link, await phone.ask(link, 'open'));
    await phone.ask(link, 'allowed');
  });
});

describe('a link the device may not have', () => {
  it('is over when its room is gone, and unknown when this computer never saw it or its secret is another', async () => {
    await phone.enter();
    const gone = await Link.made(meeting);
    await gone.leaves();
    await phone.open(gone);
    assert.equal((await phone.ask(gone, 'ended')).why, 'late');
    const link = await Link.made(meeting);
    await phone.open(link.id);
    assert.equal((await phone.ask(link, 'ended')).why, 'unknown');
    link.openIn(p1);
    await link.page(p1, 'waiting-agent');
    await phone.page.say({ t: 'open', link: { ...link.talk, code: randomSecret() } });
    await phone.ask(link, 'ended', () => phone.asks(link).length > 3);
    assert.equal((await phone.ask(link, 'ended')).why, 'unknown');
    assert.deepEqual(
      rig.lines.filter((line) => line.includes(link.talk.code)),
      [],
    );
  });

  it('is not one that came through another hub, though a browser of the device shows it', async () => {
    const link = await Link.made(elsewhere);
    link.openIn(p1);
    await link.page(p1, 'waiting-agent');
    assert.deepEqual((await phone.enter()).waiting, []);
    for (const how of [link.id, link]) {
      const before = phone.asks(link).length;
      await phone.open(how);
      await phone.ask(link, 'ended', () => phone.asks(link).length >= before + 2);
    }
    await phone.page.say({ t: 'refuse', link: link.id });
    await phone.page.say({ t: 'fresh', link: link.id });
    assert.equal(state(link), 'waiting');
  });

  it('is the computer to open when its agent has a pairing or tabs there: its own page says which', async () => {
    const link = await Link.made(meeting);
    await phone.allow(link, await opened(link));
    await phone.ask(link, 'allowed');
    const same = await Link.made(meeting);
    await phone.open(same);
    assert.deepEqual((await phone.ask(same, 'computer')).strangers, []);
    const left = await Link.made(meeting, 'left-bot');
    p1.addTab('https://crm.example.com', 'left-bot');
    await phone.open(left);
    await phone.ask(left, 'computer');
    assert.deepEqual(
      rig.lines.filter((line) => line.includes('Brave (p1)') && line.includes('opened on a device')),
      [],
    );
  });

  it('is over once its ten minutes passed, once its agent never came, and once it left', async () => {
    const late = await Link.made(meeting, 'late-bot');
    await opened(late);
    // a connection lasts as long as a link: the phone comes back half way
    await rig.later(CODE_MS / 2);
    await phone.enter();
    await phone.open(late.id);
    await phone.ask(late, 'open');
    rig.pass(CODE_MS / 2);
    assert.equal((await phone.ask(late, 'ended')).why, 'late');
    const silent = await Link.made(meeting, 'silent-bot');
    await phone.open(silent);
    await phone.ask(silent, 'checking');
    await until(() => state(silent), 'the link waiting');
    rig.pass(AGENT_SILENT_MS);
    assert.equal((await phone.ask(silent, 'ended')).why, 'left');
    const link = await Link.made(meeting);
    await opened(link);
    await link.leaves();
    assert.equal((await phone.ask(link, 'ended')).why, 'left');
  });
});

describe('the code of an agent', () => {
  it('has three tries in all, on the device and in a tab, and the third wrong one ends the link everywhere', async () => {
    work.newAgents = true;
    const link = await Link.made(meeting);
    await phone.enter();
    await phone.open(link);
    link.openIn(p1);
    const { code } = await link.arrives();
    await link.page(p1, 'new');
    const typed = Link.other(code);
    p1.send({ event: 'pairCode', id: link.id, code: link.talk.code, typed });
    await link.page(p1, 'code-wrong');
    const one = await phone.ask(link, 'open', ({ triesLeft }) => triesLeft === 2);
    assert.equal(one.code, 'needed', 'it was not typed there');
    await phone.page.say({ t: 'code', link: link.id, typed });
    await phone.ask(link, 'open', ({ triesLeft, code: how }) => triesLeft === 1 && how === 'wrong');
    assert.equal(p1.sent('pairPrompt').at(-1)?.card?.triesLeft, 1);
    await phone.page.say({ t: 'code', link: link.id, typed });
    assert.equal((await phone.ask(link, 'ended')).why, 'tries');
    await link.page(p1, 'code-locked');
    assert.equal(state(link), 'ended');
  });

  it('typed right in one place is not typed in another', async () => {
    work.newAgents = true;
    const ipad = await Phone.added(rig, work, 'iPad');
    const link = await Link.made(meeting);
    await phone.enter();
    await ipad.enter();
    await phone.open(link);
    link.openIn(p1);
    const { code } = await link.arrives();
    await link.page(p1, 'new');
    p1.send({ event: 'pairCode', id: link.id, code: link.talk.code, typed: code });
    await until(() => p1.sent('pairPrompt').at(-1)?.card?.matched, 'the code matched in the tab');
    assert.equal((await phone.ask(link, 'open')).code, 'needed');
    await phone.page.say({ t: 'code', link: link.id, typed: code });
    await phone.ask(link, 'open', (ask) => ask.code === 'right');
    await ipad.open(link);
    const its = await ipad.ask(link, 'open');
    assert.equal(its.code, 'needed');
    await ipad.allow(link, its, { name: 'Mine' });
    await ipad.ask(link, 'open', ({ failed }) => failed === 'changed');
    assert.equal(state(link), 'waiting');
  });
});

describe('a link that waits in a tab', () => {
  it('is listed for the device its browser holds, and answered there for that browser alone', async () => {
    const home = new BrowserPart(rig, await rig.profile('p2', '0.22.0'), 'Home');
    await phone.trustedIn(home);
    const link = await Link.made(meeting);
    for (const part of [work, home]) part.knows(link.signer, 'Research bot');
    link.openIn(p1);
    await link.page(p1, 'waiting-agent');
    const { waiting } = await phone.enter();
    assert.deepEqual(
      waiting.map(({ link: id, agent }) => [id, agent]),
      [[link.id, 'research-bot']],
    );
    await phone.open(link.id);
    await phone.ask(link, 'checking');
    const proof = await link.arrives(true);
    assert.equal(proof.browserKey, p1.browserKey.key);
    const ask = await phone.ask(link, 'open');
    assert.equal(ask.takers.length, 1);
    assert.equal(home.extension.sent('deviceOpened').length + p1.sent('deviceOpened').length, 0);
    await phone.allow(link, ask);
    await phone.ask(link, 'allowed');
    await link.page(p1, 'used');
    assert.equal(p1.sent('pairPrompt').at(-1)?.by, 'iPhone', 'the tab on the computer hears which device answered');
    rig.pass(1000);
    await phone.home((told) => told.waiting.length === 0, 'none waiting');
  });

  it('is not listed for a device its browser does not hold, or where its hub is off', async () => {
    const p2 = await rig.profile('p2', '0.22.0');
    const link = await Link.made(meeting);
    link.openIn(p2);
    await link.page(p2, 'waiting-agent');
    assert.deepEqual((await phone.enter()).waiting, []);
    await phone.open(link.id);
    assert.equal((await phone.ask(link, 'ended')).why, 'unknown');
    await phone.open(link);
    assert.deepEqual((await phone.ask(link, 'computer')).strangers, []);
    work.on = false;
    const other = await Link.made(meeting, 'other-bot');
    other.openIn(p1);
    await other.page(p1, 'waiting-agent');
    assert.deepEqual((await phone.enter()).waiting, []);
  });
});

describe('a device that is removed', () => {
  it('stops the agents it allowed when the person says so, before any browser hears of it, and no other', async () => {
    const ipad = await Phone.added(rig, work, 'iPad');
    const [mine, its, third] = [
      await Link.made(meeting),
      await Link.made(meeting, 'pad-bot'),
      await Link.made(meeting, 'c'),
    ];
    for (const [link, from] of [
      [mine, phone],
      [its, ipad],
      [third, ipad],
    ] as const) {
      work.knows(link.signer, link.talk.agent);
      await from.enter();
      await from.open(link);
      await link.arrives(true);
      await from.allow(link, await from.ask(link, 'open'));
      await from.ask(link, 'allowed');
    }
    const before = p1.requests.length;
    const remove = (from: Phone, stop: boolean) =>
      rig.send(p1, { remove: { hub: rig.work.id, credential: from.facts.credential, stop } });
    assert.deepEqual(await remove(phone, true), {});
    assert.deepEqual([state(mine), state(its), state(third)], ['ended', 'allowed', 'allowed']);
    const said = p1.requests.slice(before);
    const without = said.findIndex((each) => each.op === 'pairings' && each.devices?.length === 1);
    const closed = said.findIndex((each) => each.op === 'closeTabs');
    assert.ok(closed !== -1 && closed < without, 'its tabs close first');
    assert.match(
      notes.at(-1) ?? '',
      /research-bot's pairing with Brave \(p1\) ended: the device that allowed it was removed/,
    );
    // without it they go on, and say still who allowed them
    assert.deepEqual(await remove(ipad, false), {});
    assert.deepEqual([state(its), state(third)], ['allowed', 'allowed']);
    assert.equal(p1.sent('pairings').at(-1)?.list[0]?.device?.name, 'iPad');
  });
});

describe('newer code', () => {
  it('waits while a device that is in has a link open', async () => {
    let restarts = 0;
    const waiting = await Rig.start({
      ...{ folderVersion: () => '99.0.0', onStale: () => restarts++, quietMs: 10 },
      meetingPoint: meeting,
    });
    try {
      const part = new BrowserPart(waiting, await waiting.profile('p1', '0.22.0'), 'Work laptop');
      const mine = await Phone.added(waiting, part);
      const link = await Link.made(meeting);
      part.knows(link.signer, 'Research bot');
      await mine.enter();
      await mine.open(link);
      await link.arrives(true);
      await mine.ask(link, 'open');
      const agent = await AgentClient.connect(`ws://127.0.0.1:${waiting.test.config.port}/devtools/browser/a`);
      agent.close();
      await new Promise((done) => setTimeout(done, 200)); // twenty times the quiet time
      assert.equal(restarts, 0);
      await mine.page.say({ t: 'refuse', link: link.id });
      await until(() => restarts === 1 || undefined, 'the restart once it was answered', 3000);
    } finally {
      await waiting.stop();
    }
  });
});

describe('the log of an Allow', () => {
  it('holds no code, number, hash, answer, email or install id', async () => {
    work.newAgents = true;
    const link = await Link.made(meeting);
    const from = rig.lines.length;
    await phone.enter();
    await phone.open(link);
    const { code } = await link.arrives();
    await phone.page.say({ t: 'code', link: link.id, typed: code });
    const ask = await phone.ask(link, 'open', (each) => each.code === 'right');
    await phone.allow(link, ask, { name: 'Mine', wrong: { host: B } });
    await phone.allow(link, await phone.ask(link, 'open', ({ failed }) => failed === 'passkey'), { name: 'Mine' });
    await phone.ask(link, 'allowed');
    const lines = rig.lines.slice(from).join('\n');
    assert.match(
      lines,
      /research-bot: paired with Work laptop through work\.example\.com until .+, allowed from iPhone/,
    );
    const [took] = work.took;
    const secrets = [code, link.talk.code, phone.page.h, ANA, phone.facts.credential, 'p1xxxx', took?.nonce];
    for (const secret of [...secrets, took?.assertion.sig, took?.assertion.client])
      assert.ok(secret !== undefined && !lines.includes(secret));
  });
});
