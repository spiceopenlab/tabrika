import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALL_TYPES,
  accessLostPlan,
  alarmPlan,
  blockIds,
  closePlan,
  connectPlan,
  failedPlan,
  type GrantStep,
  grantsAtStart,
  type HeldGrant,
  heldGrantsIn,
  heldPlan,
  inSites,
  isScoped,
  LOCAL_ADDRESS,
  mayReload,
  NEW_TAB,
  nextFirstId,
  openedPlan,
  openTabsOf,
  pairingsPlan,
  type Rule,
  restorePlan,
  rulesFor,
  rulesHold,
  startPlan,
  type TabGrant,
  tabPlan,
  whenClosedPlan,
} from '../extension/src/grant-rules.ts';

const CRM = { host: 'crm.example.com', write: true };
const MAIL = { host: 'mail.example.com', write: false };
const NEWS = { host: 'news.example.org', write: false };
const ID = 'P'.repeat(22);
const OTHER = 'Q'.repeat(22);

/** The pinned clock: 09:00 at +04:00 on 18 Dec 2026. */
const NOW = Date.parse('2026-12-18T05:00:00Z');
const AT_1045 = '2026-12-18T06:45:00.000Z';
const AT_0800 = '2026-12-18T04:00:00.000Z';

const grant = (over: Partial<HeldGrant> = {}): HeldGrant => ({
  id: ID,
  agent: 'my-agent',
  sites: [CRM, MAIL],
  until: AT_1045,
  firstId: 1000,
  tabIds: [7, 9],
  ...over,
});

const byId = (rules: readonly Rule[], id: number): Rule => {
  const rule = rules.find((each) => each.id === id);
  assert.ok(rule, `rule ${id}`);
  return rule;
};

