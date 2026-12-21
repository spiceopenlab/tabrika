// An agent allowed from a phone, whole (0.22.0): the agent's own proof, a hub's rooms, the relay, the extension's own
// background and the page the phone opens, each the real one, joined as they are in life (joined.ts). The rules of each
// part are in the part's own tests; here is only what they must do together.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { remoteLinkText } from '../extension/src/pairing.ts';
import { pairRemote, readTunnelInfo, startTunnel } from '../src/cli/tunnel.ts';
import { A, Rig } from './device-rig.ts';
import { ALL, HOUR, Link, pairings } from './device-side.ts';
import { AgentClient, agentHome, testSigner, until } from './helpers.ts';
import { Browser, Phone } from './joined.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

const CRM = 'crm.example.com';
const DOCS = 'docs.example.com';

let rig: Rig;
let meeting: MemoryMeetingPoint;
let notes: string[] = [];
let browsers: Browser[] = [];
/** This computer, its browser with a phone added, and whether that phone may allow agents the browser does not know. */
async function started({ newAgents = true } = {}): Promise<{ browser: Browser; phone: Phone }> {
  meeting = new MemoryMeetingPoint(A);
  notes = [];
  rig = await Rig.start({ meetingPoint: () => meeting, notify: (text) => notes.push(text) });
  mock.method(console, 'warn', () => {});
  const browser = await opened();
  const phone = await Phone.added(rig, browser);
  await browser.until(({ devices }) => devices?.list.length === 1, 'the device in the list');
  if (newAgents) {
    assert.equal(await browser.click('deviceNewAgents', { hub: rig.work.id, on: true }), 'done');
  }
  return { browser, phone };
}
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

/** The link as the agent sends it to the person. */
const textOf = ({ talk: { id, code, agent, forMs, sites } }: Link): string =>
  remoteLinkText({ id, code, agent, forMs, sites }, A);
const state = (link: Link) => pairings(rig).find(({ id }) => id === link.id)?.state;

/** A new agent's link, allowed on the phone as the person changed it: crm to change with no second question, docs off,
 * for 15 minutes. */
async function allowsNew(phone: Phone, link: Link): Promise<void> {
  await phone.enters(textOf(link));
  await phone.link('checking');
  const { code } = await link.arrives();
  await phone.ask('needed');
  phone.visit.type(`${code.slice(0, 3)} ${code.slice(3)}`);
  await phone.ask('right');
  phone.visit.change({ kind: 'name', name: 'Research' });
  phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
  phone.visit.change({ kind: 'skip', host: CRM, skip: true });
  phone.visit.change({ kind: 'length', forMs: HOUR / 4 });
  await phone.visit.allow();
  await phone.link('allowed');
}

