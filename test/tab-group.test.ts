// The agents' tab group, as the extension's worker makes it when the relay opens an agent's tab: one group per window,
// titled Tabrika, purple and collapsed; a group an older version titled 🪟 takes the new title; and a group of the same
// title that the agents never made is the person's, left as it is. Then whose a new tab is that opens while an agent's tab
// is in front, told as Chrome 158 tells it.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { AGENT_TAB, type Group, pass, settled, startWorker, type Worker } from './fake-worker.ts';

const NOW = Date.parse('2026-12-22T09:00:00Z');

/** A browser whose last focused window is `windowId`, with these tab groups, and the tabs it can debug: every one. */
async function browser(groups: Group[], windowId = 1, local: Record<string, unknown> = {}): Promise<Worker> {
  let started: Worker | undefined;
  const worker = await startWorker(
    { local },
    {
      'tabs.ungroup': async (tabId: number) => regroup(started, tabId, -1),
      'windows.getLastFocused': async () => ({ id: windowId }),
      'debugger.getTargets': async () =>
        (started?.tabs ?? []).map(({ id, url }) => ({
          id: `target-${id}`,
          tabId: id,
          url,
          title: '',
          attached: false,
        })),
    },
    groups,
  );
  started = worker;
  return worker;
}

/** The browser moves a tab to a group, or out of any. */
function regroup(worker: Worker | undefined, tabId: number, groupId: number): void {
  const at = worker?.tabs.findIndex(({ id }) => id === tabId) ?? -1;
  if (worker !== undefined && at !== -1) worker.tabs[at] = { ...(worker.tabs[at] as Worker['tabs'][number]), groupId };
}

/** The relay opens a tab for the agent: the target the extension answers with, and the tab it opened. */
async function opens(worker: Worker, agent: string): Promise<{ answer: unknown; tab: Worker['tabs'][number] }> {
  const before = new Set(worker.tabs.map(({ id }) => id));
  const answer = await worker.request({ op: 'openTab', agent, url: 'https://crm.example.com/' });
  await settled();
  const tab = worker.tabs.find(({ id }) => !before.has(id));
  assert.ok(tab !== undefined, `a tab opened: ${JSON.stringify(answer)}`);
  return { answer, tab };
}

const owners = (worker: Worker) => worker.stored.local.owners as Record<number, { agent: string; groupId: number }>;

describe("the agents' tab group", () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  it("is made by an agent's first tab in a window: titled Tabrika, purple, collapsed", async () => {
    // the agents' group of window 1 is no group of window 2
    const worker = await browser([{ id: 5, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true }], 2);
    const { answer, tab } = await opens(worker, 'research-bot');
    const made = worker.groups.find(({ id }) => id !== 5);
    assert.ok(made !== undefined, 'a new group');
    assert.deepEqual(made, { id: made.id, windowId: 2, title: 'Tabrika', color: 'purple', collapsed: true });
    assert.equal(tab.groupId, made.id);
    assert.deepEqual(owners(worker)[tab.id], { agent: 'research-bot', groupId: made.id });
    assert.equal((answer as { agent?: string }).agent, 'research-bot', 'the tab is the agent’s');
  });

  it('is the group the agents have, renamed Tabrika where an older version titled it 🪟', async () => {
    const worker = await browser([{ id: 5, windowId: 1, title: '🪟', color: 'purple', collapsed: true }]);
    const { answer, tab } = await opens(worker, 'research-bot');
    assert.deepEqual(worker.groups, [{ id: 5, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true }]);
    assert.equal(tab.groupId, 5);
    assert.equal(worker.tabs.find(({ id }) => id === AGENT_TAB.id)?.groupId, 5, 'the tab already in it stays');
    assert.deepEqual(owners(worker)[tab.id], { agent: 'research-bot', groupId: 5 });
    assert.equal((answer as { agent?: string }).agent, 'research-bot');
  });

  it('is never a group of the same title that the agents did not make: that one and its tabs are left as they are', async () => {
    const persons: Group = { id: 9, windowId: 1, title: 'Tabrika', color: 'blue', collapsed: false };
    const worker = await browser([{ ...persons }]);
    worker.tabs.push({ id: 40, groupId: 9, windowId: 1, url: 'https://mail.example.com/' });
    const { tab } = await opens(worker, 'research-bot');
    const made = worker.groups.find(({ id }) => id !== 9);
    assert.ok(made !== undefined, 'a group of its own');
    assert.deepEqual(made, { id: made.id, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: true });
    assert.equal(tab.groupId, made.id);
    assert.deepEqual(
      worker.groups.find(({ id }) => id === 9),
      persons,
    );
    assert.deepEqual(
      worker.tabs.filter(({ groupId }) => groupId === 9).map(({ id }) => id),
      [40],
    );
    assert.equal(owners(worker)[40], undefined, 'and none of them is an agent’s');
  });
});