describe("the rules of a pairing's tabs (AT9)", () => {
  const rules = rulesFor(grant(), { firstId: 1000, tabIds: [7, 9] });
  const sites = ['crm.example.com', 'mail.example.com'];

  it('builds 1000 to 1007 as the Scope lists them, then 1008, each on the open tabs alone', () => {
    assert.deepEqual(
      rules.map(({ id }) => id),
      [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008],
    );
    for (const rule of rules) assert.deepEqual(rule.condition.tabIds, [7, 9], `rule ${rule.id}`);
    for (const rule of rules) assert.ok(rule.condition.resourceTypes.length > 0, `rule ${rule.id} names its types`);
  });

  it('blocks pages, frames and plugins, then requests and sockets, off the sites', () => {
    const pages = byId(rules, 1000);
    assert.deepEqual(pages.action, { type: 'block' });
    assert.deepEqual(pages.condition.resourceTypes, ['main_frame', 'sub_frame', 'object']);
    assert.deepEqual(pages.condition.excludedRequestDomains, sites);
    const requests = byId(rules, 1001);
    assert.deepEqual(requests.action, { type: 'block' });
    assert.deepEqual([...requests.condition.resourceTypes].sort(), [
      'csp_report',
      'other',
      'ping',
      'webbundle',
      'websocket',
      'webtransport',
      'xmlhttprequest',
    ]);
    assert.deepEqual(requests.condition.excludedRequestDomains, sites);
    assert.equal(pages.priority, 2);
  });

  it("takes the sign-in off other sites' scripts, styles, images, fonts and media", () => {
    const loads = byId(rules, 1002);
    assert.equal(loads.action.type, 'modifyHeaders');
    assert.equal(loads.priority, 1);
    assert.deepEqual(loads.action.requestHeaders, [
      { header: 'cookie', operation: 'remove' },
      { header: 'authorization', operation: 'remove' },
    ]);
    assert.deepEqual(loads.action.responseHeaders, [{ header: 'set-cookie', operation: 'remove' }]);
    assert.deepEqual([...loads.condition.resourceTypes].sort(), ['font', 'image', 'media', 'script', 'stylesheet']);
    assert.deepEqual(loads.condition.excludedRequestDomains, sites);
  });

  it('lets a Read site get only GET, HEAD and OPTIONS from and to the tabs, and no socket', () => {
    const to = byId(rules, 1003);
    const from = byId(rules, 1004);
    assert.deepEqual(to.condition.requestDomains, ['mail.example.com']);
    assert.deepEqual(from.condition.initiatorDomains, ['mail.example.com']);
    for (const rule of [to, from]) {
      assert.deepEqual(rule.action, { type: 'block' });
      assert.deepEqual(rule.condition.excludedRequestMethods, ['get', 'head', 'options']);
      assert.equal(rule.condition.resourceTypes.length, 15);
      assert.deepEqual([...rule.condition.resourceTypes].sort(), [...ALL_TYPES].sort());
    }
    const socketsTo = byId(rules, 1005);
    const socketsFrom = byId(rules, 1006);
    assert.deepEqual(socketsTo.condition.requestDomains, ['mail.example.com']);
    assert.deepEqual(socketsFrom.condition.initiatorDomains, ['mail.example.com']);
    for (const rule of [socketsTo, socketsFrom]) {
      assert.deepEqual(rule.condition.resourceTypes, ['websocket', 'webtransport']);
      assert.equal(rule.condition.excludedRequestMethods, undefined, 'a method does not hold a socket');
    }
    for (const rule of rules) {
      assert.ok(!rule.condition.requestDomains?.includes('crm.example.com'), `rule ${rule.id} leaves Write alone`);
      assert.ok(!rule.condition.initiatorDomains?.includes('crm.example.com'), `rule ${rule.id} leaves Write alone`);
    }
  });

  it('blocks every local and private address, and no public one', () => {
    const local = byId(rules, 1007);
    assert.deepEqual(local.action, { type: 'block' });
    assert.equal(local.condition.resourceTypes.length, 15);
    assert.equal(local.condition.regexFilter, LOCAL_ADDRESS);
    const matches = new RegExp(LOCAL_ADDRESS);
    for (const url of [
      'http://192.168.1.1/x',
      'http://127.0.0.1:9222/',
      'http://app.localhost/',
      'http://localhost:3000/',
      'ws://localhost/socket',
      'http://10.0.0.1/',
      'https://172.16.0.1/',
      'http://172.31.255.255',
      'http://169.254.169.254/latest',
      'http://0.0.0.0:8080/',
      'http://[::1]/',
      'http://[fd12:3456::1]:8000/',
      'http://[fe80::1]/',
      'http://[::ffff:7f00:1]/',
      'http://user@127.0.0.1/',
      'http://localhost./',
      'http://127.0.0.1?x',
      'http://0.1.2.3/',
      'http://100.64.0.1/',
      'http://100.127.255.255:8080/',
      'http://router/',
      'http://intranet:8080/x',
      'https://user@router/',
      'http://printer.local/',
      'http://printer.local./x',
      'http://nas.lan/',
      'http://db.internal/',
      'http://box.home.arpa/',
      'http://home.arpa/',
      'http://localhost.localdomain/',
    ]) {
      assert.ok(matches.test(url), url);
    }
    for (const url of [
      'https://crm.example.com/',
      'https://localhost.example.com/',
      'https://127.0.0.1.example.com/',
      'https://10.example.com/',
      'http://172.32.0.1/',
      'http://11.0.0.1/',
      'http://[2001:db8::1]/',
      'http://[fc::1]/',
      'https://app.example.com/?next=http://127.0.0.1/',
      'http://100.63.0.1/',
      'http://100.128.0.1/',
      'https://100.64.example.com/',
      'https://local.example.com/',
      'https://app.internal.example.com/',
      'https://lan.example.org/',
      'https://home.arpa.example.com/',
      'https://example.com/router',
      'https://a@crm.example.com/',
      'https://crm.example.com/?x=a@router',
    ]) {
      assert.ok(!matches.test(url), url);
    }
    // Chrome reads it as RE2: no lookaround and no backreference.
    assert.doesNotMatch(LOCAL_ADDRESS, /\(\?[=!<]|\\[1-9]/);
  });

  it('keeps the local address regex short, as Chrome refuses a regex that compiles too large', () => {
    // Whether Chrome takes it (isRegexSupported) is a person-run check in a browser; its size is held here.
    assert.ok(LOCAL_ADDRESS.length < 1000, `${LOCAL_ADDRESS.length} characters`);
  });

  it('blocks a page or frame a site sends as a file to save, on the open tabs alone', () => {
    const attachment = byId(rules, 1008);
    assert.deepEqual(attachment.action, { type: 'block' });
    assert.equal(attachment.priority, 2);
    assert.deepEqual(attachment.condition.tabIds, [7, 9]);
    assert.deepEqual(attachment.condition.resourceTypes, ['main_frame', 'sub_frame']);
    assert.deepEqual(attachment.condition.responseHeaders, [
      { header: 'content-disposition', values: ['attachment*'] },
    ]);
    assert.equal(attachment.condition.excludedRequestDomains, undefined, 'on the kept sites too');
    assert.ok(blockIds(1000).includes(1008), "within the pairing's block");
  });

  it('has no 1003 to 1006 with no Read site, and no rule with no open tab', () => {
    const writeOnly = rulesFor(grant({ sites: [CRM] }), { firstId: 1000, tabIds: [7] });
    assert.deepEqual(
      writeOnly.map(({ id }) => id),
      [1000, 1001, 1002, 1007, 1008],
    );
    assert.deepEqual(rulesFor(grant(), { firstId: 1000, tabIds: [] }), []);
  });
});

describe('the rules read back, at each connection (AT10)', () => {
  const held = grant();
  const complete = rulesFor(held, { firstId: 1000, tabIds: [7, 9] });
  const missing9 = rulesFor(held, { firstId: 1000, tabIds: [7] });

  it('sets the rules again with an open tab the read back misses, before saying the pairing held', () => {
    const steps = connectPlan([held], missing9, { [ID]: [7, 9] }, true);
    assert.deepEqual(steps, [{ setRules: { id: ID, tabIds: [7, 9] } }, { grantHeld: ID }]);
  });

  it('says held at once when the rules read back on each open tab, Chrome adding fields of its own', () => {
    const readBack = complete.map((rule) => ({ ...rule, condition: { ...rule.condition, domainType: undefined } }));
    assert.deepEqual(connectPlan([held], readBack, { [ID]: [7, 9] }, true), [{ grantHeld: ID }]);
    assert.equal(rulesHold(held, complete, [7]), true, 'a closed tab still named is no gap');
    assert.equal(rulesHold(held, missing9, [7, 9]), false);
    const otherSites = complete.map((rule) =>
      rule.id === 1000 ? { ...rule, condition: { ...rule.condition, excludedRequestDomains: ['example.com'] } } : rule,
    );
    assert.equal(rulesHold(held, otherSites, [7, 9]), false, 'a rule that says another thing');
    assert.equal(rulesHold(held, [], []), true, 'no open tab needs no rule');
  });

  it('says nothing held while the extension lacks site access: the rules are set, the tabs close, it is said lost', () => {
    const steps = connectPlan([held], missing9, { [ID]: [7, 9] }, false);
    assert.deepEqual(steps, [{ setRules: { id: ID, tabIds: [7, 9] } }, { grantLost: ID }, { closeTabs: ID }]);
    assert.ok(!steps.some((step) => 'grantHeld' in step));
  });

  it('closes the tabs and says lost on a relay list of the same connection once site access is gone', () => {
    const said = { [ID]: 'held' as const };
    const list = [{ id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM, MAIL] }];
    assert.deepEqual(pairingsPlan([held], list, NOW), []);
    assert.deepEqual(connectPlan([held], complete, { [ID]: [7, 9] }, false, { now: NOW, said }), [
      { grantLost: ID },
      { closeTabs: ID },
    ]);
    // the minute's check after it: the tabs are closed again, and nothing is said twice
    assert.deepEqual(connectPlan([held], complete, { [ID]: [] }, false, { now: NOW, said: { [ID]: 'lost' } }), [
      { closeTabs: ID },
    ]);
  });

  it('says a pairing lost, and closes its tabs, when its rules do not read back after they were set', () => {
    assert.deepEqual(heldPlan(held, missing9, [7, 9], true), [{ grantLost: ID }, { closeTabs: ID }]);
    assert.deepEqual(heldPlan(held, complete, [7, 9], false), [{ grantLost: ID }, { closeTabs: ID }]);
    assert.deepEqual(heldPlan(held, complete, [7, 9], true), [{ grantHeld: ID }]);
    assert.deepEqual(heldPlan(held, complete, [7, 9], true, { [ID]: 'held' }), [], 'said once per connection');
    assert.deepEqual(heldPlan(held, missing9, [7, 9], true, { [ID]: 'lost' }), [{ closeTabs: ID }]);
  });

  it('checks every minute without saying again what the connection heard, unless the rules were set again', () => {
    const said = { [ID]: 'held' as const };
    assert.deepEqual(connectPlan([held], complete, { [ID]: [7, 9] }, true, { now: NOW, said }), []);
    assert.deepEqual(connectPlan([held], missing9, { [ID]: [7, 9] }, true, { now: NOW, said }), [
      { setRules: { id: ID, tabIds: [7, 9] } },
      { grantHeld: ID },
    ]);
    assert.deepEqual(connectPlan([held], complete, { [ID]: [7, 9] }, true, { now: NOW, said: { [ID]: 'lost' } }), [
      { grantHeld: ID },
    ]);
  });

  it('ends a pairing past its end whose alarm has not come, its tabs first, and keeps its rules till they close', () => {
    const late = grant({ id: OTHER, agent: 'other-agent', sites: [NEWS], until: AT_0800, firstId: 1016, tabIds: [8] });
    const readBack = [...complete, ...rulesFor(late, { firstId: 1016, tabIds: [8] })];
    const steps = connectPlan([held, late], readBack, { [ID]: [7, 9], [OTHER]: [8] }, true, { now: NOW });
    assert.deepEqual(steps, [
      { closeTabs: OTHER },
      { dropIfClosed: OTHER },
      { pairEnd: { id: OTHER, why: 'its time ran out' } },
      { grantHeld: ID },
    ]);
    assert.ok(!steps.some((step) => 'removeRules' in step), 'its rules are not stray');
  });

  it('removes rules no held pairing has', () => {
    const stray = rulesFor(grant({ firstId: 1032 }), { firstId: 1032, tabIds: [4] });
    const steps = connectPlan([held], [...complete, ...stray], { [ID]: [7, 9] }, true);
    assert.deepEqual(steps[0], { removeRules: stray.map(({ id }) => id) });
    assert.deepEqual(steps.slice(1), [{ grantHeld: ID }]);
  });

  it("closes every pairing's tabs and says them lost when site access goes", () => {
    const other = grant({ id: OTHER, agent: 'other-agent', sites: [NEWS], firstId: 1016, tabIds: [8] });
    assert.deepEqual(accessLostPlan([held, other]), [
      { grantLost: ID },
      { closeTabs: ID },
      { grantLost: OTHER },
      { closeTabs: OTHER },
    ]);
  });
});

