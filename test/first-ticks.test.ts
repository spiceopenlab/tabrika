// The tick that skips the second question on a site (0.19.0), from the page to the rules: what the page offers and sends,
// what the relay takes and keeps, and that the extension lifts the Read rules only on the person's own click.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { FirstTicks } from '../extension/src/first-ticks.ts';
import type { HeldGrant } from '../extension/src/grant-rules.ts';
import {
  cardAllowed,
  choose,
  type GrantAsk,
  grantFrom,
  narrow,
  onAllow,
  type PageModel,
  type PagePrompt,
  pageState,
  pageView,
} from '../extension/src/pairing.ts';
import type { PairGrant, PairingItem } from '../extension/src/protocol.ts';
import { checkAnswer } from '../src/relay/grant.ts';
import type { RelayStatus } from '../src/relay/relay.ts';
import { FakeEvent, fakeChrome, loadExtensionSource } from './fake-chrome.ts';
import {
  answer,
  ask,
  bearer,
  CRM,
  type Ctx,
  call,
  claimState,
  connected,
  HOUR,
  MAIL,
  opened,
  scoped,
  taken,
  until,
  withRelay,
} from './helpers.ts';

const DOCS = { host: 'docs.example.com', write: true };
const LINK = 'L'.repeat(22);
const TICKED: PairGrant = { sites: [CRM, MAIL], forMs: HOUR, writeNow: [CRM.host] };

// ---- the page ------------------------------------------------------------------------------------------------------