describe('an agent allowed from a phone', () => {
  it('works in the browser with exactly what the phone signed, and the hub reads none of it', async () => {
    const { browser, phone } = await started();
    const asked = rig.verifier.calls.length;
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    await phone.link('checking');
    const { code } = await link.arrives();

    const ask = await phone.ask('needed');
    assert.deepEqual(ask.sites, [
      { host: CRM, write: true },
      { host: DOCS, write: false },
    ]);
    assert.equal(ask.agentKey, link.signer.fingerprint);
    assert.equal(ask.takers.length, 1);
    await phone.visit.allow();
    assert.equal(state(link), 'waiting', 'nothing is allowed before the code');

    phone.visit.type(Link.other(code));
    assert.equal((await phone.ask('wrong')).triesLeft, 2);
    phone.visit.type(code);
    await phone.ask('right');
    phone.visit.change({ kind: 'name', name: 'Research' });
    phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
    phone.visit.change({ kind: 'skip', host: CRM, skip: true });
    phone.visit.change({ kind: 'length', forMs: HOUR / 4 });
    const at = Date.now();
    await phone.visit.allow();
    const allowed = await phone.link('allowed');
    assert.deepEqual(
      [allowed.sites, allowed.writeNow, allowed.pairing],
      [[{ host: CRM, write: true }], [CRM], link.id],
    );

    const [held] = await until(() => (browser.holds.length === 1 ? browser.holds : undefined), 'the rules', 3000);
    assert.deepEqual([held?.id, held?.sites, held?.writeAllowed], [link.id, [{ host: CRM, write: true }], [CRM]]);
    const end = Date.parse(held?.until ?? '');
    assert.ok(end >= at && end <= Date.now() + HOUR / 4 + 1000, 'no later than the phone said');
    assert.deepEqual(browser.saved, ['Research']);
    const [kept] = pairings(rig);
    assert.deepEqual([kept?.state, kept?.device], ['allowed', { credential: phone.credential, name: 'iPhone' }]);
    assert.equal(rig.verifier.calls.length, asked, "the phone's own check stood for the computer's");
    assert.ok(notes.some((note) => note.includes('allowed from iPhone')));
    const { working } = await phone.until(({ home }) => home?.working.length === 1 && home, 'the agent at work');
    assert.equal(working[0]?.from, 'iPhone');

    const secrets = [code, link.talk.code, 'Research', CRM, ask.agentKey, ask.takers[0]?.nonce ?? ''];
    for (const word of secrets) {
      assert.ok(word.length > 5, word);
      assert.ok(![...rig.a.heard, ...meeting.heard].some((line) => line.includes(word)), 'the hub was told it');
      assert.ok(!rig.a.passed.some((frame) => frame.includes(word)), 'the hub could read it');
    }
    for (const word of [code, link.talk.code, ask.takers[0]?.nonce ?? '', phone.credential]) {
      assert.ok(!rig.lines.some((line) => line.includes(word)), 'the log says it');
    }
  });

  it('is known the next time: no code, no name, and Stop on the phone ends it in the browser', async () => {
    const { browser, phone } = await started();
    const signer = testSigner();
    const first = Object.assign(await Link.made(meeting), { signer });
    await allowsNew(phone, first);
    rig.pass(1000); // the list is said once a second at most
    await phone.until(({ home }) => home?.working.length === 1, 'the agent at work');
    phone.visit.stop([first.id]);
    await until(() => (browser.holds.length === 0 ? true : undefined), 'no rules left', 3000);
    rig.pass(1000);
    await phone.until(({ over }) => over === 'stopped', 'stopped');

    const again = Object.assign(await Link.made(meeting), { signer });
    await phone.enters(textOf(again));
    await phone.link('checking');
    await again.arrives(true);
    const ask = await phone.ask('none');
    assert.equal(ask.takers[0]?.known?.name, 'Research');
    await phone.visit.allow();
    await phone.link('allowed');
    await until(() => (browser.holds[0]?.id === again.id ? true : undefined), 'its rules', 3000);
    assert.deepEqual(browser.saved, ['Research'], 'saved once');
  });

  it('is not allowed when the phone does not know its person, and still may be then', async () => {
    const { browser, phone } = await started();
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    const { code } = await link.arrives();
    await phone.ask('needed');
    phone.visit.type(code);
    await phone.ask('right');
    phone.says = 'no';
    await phone.visit.allow();
    await phone.until(({ asked }) => asked?.failed === 'passkey', 'the failed check');
    assert.deepEqual([state(link), browser.holds, browser.saved], ['waiting', [], []]);
    phone.says = 'yes';
    await phone.visit.allow();
    await phone.link('allowed');
  });

  it('is refused there, for the agent too', async () => {
    const { browser, phone } = await started();
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    await link.arrives();
    await phone.ask('needed');
    phone.visit.refuse();
    await phone.link('refused');
    assert.deepEqual([state(link), browser.holds], ['refused', []]);
  });
});