describe("a pairing's start, end and reload (AT12)", () => {
  const first = grant({ until: AT_1045, firstId: 1000, tabIds: [7] });
  const second = grant({ id: OTHER, agent: 'other-agent', until: AT_0800, firstId: 1016, tabIds: [8] });

  it('sets the alarm of a live pairing at its end, drops an expired one, and sets no rule', () => {
    const steps = startPlan([first, second], NOW);
    assert.deepEqual(steps, [
      { alarm: { id: ID, when: Date.parse(AT_1045) } },
      { closeTabs: OTHER },
      { dropIfClosed: OTHER },
    ]);
    assert.ok(!steps.some((step) => 'setRules' in step), 'no rule from stored tab ids');
  });

  it("closes the pairing's tabs at its end, then drops its rules once none is left, and tells the relay why", () => {
    const steps = alarmPlan(ID);
    assert.deepEqual(steps, [...closePlan(ID), { pairEnd: { id: ID, why: 'its time ran out' } }]);
    assert.deepEqual(closePlan(ID), [{ closeTabs: ID }, { dropIfClosed: ID }], 'tabs first, then a read of them');
    assert.ok(!steps.some((step) => 'dropRules' in step), 'no rule goes before the tabs are read again');
    assert.deepEqual(whenClosedPlan(ID, []), [{ dropRules: ID }]);
  });

  it('keeps the rules and the record of a pairing whose tab did not close', () => {
    const steps = whenClosedPlan(ID, [9]);
    assert.ok(!steps.some((step) => 'dropRules' in step));
    assert.deepEqual(steps, [{ setRules: { id: ID, tabIds: [9] } }]);
  });

  it('drops no rule when the link to the relay drops and comes back with the same pairings', () => {
    const list = [{ id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM, MAIL] }];
    assert.deepEqual(pairingsPlan([first], list, NOW), []);
    const again = connectPlan([first], rulesFor(first, { firstId: 1000, tabIds: [7] }), { [ID]: [7] }, true);
    const drops = (step: GrantStep): boolean => 'dropRules' in step || 'removeRules' in step || 'closeTabs' in step;
    assert.ok(!again.some(drops));
  });

  it('waits to reload for an update while a pairing has an open tab', () => {
    assert.equal(mayReload([7]), false);
    assert.equal(mayReload([]), true);
  });
});