describe('the tick on the page', () => {
  const asked: GrantAsk = { sites: [CRM, DOCS, MAIL], askedForMs: HOUR, writeNow: true };
  const prompt = (more: Partial<PagePrompt> = {}): PagePrompt => ({
    tabId: 7,
    link: LINK,
    state: 'ask',
    agent: 'my-agent',
    browser: 'Chrome (someone@example.com)',
    sites: [...asked.sites],
    askedForMs: HOUR,
    writeNow: true,
    ...more,
  });
  const tick = (model: PageModel, host: string, skip = true): PageModel => choose(model, { kind: 'skip', host, skip });
  const skips = (model: PageModel) => pageView(model).choice?.sites.map(({ host, skip }) => [host, skip?.ticked]);

  it('is not taken on a site set to Read or Off, on a site asked Read, or on a site not asked', () => {
    let model = pageState(prompt());
    model = tick(model, MAIL.host);
    model = tick(model, 'evil.example.com');
    model = choose(model, { kind: 'access', host: CRM.host, access: 'read' });
    model = tick(model, CRM.host);
    model = choose(model, { kind: 'access', host: DOCS.host, access: 'off' });
    model = tick(model, DOCS.host);
    assert.deepEqual(skips(model), [
      [CRM.host, undefined],
      [DOCS.host, undefined],
      [MAIL.host, undefined],
    ]);
    assert.deepEqual(onAllow(model).send, {
      kind: 'pairAnswer',
      allow: true,
      grant: { sites: [{ ...CRM, write: false }, MAIL], forMs: HOUR },
    });
  });

  it("is not offered, taken or sent on an older relay's ask, which says nothing of it", () => {
    const { writeNow: _gone, ...older } = prompt();
    const model = tick(pageState(older), CRM.host);
    assert.deepEqual(skips(model), [
      [CRM.host, undefined],
      [DOCS.host, undefined],
      [MAIL.host, undefined],
    ]);
    const grant = { sites: [CRM, DOCS, MAIL], forMs: HOUR };
    assert.deepEqual(onAllow(model).send, { kind: 'pairAnswer', allow: true, grant });
    // nor does the worker pass one on
    const { writeNow: _none, ...olderAsk } = asked;
    assert.equal(grantFrom(olderAsk, { ...grant, writeNow: [CRM.host] }), undefined);
    const ticks = { sites: [{ host: CRM.host, kept: true, write: true, writeNow: true }], forMs: HOUR };
    assert.deepEqual(narrow(olderAsk, ticks), { sites: [CRM], forMs: HOUR });
  });

  it('makes the worker drop an answer whose ticks are not its own Change sites, each once', () => {
    const grant = { sites: [CRM, { ...DOCS, write: false }, MAIL], forMs: HOUR };
    for (const writeNow of [[MAIL.host], [DOCS.host], ['evil.example.com'], [CRM.host, CRM.host], CRM.host, [7], null])
      assert.equal(grantFrom(asked, { ...grant, writeNow }), undefined, JSON.stringify(writeNow));
    assert.deepEqual(grantFrom(asked, { ...grant, writeNow: [CRM.host] }), { ...grant, writeNow: [CRM.host] });
    assert.deepEqual(grantFrom(asked, { ...grant, writeNow: [] }), grant, 'no tick, no field');
  });

  it('is off at first, under each site set to Change, and goes once the site leaves Change', () => {
    const first = pageState(prompt());
    assert.deepEqual(skips(first), [
      [CRM.host, false],
      [DOCS.host, false],
      [MAIL.host, undefined],
    ]);
    const words = pageView(first).choice?.sites[0]?.skip?.text;
    assert.equal(words, 'Skip the second question at its first change on', 'the page puts the site after it');
    const on = tick(first, CRM.host);
    assert.deepEqual((onAllow(on).send as { grant: PairGrant }).grant.writeNow, [CRM.host]);
    assert.equal((onAllow(tick(on, CRM.host, false)).send as { grant: PairGrant }).grant.writeNow, undefined);
    const back = ['read', 'change'].reduce(
      (model, access) => choose(model, { kind: 'access', host: CRM.host, access: access as 'read' | 'change' }),
      on,
    );
    assert.deepEqual(skips(back)?.[0], [CRM.host, false], 'set to Change again, it is off again');
    assert.equal((onAllow(back).send as { grant: PairGrant }).grant.writeNow, undefined);
  });

  it('is said beside Allow, with the check at Allow only while that check is on', () => {
    const text = (more: Partial<PagePrompt>, host?: string) => {
      const model = pageState(prompt(more));
      return pageView(host === undefined ? model : tick(model, host)).choice?.summary?.text ?? '';
    };
    const covers = "Your computer's check at Allow covers that too.";
    assert.doesNotMatch(text({ osCheck: true }), /second question|check at Allow/, 'nothing ticked');
    assert.match(
      text({}, CRM.host),
      /\. No second question on crm\.example\.com\. You are asked once more .* docs\.example\.com\. In Chrome/,
    );
    assert.ok(!text({ osCheck: false }, CRM.host).includes(covers));
    assert.ok(text({ osCheck: true }, CRM.host).includes(`No second question on crm.example.com. ${covers}`));
  });

  it('is said once allowed, for the sites this profile sent it for alone', () => {
    const allowed = { state: 'allowed', until: '2026-12-18T06:45:00.000Z', sites: [CRM, DOCS, MAIL] } as const;
    const said = (skipped?: string[]) =>
      pageView(pageState(prompt({ ...allowed, sites: [...allowed.sites], ...(skipped ? { skipped } : {}) }))).notice
        ?.text ?? '';
    assert.match(
      said([CRM.host]),
      /No second question on crm\.example\.com\. You are asked once more .* docs\.example/,
    );
    assert.match(said(), /asked once more at its first change on crm\.example\.com and docs\.example\.com\.$/);
    assert.doesNotMatch(said([MAIL.host]), /No second question/, 'a Read site has none to skip');
  });

  it("goes with a remote link's Allow as with one on this computer", () => {
    const known = prompt({ state: 'known', host: 'meet.example.org', card: { calls: 'my-agent', name: 'Halo' } });
    assert.deepEqual(cardAllowed(known, { grant: { ...TICKED } })?.grant, TICKED);
    const { writeNow: _gone, ...older } = known;
    assert.equal(cardAllowed(older, { grant: { ...TICKED } }), undefined, "on an older relay's card, nothing goes");
  });
});

// ---- what this profile keeps ---------------------------------------------------------------------------------------