describe('an agent the browser does not know', () => {
  it('is sent to the computer while the switch is off, where the same link still works', async () => {
    const { browser, phone } = await started({ newAgents: false });
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    await phone.link('checking');
    void link.arrives().catch(() => {}); // the relay answers it nothing, and it tries again as an agent does
    const { strangers } = await phone.link('computer');
    assert.equal(strangers.length, 1);
    assert.deepEqual([browser.holds, browser.saved], [[], []]);

    await browser.opens(textOf(link));
    const { code } = await link.arrives();
    await until(() => (browser.card() === 'new' ? true : undefined), 'the Allow page', 3000);
    const grant = { sites: [{ host: DOCS, write: false }], forMs: HOUR };
    await browser.answers({ kind: 'pairCode', typed: code });
    await until(() => (browser.card() === 'matched' ? true : undefined), 'the code taken', 3000);
    assert.equal(
      await browser.answers({ kind: 'pairAnswer', allow: true, grant, typed: code, name: 'Research' }),
      true,
    );
    await until(() => (browser.holds.length === 1 ? true : undefined), 'its rules', 3000);
    assert.deepEqual(browser.holds[0]?.sites, grant.sites);
    assert.equal(pairings(rig).find(({ id }) => id === link.id)?.device, undefined);
  });
});

describe('two browsers, and what happens meanwhile', () => {
  it('a phone removed on the computer sees nothing more, and allows nothing more', async () => {
    const { browser, phone } = await started();
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    const { code } = await link.arrives();
    await phone.ask('needed');
    phone.visit.type(code);
    await phone.ask('right');
    const removed = browser.click('deviceRemove', { hub: rig.work.id, credential: phone.credential });
    await phone.visit.allow();
    assert.equal(await removed, 'done');
    await phone.until(({ place, link: line }) => place.at !== 'in' || line !== 'up', 'the way out');
    assert.deepEqual([state(link) === 'allowed', browser.holds], [false, []]);
  });

  it('a browser closed at the click records nothing, and the link still waits', async () => {
    const { browser, phone } = await started();
    const link = await Link.made(meeting);
    await phone.enters(textOf(link));
    const { code } = await link.arrives();
    await phone.ask('needed');
    phone.visit.type(code);
    await phone.ask('right');
    browser.close();
    await phone.visit.allow();
    await until(
      () => phone.visited?.asked === undefined || phone.visited.asked.doing === undefined || undefined,
      'the end',
      6000,
    );
    assert.notEqual(state(link), 'allowed');
  });

  it('an agent on another computer pairs through the phone, and works on what was signed alone', async () => {
    const { phone } = await started();
    const home = agentHome();
    const tokenFile = join(home, 'token.json');
    const lines: string[] = [];
    const paired = pairRemote(
      { agent: 'research-bot', tokenFile, forMs: HOUR, remote: A, sites: ALL.sites, requireKeys: true },
      {
        ...{
          meetingPoint: meeting,
          home,
          now: Date.now,
          out: (line) => lines.push(line),
          err: (line) => lines.push(line),
        },
        sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 10))),
        signals: () => () => {},
      },
    );
    const link = await until(() => lines.find((line) => line.startsWith('https://')), 'the link', 3000);
    await phone.enters(link);
    const said = await until(() => /^The code is (\d{3} \d{3})\./m.exec(lines.join('\n'))?.[1], 'the code', 3000);
    await phone.ask('needed');
    phone.visit.type(said);
    await phone.ask('right');
    phone.visit.change({ kind: 'name', name: 'Research' });
    phone.visit.change({ kind: 'access', host: DOCS, access: 'off' });
    await phone.visit.allow();
    await phone.link('allowed');
    assert.equal(await paired, 0, lines.join('\n'));
    assert.match(lines.join('\n'), /crm\.example\.com \(write\)/);
    assert.ok(!lines.some((line) => line.includes(`${DOCS} (`)), 'it is told what was kept, not what it asked');

    const tunnel = await startTunnel(tokenFile, { meetingPoint: meeting, home, idleMs: 60_000 });
    try {
      const bearer = { authorization: `Bearer ${readTunnelInfo(tokenFile)?.token}` };
      const agent = await AgentClient.connect(`ws://127.0.0.1:${tunnel.port}/devtools/browser/research-bot`, bearer);
      try {
        const refused = await agent.call('Target.createTarget', { url: `https://${DOCS}/` });
        assert.match(refused.error?.message ?? '', new RegExp(`may not open ${DOCS}`));
      } finally {
        agent.close();
      }
    } finally {
      await tunnel.close();
    }
  });
});