describe('several pairings in one profile (AT13)', () => {
  const mine = grant({ sites: [{ host: 'crm.example.com', write: false }], tabIds: [7], firstId: 1000 });
  const theirs = grant({ id: OTHER, agent: 'other-agent', sites: [NEWS], tabIds: [8], firstId: 1016 });

  it('gives each its own block of ids on its own tabs', () => {
    const my = rulesFor(mine, { firstId: mine.firstId, tabIds: mine.tabIds });
    const other = rulesFor(theirs, { firstId: theirs.firstId, tabIds: theirs.tabIds });
    assert.deepEqual(
      my.map(({ id }) => id),
      [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008],
    );
    assert.deepEqual(
      other.map(({ id }) => id),
      [1016, 1017, 1018, 1019, 1020, 1021, 1022, 1023, 1024],
    );
    for (const rule of my) assert.deepEqual(rule.condition.tabIds, [7]);
    for (const rule of other) assert.deepEqual(rule.condition.tabIds, [8]);
    assert.deepEqual(byId(other, 1016).condition.excludedRequestDomains, ['news.example.org']);
    assert.deepEqual(
      blockIds(1016),
      Array.from({ length: 16 }, (_, at) => 1016 + at),
    );
  });

  it("refuses to take one pairing's tab for another", () => {
    const both = [mine, theirs];
    const restored = tabPlan({ kind: 'restored', id: OTHER, tabId: 7, url: 'https://news.example.org/' }, both);
    assert.equal(restored.length, 1);
    assert.ok('refuse' in (restored[0] ?? {}));
    const opened = tabPlan({ kind: 'opened', sourceTabId: 8, tabId: 7, url: 'https://news.example.org/' }, both);
    assert.ok(opened.length === 1 && 'refuse' in (opened[0] ?? {}));
  });

  it('gives two Allows that reach the queue together the next free blocks after the stored ones', () => {
    const list = [
      { id: ID, agent: 'my-agent', until: AT_1045, sites: mine.sites },
      { id: 'A'.repeat(22), agent: 'a-agent', until: AT_1045, sites: [NEWS] },
      { id: 'B'.repeat(22), agent: 'b-agent', until: AT_1045, sites: [MAIL] },
    ];
    const steps = pairingsPlan([mine], list, NOW);
    const firstIds = steps.flatMap((step) => ('hold' in step ? [step.hold.firstId] : []));
    assert.deepEqual(firstIds, [1016, 1032]);
    // and one after the other through the queue
    const one = pairingsPlan([mine], list.slice(0, 2), NOW);
    const held = one.flatMap((step) => ('hold' in step ? [step.hold] : []));
    const two = pairingsPlan([mine, ...held], list, NOW);
    assert.deepEqual(
      two.flatMap((step) => ('hold' in step ? [step.hold.firstId] : [])),
      [1032],
    );
    assert.equal(nextFirstId([{ firstId: 1000 }, { firstId: 1032 }]), 1016, 'the lowest free block');
    // a pairing the relay no longer lists, whose tab did not close, keeps its block: a new one never takes its rules
    const lingering = pairingsPlan([mine], list.slice(1, 2), NOW);
    assert.ok(lingering.some((step) => 'closeTabs' in step && step.closeTabs === mine.id));
    assert.deepEqual(
      lingering.flatMap((step) => ('hold' in step ? [step.hold.firstId] : [])),
      [1016],
    );
  });

  it('keeps the rules on a tab Chrome replaced, under its new id', () => {
    assert.deepEqual(tabPlan({ kind: 'replaced', addedTabId: 11, removedTabId: 7 }, [mine, theirs]), [
      { setRules: { id: ID, tabIds: [11] } },
    ]);
  });
});