describe('a new tab that opens while an agent’s tab is in front', () => {
  const AGENTS = 5;
  const GROUP: Group = { id: AGENTS, windowId: 1, title: 'Tabrika', color: 'purple', collapsed: false };
  const LINK = 'https://news.example.org/a';
  const PAIRING = 'P'.repeat(22);
  const UNTIL = new Date(NOW + 3_600_000).toISOString();
  const SITES = [{ host: 'crm.example.com', write: false }];
  const HELD = { id: PAIRING, agent: 'research-bot', sites: SITES, until: UNTIL, firstId: 1, tabIds: [7] };

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
    mock.method(console, 'warn', () => {});
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  /** Chrome creates tab 12, in front, with the agent's tab as its opener; `bySay`: and says that a page opened it. */
  async function creates(
    worker: Worker,
    tab: { groupId: number; url?: string; pendingUrl?: string },
    bySay?: string,
  ): Promise<void> {
    const made = { id: 12, windowId: 1, url: '', active: true, openerTabId: AGENT_TAB.id, ...tab };
    worker.event('tabs.onActivated').fire({ tabId: AGENT_TAB.id, windowId: 1 });
    worker.tabs.push(made);
    worker.event('tabs.onCreated').fire(structuredClone(made));
    await settled(); // Chrome says it 1 to 5 ms later
    if (bySay !== undefined) {
      const said = { sourceTabId: AGENT_TAB.id, tabId: made.id, url: bySay };
      worker.event('webNavigation.onCreatedNavigationTarget').fire(said);
    }
    await settled();
    await pass(1_000);
  }
  const groupOf = (worker: Worker) => worker.tabs.find(({ id }) => id === 12)?.groupId;
  const broughtBack = (worker: Worker) =>
    worker.calls.some(({ name, args }) => name === 'tabs.update' && (args[1] as { active?: boolean })?.active === true);

  it('is the person’s after Cmd+T: in no group, in front, and no agent’s', async () => {
    const worker = await browser([{ ...GROUP }]);
    await creates(worker, { groupId: -1, pendingUrl: 'chrome://newtab/' });
    assert.equal(owners(worker)[12], undefined);
    assert.equal(groupOf(worker), -1);
    assert.equal(broughtBack(worker), false, 'it stays in front');
  });

  it('is the person’s from a link of another program or an address they typed, when no page said it opened it', async () => {
    const worker = await browser([{ ...GROUP }]);
    await creates(worker, { groupId: -1, pendingUrl: LINK });
    assert.equal(owners(worker)[12], undefined);
    assert.equal(groupOf(worker), -1);
    assert.equal(broughtBack(worker), false);
  });

  it('is the person’s when they duplicate the agent’s tab or look at its source, and leaves the group', async () => {
    for (const url of [AGENT_TAB.url, `view-source:${AGENT_TAB.url}`]) {
      const worker = await browser([{ ...GROUP }]);
      await creates(worker, { groupId: AGENTS, url, pendingUrl: url });
      assert.equal(owners(worker)[12], undefined, url);
      assert.equal(groupOf(worker), -1, url);
      assert.equal(broughtBack(worker), false, url);
    }
  });

  it('leaves the group from its New tab in group too, and a group a restart brought back, never one of another title or colour', async () => {
    const opened = { groupId: AGENTS, pendingUrl: 'chrome://newtab/' };
    const worker = await browser([{ ...GROUP }]);
    await creates(worker, opened);
    assert.equal(groupOf(worker), -1, 'the group of an agent at work');

    const restarted = await browser([{ ...GROUP }], 1, { owners: {} });
    await creates(restarted, opened);
    assert.equal(groupOf(restarted), -1, 'a group no agent is known in any more');

    for (const theirs of [{ color: 'blue' }, { title: 'Work' }]) {
      const own = await browser([{ ...GROUP, ...theirs }], 1, { owners: {} });
      await creates(own, opened);
      assert.equal(groupOf(own), AGENTS, JSON.stringify(theirs));
    }
  });

  it('is the agent’s when its page opened it, and goes behind the tab that was in front', async () => {
    const pages = [
      { groupId: AGENTS, url: '' },
      { groupId: -1, url: '' },
      { groupId: AGENTS, pendingUrl: LINK },
      { groupId: -1, pendingUrl: LINK },
    ];
    for (const tab of pages) {
      const worker = await browser([{ ...GROUP }]);
      await creates(worker, tab, LINK);
      const how = JSON.stringify(tab);
      assert.deepEqual(owners(worker)[12], { agent: 'research-bot', groupId: AGENTS }, how);
      assert.equal(groupOf(worker), AGENTS, how);
      assert.equal(broughtBack(worker), true, how);
    }
  });

  it('never ends a pairing, nor closes, when it is the person’s and outside the pairing’s sites', async () => {
    for (const pendingUrl of ['chrome://newtab/', LINK]) {
      const worker = await paired();
      await creates(worker, { groupId: -1, pendingUrl });
      leftAlone(worker, pendingUrl);
    }
  });

  it('is the person’s when they duplicate a paired agent’s tab, on the pairing’s sites: never under its rules', async () => {
    const worker = await paired();
    await creates(worker, { groupId: AGENTS, url: AGENT_TAB.url, pendingUrl: AGENT_TAB.url });
    leftAlone(worker, 'a copy');
  });

  it('closes and ends the pairing when its page opened it outside the pairing’s sites', async () => {
    for (const tab of [
      { groupId: AGENTS, pendingUrl: LINK },
      { groupId: -1, pendingUrl: LINK },
    ]) {
      const worker = await paired();
      await creates(worker, tab, LINK);
      assert.equal(ended(worker), true, JSON.stringify(tab));
    }
  });

  it('goes under the pairing’s rules, to its agent, when its page opened it on the pairing’s sites', async () => {
    const worker = await paired();
    await creates(worker, { groupId: AGENTS, url: '' }, `${AGENT_TAB.url}two`);
    assert.deepEqual(tabsHeld(worker), [7, 12]);
    assert.deepEqual(owners(worker)[12], { agent: 'research-bot', groupId: AGENTS });
    assert.equal(ended(worker), false);
  });

  /** Tab 12 is the person's: in front, in no group, no agent's, under no pairing's rules; and the pairing goes on. */
  function leftAlone(worker: Worker, how: string): void {
    assert.equal(owners(worker)[12], undefined, how);
    assert.equal(groupOf(worker), -1, how);
    assert.equal(broughtBack(worker), false, how);
    assert.deepEqual(tabsHeld(worker), [7], how);
    assert.equal(ended(worker), false, how);
  }

  /** A browser whose agent is paired to its sites, its tab under their rules. */
  async function paired(): Promise<Worker> {
    const held = { ...HELD, tabIds: [...HELD.tabIds], writeAllowed: [], writeAsks: [] };
    const worker = await browser([{ ...GROUP }], 1, { grants: [held] });
    await worker.list([{ id: PAIRING, agent: 'research-bot', until: UNTIL, sites: SITES }]);
    await settled();
    assert.deepEqual(tabsHeld(worker), [7], 'the pairing is held');
    return worker;
  }
  const tabsHeld = (worker: Worker) => (worker.stored.local.grants as { tabIds: number[] }[] | undefined)?.[0]?.tabIds;
  const ended = (worker: Worker) =>
    worker.calls.some(({ name, args }) => name === 'tabs.remove' && [args[0]].flat().includes(12)) ||
    worker.sent.some(({ event }) => event === 'pairEnd');
});