describe('the ticks a profile keeps', () => {
  it('counts a site only while every answer this profile sent for the link ticked it', () => {
    for (const [answers, kept] of [
      [[[CRM.host], []], []],
      [[[], [CRM.host]], []],
      [
        [
          [CRM.host, DOCS.host],
          [DOCS.host, MAIL.host],
        ],
        [DOCS.host],
      ],
      [[[CRM.host], [CRM.host]], [CRM.host]],
    ] as [string[][], string[]][]) {
      const ticks = new FirstTicks();
      for (const each of answers) ticks.answered(LINK, each);
      assert.deepEqual(ticks.of(LINK), kept, JSON.stringify(answers));
      assert.deepEqual(ticks.of('M'.repeat(22)), [], "another link's are its own");
    }
  });

  it('starts over once the relay took no answer: only what the person ticks next counts', () => {
    const ticks = new FirstTicks();
    ticks.answered(LINK, [CRM.host]);
    ticks.notTaken(LINK);
    assert.deepEqual(ticks.of(LINK), []);
    ticks.answered(LINK, [DOCS.host]);
    assert.deepEqual(ticks.of(LINK), [DOCS.host]);
  });

  it('counts a tick once: none for a link whose pairing is held already, whatever is answered later', () => {
    const ticks = new FirstTicks();
    ticks.answered(LINK, [CRM.host]);
    ticks.held(LINK);
    assert.deepEqual(ticks.of(LINK), []);
    ticks.answered(LINK, [CRM.host]);
    assert.deepEqual(ticks.of(LINK), []);
  });

  it('keeps the newest links alone', () => {
    const ticks = new FirstTicks();
    for (let n = 0; n < 40; n += 1) ticks.answered(`link-${n}`, [CRM.host]);
    assert.deepEqual(ticks.of('link-0'), [], 'a tick let go is asked again');
    assert.deepEqual(ticks.of('link-39'), [CRM.host]);
  });
});

// ---- the relay -----------------------------------------------------------------------------------------------------

describe('the relay with the tick', () => {
  const statusOf = async (ctx: Ctx, token: string) =>
    ((await call(ctx.relay, '/status?agent=my-agent', { headers: bearer(token) })).body as unknown as RelayStatus)
      .grant;
  const kept = (ctx: Ctx, id: string) =>
    (
      JSON.parse(readFileSync(join(ctx.relay.config.home, 'pairings.json'), 'utf8')) as {
        pairings: { id: string; writeAllowed?: string[] }[];
      }
    ).pairings.find((each) => each.id === id)?.writeAllowed;

  it('refuses a tick on a Read site, a site not asked, one the answer leaves out, and what is no list', () =>
    withRelay({}, async (ctx) => {
      const asks = { sites: [CRM, DOCS, MAIL], forMs: HOUR };
      const notChange = (host: string) => `a second question skipped on a site not set to Change: ${host}`;
      for (const [sites, writeNow, why] of [
        [[CRM, MAIL], [MAIL.host], notChange(MAIL.host)],
        [[{ ...CRM, write: false }, MAIL], [CRM.host], notChange(CRM.host)],
        [[CRM, MAIL], ['evil.example.com'], notChange('evil.example.com')],
        [[CRM, MAIL], [CRM.host, DOCS.host], notChange(DOCS.host)],
        [[CRM], CRM.host, 'a second question skipped on no site'],
      ] as const)
        assert.equal(checkAnswer(asks, { sites, forMs: HOUR, writeNow }), why);
      assert.equal(checkAnswer(asks, { sites: [CRM], forMs: HOUR, writeNow: [CRM.host] }), undefined);

      // sent to a relay, the answer pairs nothing and the link still waits
      const link = await ask(ctx.relay, { agent: 'my-agent', sites: [CRM, MAIL] });
      await opened(ctx.brave, link);
      answer(ctx.brave, link, { sites: [CRM, MAIL], forMs: HOUR, writeNow: [MAIL.host] });
      const shown = await until(
        () => ctx.brave.sent('pairPrompt').find(({ state }) => state === 'answer-refused'),
        'the answer refused',
      );
      assert.equal(shown.why, notChange(MAIL.host));
      assert.equal((await claimState(ctx.relay, link)).body.state, 'waiting');
    }));

  it('offers the tick with the ask, and on nothing it answers later', () =>
    withRelay({}, async (ctx) => {
      const link = await ask(ctx.relay, { agent: 'my-agent', sites: [CRM, MAIL] });
      assert.equal((await opened(ctx.brave, link)).writeNow, true);
      answer(ctx.brave, link, TICKED);
      const done = await until(() => ctx.brave.sent('pairPrompt').find(({ state }) => state === 'allowed'), 'Allow');
      assert.equal(done.writeNow, undefined);
    }));

  it('keeps a ticked site as an allowed first change, and tells the agent once, at its first command', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx, TICKED);
      assert.deepEqual((await statusOf(ctx, token))?.writeAllowed, [CRM.host]);
      assert.deepEqual(kept(ctx, link.id), [CRM.host]);
      const told = (agent: Awaited<ReturnType<typeof connected>>) =>
        agent.events.filter(({ method }) => method === 'Tabrika.firstWriteAllowed').map(({ params }) => params);
      const mine = await connected(ctx, token);
      await mine.run('Target.getTargets');
      await until(() => told(mine)[0], 'the Allow told');
      const second = await connected(ctx, token);
      await second.run('Target.getTargets');
      assert.deepEqual([told(mine), told(second)], [[{ site: CRM.host }], []]);
      for (const agent of [mine, second]) agent.close();
    }));

  it('takes back, before the first command, a site its browser holds at Read: no sign-in cookie, and nothing told', () =>
    withRelay({}, async (ctx) => {
      const both = { sites: [CRM, DOCS], forMs: HOUR, writeNow: [CRM.host, DOCS.host] };
      const link = await ask(ctx.relay, { agent: 'my-agent', sites: both.sites });
      await opened(ctx.brave, link);
      answer(ctx.brave, link, both);
      const token = String((await taken(ctx.relay, link)).token);
      assert.deepEqual(kept(ctx, link.id), [CRM.host, DOCS.host]);
      // that profile's worker stopped just after the click, and kept one tick of the two
      ctx.brave.send({ event: 'grantHeld', id: link.id, writeAllowed: [DOCS.host] });
      await until(() => kept(ctx, link.id)?.length === 1, 'the lost tick taken back');
      assert.deepEqual(kept(ctx, link.id), [DOCS.host]);
      const mine = await connected(ctx, token);
      await mine.run('Target.getTargets');
      const told = () => mine.events.filter(({ method }) => method === 'Tabrika.firstWriteAllowed');
      await until(() => told()[0], 'the kept tick told');
      assert.deepEqual(
        told().map(({ params }) => params),
        [{ site: DOCS.host }],
      );
      mine.close();
    }));

  it('keeps nothing without the tick', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx);
      assert.equal((await statusOf(ctx, token))?.writeAllowed, undefined);
      assert.equal(kept(ctx, link.id), undefined);
    }));

  it('drops its record once the browser asks after all, so that a Refuse there counts', () =>
    withRelay({}, async (ctx) => {
      const { link, token } = await scoped(ctx, TICKED);
      const mine = await connected(ctx, token);
      ctx.brave.send({ event: 'firstWriteAsk', pairing: link.id, site: CRM.host });
      ctx.brave.send({ event: 'firstWriteAnswer', pairing: link.id, site: CRM.host, allow: false });
      await until(() => mine.events.find(({ method }) => method === 'Tabrika.firstWriteRefused'), 'the Refuse told');
      assert.equal((await statusOf(ctx, token))?.writeAllowed, undefined);
      assert.equal(kept(ctx, link.id), undefined);
      mine.close();
    }));
});