describe("which tabs are the pairing's (AT16)", () => {
  const start: TabGrant = { id: ID, agent: 'my-agent', sites: [{ host: 'crm.example.com', write: true }], tabIds: [7] };

  it('makes a new tab at about:blank, sets its rules, then sends it to its page, in that order', () => {
    assert.deepEqual(tabPlan({ kind: 'create', id: ID, url: 'https://crm.example.com/a' }, [start]), [
      { create: 'about:blank' },
      { setRules: { id: ID, tabIds: [7, NEW_TAB] } },
      { navigate: { tabId: NEW_TAB, url: 'https://crm.example.com/a' } },
    ]);
    assert.deepEqual(tabPlan({ kind: 'create', id: ID, url: 'about:blank' }, [start]), [
      { create: 'about:blank' },
      { setRules: { id: ID, tabIds: [7, NEW_TAB] } },
    ]);
  });

  it('refuses a new tab off the sites, or for a pairing it does not hold', () => {
    const off = tabPlan({ kind: 'create', id: ID, url: 'https://news.example.org/' }, [start]);
    assert.deepEqual(off, [
      {
        refuse:
          'tabrika: my-agent may not open news.example.org: its sites are crm.example.com; ask the person for a new ' +
          'pairing that names it',
      },
    ]);
    const unheld = tabPlan({ kind: 'create', id: OTHER, url: 'https://crm.example.com/' }, [start]);
    assert.ok(unheld.length === 1 && 'refuse' in (unheld[0] ?? {}));
  });

  it('takes a tab its page opens at once, and closes it and ends the pairing when it opens off the sites', () => {
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://crm.example.com/b' }, [start]), [
      { setRules: { id: ID, tabIds: [7, 9] } },
    ]);
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://news.example.org/' }, [start]), [
      { setRules: { id: ID, tabIds: [7, 9] } },
      { close: 9 },
      { pairEnd: { id: ID, why: 'a tab left its sites' } },
    ]);
    // the browser said no address yet (tabs.onCreated): rules now, and the address when webNavigation says it
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: '' }, [start]), [
      { setRules: { id: ID, tabIds: [7, 9] } },
    ]);
    const taken = { ...start, tabIds: [7, 9] };
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://news.example.org/' }, [taken]), [
      { close: 9 },
      { pairEnd: { id: ID, why: 'a tab left its sites' } },
    ]);
    assert.deepEqual(
      tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://crm.example.com/' }, [taken]),
      [],
    );
  });

  it("leaves alone a tab the person's own tab opens, and the browser's new-tab page", () => {
    assert.deepEqual(
      tabPlan({ kind: 'opened', sourceTabId: 3, tabId: 9, url: 'https://news.example.org/' }, [start]),
      [],
    );
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'chrome://newtab/' }, [start]), []);
  });

  it('drops a closed tab from the rules, and the pairing has no rule once its last tab closes', () => {
    const two = { ...start, tabIds: [7, 9] };
    assert.deepEqual(tabPlan({ kind: 'closed', tabId: 7 }, [two]), [{ setRules: { id: ID, tabIds: [9] } }]);
    const last = tabPlan({ kind: 'closed', tabId: 9 }, [{ ...start, tabIds: [9] }]);
    assert.deepEqual(last, [{ setRules: { id: ID, tabIds: [] } }]);
    assert.deepEqual(rulesFor(start, { firstId: 1000, tabIds: [] }), []);
    assert.deepEqual(tabPlan({ kind: 'closed', tabId: 5 }, [two]), [], "a tab of the person's");
  });

  it('takes a tab back after a restart only at about:blank or inside the sites, rules first', () => {
    const empty = { ...start, tabIds: [] };
    const off = tabPlan({ kind: 'restored', id: ID, tabId: 7, url: 'https://news.example.org/' }, [empty]);
    assert.ok(off.length === 1 && 'refuse' in (off[0] ?? {}));
    const blank = tabPlan({ kind: 'restored', id: ID, tabId: 7, url: 'about:blank' }, [empty]);
    assert.deepEqual(blank[0], { setRules: { id: ID, tabIds: [7] } });
    const inside = tabPlan({ kind: 'restored', id: ID, tabId: 7, url: 'https://app.crm.example.com/x' }, [empty]);
    assert.deepEqual(inside, [{ setRules: { id: ID, tabIds: [7] } }]);
  });

  it('reads a tab inside the sites label by label, and only about:blank, http: or https:', () => {
    const sites = [{ host: 'crm.example.com', write: false }];
    for (const url of [
      'about:blank',
      'https://crm.example.com/',
      'http://app.crm.example.com/x',
      'https://CRM.example.com./',
    ]) {
      assert.equal(inSites(sites, url), true, url);
    }
    for (const url of [
      'https://notcrm.example.com/',
      'https://crm.example.com@evil.example.org/',
      'data:text/html,x',
      'file:///etc/hosts',
      'javascript:1',
      'chrome-extension://abc/page/pair.html',
      'blob:https://crm.example.com/1',
      '',
    ]) {
      assert.equal(inSites(sites, url), false, url);
    }
  });
});

describe('the pairings the extension keeps', () => {
  it("follows the relay's list: an omitted pairing closes its tabs, then drops its rules; one with no sites gets none", () => {
    const held = grant();
    const list = [
      { id: 'N'.repeat(22), agent: 'old-agent', until: AT_1045 },
      { id: 'E'.repeat(22), agent: 'late-agent', until: AT_0800, sites: [NEWS] },
    ];
    assert.deepEqual(pairingsPlan([held], list, NOW), [{ closeTabs: ID }, { dropIfClosed: ID }]);
    const fresh = pairingsPlan([], [{ id: ID, agent: 'my-agent', until: AT_1045, sites: [MAIL, CRM] }], NOW);
    assert.deepEqual(fresh, [
      { hold: { id: ID, agent: 'my-agent', sites: [CRM, MAIL], until: AT_1045, firstId: 1000, tabIds: [] } },
      { alarm: { id: ID, when: Date.parse(AT_1045) } },
    ]);
  });

  it('reads them back from storage, each field checked', () => {
    const kept = grant();
    assert.deepEqual(heldGrantsIn([kept]), [kept]);
    assert.deepEqual(heldGrantsIn(undefined), []);
    assert.deepEqual(
      heldGrantsIn([
        { ...kept, sites: [] },
        { ...kept, sites: 'crm.example.com' },
        { ...kept, firstId: 1001 },
        { ...kept, firstId: 16 },
        { ...kept, sites: [null] },
        null,
        { ...kept, tabIds: [7, 'x', -1] },
        { ...kept, id: OTHER },
      ]),
      [{ ...kept, tabIds: [7] }],
      'one block and one id per pairing',
    );
  });
});