// ---- the extension's worker ----------------------------------------------------------------------------------------

/** From here on, the worker's own file loads in Node, in a browser of the test's own. */
loadExtensionSource();

describe('the extension with the tick', () => {
  const NOW = Date.parse('2026-06-01T09:00:00Z');
  const ID = 'tabrikaextensiontestid';
  const PAGE = `chrome-extension://${ID}/page/pair.html`;
  const PORT = 9333;
  /** The relay's list once the link is allowed; `more` is what a relay has no say in. */
  const item = (more: object = {}): PairingItem => ({
    id: LINK,
    agent: 'my-agent',
    until: new Date(NOW + HOUR).toISOString(),
    sites: [CRM, MAIL],
    ...more,
  });

  async function settled(): Promise<void> {
    for (let turn = 0; turn < 30; turn += 1) await new Promise((done) => setImmediate(done));
    mock.timers.tick(100);
    for (let turn = 0; turn < 30; turn += 1) await new Promise((done) => setImmediate(done));
  }

  let workers = 0;
  /** Starts the worker with what the browser had stored, the person's two tabs open, and the relay's side of its link,
   * whose first list says `first`. */
  async function startWorker(local: Record<string, unknown> = {}, first: PairingItem[] = []) {
    const tabs = [3, 4].map((id) => ({ id, groupId: -1, windowId: 1, url: PAGE }));
    const rules = new Map<number, unknown>();
    const sent: Record<string, unknown>[] = [];
    const said: { tabId: number; check: boolean | undefined }[] = [];
    const onMessage = new FakeEvent();
    const fake = fakeChrome(
      {
        'runtime.getURL': (path) => `chrome-extension://${ID}/${String(path)}`,
        'runtime.getManifest': () => ({ version: '0.19.0' }),
        'runtime.connectNative': () => ({
          onMessage,
          onDisconnect: new FakeEvent(),
          postMessage: (message: Record<string, unknown>) => sent.push(message),
        }),
        'identity.getProfileUserInfo': async () => ({ email: '' }),
        'permissions.contains': async () => true,
        'tabs.query': async () => structuredClone(tabs),
        'tabs.get': async (id) => structuredClone(tabs.find((each) => each.id === id)),
        'tabs.sendMessage': async (tabId, message) => {
          const { prompt } = message as { prompt?: PagePrompt | null };
          if (prompt?.state === 'ask') said.push({ tabId: Number(tabId), check: prompt.osCheck });
        },
        'tabGroups.query': async () => [],
        'windows.getAll': async () => [],
        'debugger.getTargets': async () => [],
        'declarativeNetRequest.getSessionRules': async () => [...rules.values()],
        'declarativeNetRequest.updateSessionRules': async (change) => {
          const { removeRuleIds = [], addRules = [] } = change as {
            removeRuleIds?: number[];
            addRules?: { id: number }[];
          };
          for (const id of removeRuleIds) rules.delete(id);
          for (const rule of addRules) rules.set(rule.id, rule);
        },
      },
      { 'runtime.id': ID },
    );
    fake.stored.local = { ...local };
    Object.assign(globalThis, { chrome: fake.chrome });
    workers += 1;
    await import(new URL(`../extension/src/background.ts?ticks=${workers}`, import.meta.url).href);
    await settled();
    const relay = async (request: Record<string, unknown>) => {
      onMessage.fire({ id: 1, ...request });
      await settled();
    };
    const list = (pairings: PairingItem[]) =>
      relay({ op: 'pairings', port: PORT, list: pairings, osCheck: { on: false, available: true } });
    await list(first);
    return {
      list,
      relay,
      stored: fake.stored,
      /** What the ask in `tabId` was told of the check at Allow, each time. */
      told: (tabId: number) => said.filter((each) => each.tabId === tabId).map(({ check }) => check),
      answers: () => sent.filter(({ event }) => event === 'pairAnswer'),
      held: () => (fake.stored.local.grants as HeldGrant[] | undefined)?.map(({ writeAllowed }) => writeAllowed) ?? [],
      /** The person opens the link in `tabId`, and the relay asks there; `offer` as the relay's prompt says it. */
      async open(tabId: number, offer: { writeNow?: boolean } = { writeNow: true }) {
        const url = `http://127.0.0.1:${PORT}/pair/${LINK}#${'c'.repeat(43)}`;
        fake.event('tabs.onUpdated').fire(tabId, { url }, { ...tabs.find((each) => each.id === tabId), url });
        await settled();
        const prompt = { tabId, link: LINK, state: 'ask', agent: 'my-agent', browser: 'Chrome' };
        await relay({ op: 'pairPrompt', ...prompt, sites: [CRM, MAIL], askedForMs: HOUR, ...offer });
      },
      /** The page in `tabId` sends the person's click; whether the worker took it. */
      async click(tabId: number, grant?: PairGrant): Promise<unknown> {
        const taken = new Promise((reply) => {
          const message = { kind: 'pairAnswer', allow: grant !== undefined, ...(grant === undefined ? {} : { grant }) };
          const sender = { id: ID, url: PAGE, frameId: 0, tab: { id: tabId } };
          fake.event('runtime.onMessage').fire(message, sender, reply);
        });
        await settled();
        return taken;
      },
    };
  }

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it('lifts no site on the word of a relay: the person answered nothing here, or allowed it with no tick', async () => {
    const said = { writeAllowed: [CRM.host], writeNow: [CRM.host] };
    const nobody = await startWorker();
    await nobody.list([item(said)]);
    assert.deepEqual(nobody.held(), [[]]);

    const plain = await startWorker();
    await plain.open(3);
    assert.equal(await plain.click(3, { sites: [CRM, MAIL], forMs: HOUR }), true);
    await plain.relay({ op: 'pairPrompt', tabId: 3, link: LINK, state: 'allowed', agent: 'my-agent', ...said });
    await plain.list([item(said)]);
    assert.deepEqual(plain.held(), [[]]);
  });

  it("sends and keeps no tick on an older relay's ask, nor one on a site that is not set to Change", async () => {
    const worker = await startWorker();
    await worker.open(3, {});
    assert.equal(await worker.click(3, TICKED), false, 'not offered');
    await worker.open(4);
    assert.equal(await worker.click(4, { ...TICKED, writeNow: [MAIL.host] }), false, 'a Read site');
    assert.equal(await worker.click(4, { ...TICKED, writeNow: ['evil.example.com'] }), false, 'a site not asked');
    assert.deepEqual(worker.answers(), []);
    await worker.list([item()]);
    assert.deepEqual(worker.held(), [[]]);
  });

  it('tells an open page when the check at Allow is turned on or off, once each', async () => {
    const worker = await startWorker();
    const list = (on: boolean) =>
      worker.relay({ op: 'pairings', port: PORT, list: [], osCheck: { on, available: true } });
    await list(true);
    await worker.open(3);
    assert.deepEqual(worker.told(3), [true]);
    await list(true);
    await list(false);
    await list(false);
    await list(true);
    assert.deepEqual(worker.told(3), [true, false, true]);
  });

  it('lets a tick go when another tab of the link was answered without it, whichever came first', async () => {
    const plain = { sites: [CRM, MAIL], forMs: HOUR };
    for (const [first, second] of [
      [TICKED, plain],
      [plain, TICKED],
      [undefined, TICKED],
    ] as [PairGrant | undefined, PairGrant][]) {
      const worker = await startWorker();
      await worker.open(3);
      await worker.open(4);
      await worker.click(3, first);
      await worker.click(4, second);
      assert.equal(worker.answers().length, 2);
      await worker.list([item()]);
      assert.deepEqual(worker.held(), [[]]);
    }
  });

  it('counts the ticks of the last Allow alone when the relay took none before it', async () => {
    for (const state of ['unavailable', 'answer-refused']) {
      const worker = await startWorker();
      await worker.open(3);
      await worker.click(3, TICKED);
      const ask = { agent: 'my-agent', sites: [CRM, MAIL], askedForMs: HOUR, writeNow: true };
      await worker.relay({ op: 'pairPrompt', tabId: 3, link: LINK, state, ...ask });
      await worker.relay({ op: 'pairPrompt', tabId: 3, link: LINK, state: 'ask', ...ask });
      await worker.click(3, TICKED);
      await worker.list([item()]);
      assert.deepEqual(worker.held(), [[CRM.host]], state);

      const other = await startWorker();
      await other.open(3);
      await other.click(3, TICKED);
      await other.relay({ op: 'pairPrompt', tabId: 3, link: LINK, state, ...ask });
      await other.list([item()]);
      assert.deepEqual(other.held(), [[]], 'the ticks of an answer the relay did not take');
    }
  });

  it('asks again when the worker stopped between the Allow and the pairing: the tick is lost, never kept apart', async () => {
    const before = await startWorker();
    await before.open(3);
    await before.click(3, TICKED);
    assert.ok(!JSON.stringify(before.stored).includes(CRM.host), 'nothing of it is stored before the pairing is held');
    const after = await startWorker(before.stored.local, [item()]);
    assert.deepEqual(after.held(), [[]]);
  });

  it('lifts a ticked site from the start, and a worker that starts again keeps it, with no other', async () => {
    const worker = await startWorker();
    await worker.open(3);
    assert.equal(await worker.click(3, TICKED), true);
    assert.deepEqual(
      worker.answers().map(({ grant }) => grant),
      [TICKED],
      "the tick travels in the person's answer",
    );
    assert.deepEqual(worker.held(), [], 'nothing before the relay lists the pairing');
    await worker.list([item()]);
    assert.deepEqual(worker.held(), [[CRM.host]]);

    const kept = structuredClone(worker.stored.local);
    // the same id, ended and listed again: the person's click counted once
    await worker.list([]);
    await worker.list([item()]);
    assert.deepEqual(worker.held(), [[]]);

    const again = await startWorker(kept, [item()]);
    assert.deepEqual(again.held(), [[CRM.host]]);
  });
});