describe('a tab its rules could not take (S1)', () => {
  const start: TabGrant = { id: ID, agent: 'my-agent', sites: [CRM], tabIds: [7] };

  it('closes a replaced or restored tab whose rules failed, as an opened one, and says lost if it stays', () => {
    const replaced = { kind: 'replaced', addedTabId: 11, removedTabId: 7 } as const;
    assert.deepEqual(failedPlan(replaced, tabPlan(replaced, [start])), [{ close: 11, orLost: ID }]);
    const restored = { kind: 'restored', id: ID, tabId: 12, url: 'https://crm.example.com/' } as const;
    assert.deepEqual(failedPlan(restored, tabPlan(restored, [start])), [{ close: 12, orLost: ID }]);
    const opened = { kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://crm.example.com/b' } as const;
    assert.deepEqual(failedPlan(opened, openedPlan(opened, [start])), [{ close: 9, orLost: ID }]);
  });

  it("still ends a pairing whose tab left its sites, and does nothing for a closed tab's rules", () => {
    const off = { kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://news.example.org/' } as const;
    assert.deepEqual(failedPlan(off, tabPlan(off, [start])), [
      { close: 9, orLost: ID },
      { pairEnd: { id: ID, why: 'a tab left its sites' } },
    ]);
    const closed = { kind: 'closed', tabId: 7 } as const;
    assert.deepEqual(failedPlan(closed, tabPlan(closed, [start])), []);
  });
});

describe('a popup reaches its agent only once its rules hold (S5)', () => {
  const start: TabGrant = { id: ID, agent: 'my-agent', sites: [CRM], tabIds: [7] };

  it('gives the tab to the agent after its rules are set, never before', () => {
    const steps = openedPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: '' }, [start]);
    assert.deepEqual(steps, [{ setRules: { id: ID, tabIds: [7, 9] } }, { give: { tabId: 9, agent: 'my-agent' } }]);
    const inside = openedPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://crm.example.com/b' }, [start]);
    assert.deepEqual(inside.at(-1), { give: { tabId: 9, agent: 'my-agent' } });
  });

  it('gives no tab that closes, one already given, or one a tab of the person opened', () => {
    const off = openedPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://news.example.org/' }, [start]);
    assert.ok(!off.some((step) => 'give' in step));
    const taken = { ...start, tabIds: [7, 9] };
    assert.deepEqual(
      openedPlan({ kind: 'opened', sourceTabId: 7, tabId: 9, url: 'https://crm.example.com/' }, [taken]),
      [],
    );
    assert.deepEqual(
      openedPlan({ kind: 'opened', sourceTabId: 3, tabId: 9, url: 'https://crm.example.com/' }, [start]),
      [],
    );
  });
});

describe("the agents' tabs after a reload or a restart (S2, S6)", () => {
  const held = grant({ sites: [CRM], tabIds: [] });

  it('forgets the tab ids kept with the pairings after a browser restart or an extension reload', () => {
    const kept = grant();
    assert.deepEqual(grantsAtStart([kept], true), [kept]);
    assert.deepEqual(grantsAtStart([kept], false), [{ ...kept, tabIds: [] }]);
    assert.deepEqual(grantsAtStart(undefined, false), []);
  });

  it("takes an agent's tab back under its pairing's rules, inside the sites or at about:blank", () => {
    const plan = restorePlan([held], { tabId: 7, agent: 'my-agent', url: 'https://app.crm.example.com/x' }, NOW);
    assert.deepEqual(plan?.steps, [{ setRules: { id: ID, tabIds: [7] } }]);
    assert.deepEqual(plan?.event, { kind: 'restored', id: ID, tabId: 7, url: 'https://app.crm.example.com/x' });
    const blank = restorePlan([held], { tabId: 7, agent: 'my-agent', url: 'about:blank' }, NOW);
    assert.deepEqual(blank?.steps, [{ setRules: { id: ID, tabIds: [7] } }]);
  });

  it('closes an agent tab outside the sites, and says the pairing lost if it stays open', () => {
    const plan = restorePlan([held], { tabId: 7, agent: 'my-agent', url: 'https://news.example.org/' }, NOW);
    assert.deepEqual(plan?.steps, [{ close: 7, orLost: ID }]);
  });

  it("leaves a tab its pairing carries, another agent's, and one of an expired pairing", () => {
    assert.equal(
      restorePlan([grant({ tabIds: [7] })], { tabId: 7, agent: 'my-agent', url: 'about:blank' }, NOW),
      undefined,
    );
    assert.equal(restorePlan([held], { tabId: 7, agent: 'other-agent', url: 'about:blank' }, NOW), undefined);
    const ended = grant({ until: AT_0800, tabIds: [] });
    assert.equal(restorePlan([ended], { tabId: 7, agent: 'my-agent', url: 'about:blank' }, NOW), undefined);
  });

  it("counts an agent's tab the rules miss among its pairing's open tabs, so it is a gap", () => {
    const mine = grant({ tabIds: [7] });
    const theirs = grant({ id: OTHER, agent: 'other-agent', sites: [NEWS], firstId: 1016, tabIds: [8] });
    const open = openTabsOf(
      [mine, theirs],
      [{ tabId: 7 }, { tabId: 8, agent: 'other-agent' }, { tabId: 9, agent: 'my-agent' }, { tabId: 3 }],
      NOW,
    );
    assert.deepEqual(open, { [ID]: [7, 9], [OTHER]: [8] });
    const steps = connectPlan([mine], rulesFor(mine, { firstId: 1000, tabIds: [7] }), open, true);
    assert.deepEqual(steps[0], { setRules: { id: ID, tabIds: [7, 9] } });
  });

  it("names an agent scoped by the relay's list or by a pairing held", () => {
    const list = [
      { id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM] },
      { id: OTHER, agent: 'old-agent', until: AT_1045 },
    ];
    assert.equal(isScoped('my-agent', list, []), true);
    assert.equal(isScoped('old-agent', list, []), false);
    assert.equal(isScoped('late-agent', [], [{ agent: 'late-agent' }]), true);
    assert.equal(isScoped('claude-1', list, [{ agent: 'late-agent' }]), false);
  });
});
