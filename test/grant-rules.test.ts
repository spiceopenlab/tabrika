import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALL_TYPES,
  ASK_AGAIN_MS,
  ASK_MS,
  accessLostPlan,
  alarmPlan,
  BLOCKED,
  type BlockedRequest,
  blockIds,
  closePlan,
  connectPlan,
  type FirstWriteStep,
  failedPlan,
  firstWritePlan,
  firstWriteText,
  type GrantStep,
  grantsAtStart,
  type HeldGrant,
  heldEvent,
  heldGrantsIn,
  heldPlan,
  inSites,
  isScoped,
  LOCAL_ADDRESSES,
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
  writeAllowPlan,
  writeAskOpen,
  writeAsksStartPlan,
  writeCardAddress,
  writeCardOf,
  writeCardState,
  writeNoticeId,
  writeNoticeOf,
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
  writeAllowed: [],
  writeAsks: [],
  ...over,
});

const byId = (rules: readonly Rule[], id: number): Rule => {
  const rule = rules.find((each) => each.id === id);
  assert.ok(rule, `rule ${id}`);
  return rule;
};

describe("the rules of a pairing's tabs (AT9)", () => {
  // crm.example.com's first change allowed (0.13.0): it takes Write's rules
  const rules = rulesFor(grant(), { firstId: 1000, tabIds: [7, 9], writeAllowed: ['crm.example.com'] });
  const sites = ['crm.example.com', 'mail.example.com'];

  it('builds 1000 to 1011 but 1008 as the Scope lists them, each on the open tabs alone', () => {
    assert.deepEqual(
      rules.map(({ id }) => id),
      [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1009, 1010, 1011],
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
    const local = [1007, 1009, 1010, 1011].map((id) => byId(rules, id));
    for (const [at, rule] of local.entries()) {
      assert.deepEqual(rule.action, { type: 'block' });
      assert.equal(rule.condition.resourceTypes.length, 15);
      assert.equal(rule.condition.regexFilter, LOCAL_ADDRESSES[at]);
    }
    // a URL is blocked when any one of the four rules matches it
    const patterns = LOCAL_ADDRESSES.map((pattern) => new RegExp(pattern));
    const matches = { test: (url: string): boolean => patterns.some((pattern) => pattern.test(url)) };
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
    // Chrome reads them as RE2: no lookaround and no backreference.
    for (const pattern of LOCAL_ADDRESSES) assert.doesNotMatch(pattern, /\(\?[=!<]|\\[1-9]/);
  });

  it('keeps each local address regex short, as Chrome refuses one that compiles past its memory limit', () => {
    // One pattern of 400 characters was refused (memoryLimitExceeded) and four of up to 214 pass isRegexSupported in
    // Chromium: a browser check, run by hand; the size that passed is held here.
    assert.equal(LOCAL_ADDRESSES.length, 4);
    for (const pattern of LOCAL_ADDRESSES) assert.ok(pattern.length <= 240, `${pattern.length} characters`);
  });

  it('blocks no download: 1008 is left unused, so no other rule moves (AT8)', () => {
    assert.equal(
      rules.find(({ id }) => id === 1008),
      undefined,
    );
    assert.ok(blockIds(1000).includes(1008), "still within the pairing's block, which a change of its rules removes");
    for (const rule of rules) {
      assert.ok(!JSON.stringify(rule.condition).includes('content-disposition'), `rule ${rule.id} reads no answer`);
    }
  });

  it('has no 1003 to 1006 with no Read site, and no rule with no open tab', () => {
    const writeOnly = rulesFor(grant({ sites: [CRM] }), { firstId: 1000, tabIds: [7], writeAllowed: [CRM.host] });
    assert.deepEqual(
      writeOnly.map(({ id }) => id),
      [1000, 1001, 1002, 1007, 1009, 1010, 1011],
    );
    assert.deepEqual(rulesFor(grant(), { firstId: 1000, tabIds: [] }), []);
  });
});

describe("the local addresses a pairing names, and the relay's own port (AT20)", () => {
  const PORT = 4321;
  const read = (...hosts: string[]) => hosts.map((host) => ({ host, write: false }));
  const LOCAL = ['192.168.1.10', '[fd00::1]', 'localhost', 'nas', 'nas.local', 'printer.lan', 'router.home.arpa'];
  const rulesOf = (sites: HeldGrant['sites']) => rulesFor(grant({ sites, port: PORT }), { firstId: 1000, tabIds: [7] });
  /** Whether a rule's own condition takes an address: its regex, and its domains as Chrome reads them (as suffixes, an
   * IP address as a whole). */
  const takes = ({ condition }: Rule, url: string): boolean => {
    const hostname = new URL(url).hostname.replace(/\.$/, '');
    const on = (domains: string[]) => domains.some((each) => hostname === each || hostname.endsWith(`.${each}`));
    if (condition.regexFilter !== undefined && !new RegExp(condition.regexFilter).test(url)) return false;
    if (condition.requestDomains !== undefined && !on(condition.requestDomains)) return false;
    return condition.excludedRequestDomains === undefined || !on(condition.excludedRequestDomains);
  };
  /** Whether a page load of this address is blocked. */
  const blocked = (rules: readonly Rule[], url: string): boolean =>
    rules.some(
      (rule) =>
        rule.action.type === 'block' &&
        rule.condition.excludedRequestMethods === undefined &&
        rule.condition.resourceTypes.includes('main_frame') &&
        takes(rule, url),
    );

  it('opens each local address the person kept on the four local rules, and leaves every other one closed', () => {
    const rules = rulesOf([...read(...LOCAL), CRM]);
    for (const id of [1007, 1009, 1010, 1011]) {
      assert.deepEqual(byId(rules, id).condition.excludedRequestDomains, [...LOCAL].sort(), `rule ${id}`);
    }
    for (const host of [...LOCAL, 'x.nas.local', 'app.localhost', 'crm.example.com']) {
      assert.equal(blocked(rules, `http://${host}:8080/`), false, host);
    }
    for (const host of ['192.168.1.11', '[fd00::2]', '127.0.0.1', 'nas2', 'x.nas', 'router2.home.arpa', '[::1]']) {
      assert.equal(blocked(rules, `http://${host}:8080/`), true, host);
    }
  });

  it('leaves the local rules of a pairing with no local site as they were, a public address included', () => {
    for (const sites of [[CRM, MAIL], read('8.8.8.8', 'crm.example.com')]) {
      const rules = rulesOf(sites);
      for (const id of [1007, 1009, 1010, 1011]) {
        assert.deepEqual(Object.keys(byId(rules, id).condition), ['tabIds', 'resourceTypes', 'regexFilter']);
      }
      assert.deepEqual(
        rules.map(({ id }) => id).filter((id) => id > 1011),
        [1012],
      );
    }
  });

  it("blocks the relay's own port over every other rule, whatever the host, its own sites included", () => {
    const own = byId(rulesOf([...read(...LOCAL), CRM]), 1012);
    assert.equal(own.priority, 3);
    assert.deepEqual(own.action, { type: 'block' });
    assert.deepEqual([...own.condition.resourceTypes].sort(), [...ALL_TYPES].sort());
    for (const url of [
      'http://localhost:4321/',
      'http://127.0.0.1:4321/pair/x',
      'https://crm.example.com:4321',
      'ws://user@nas.local:4321/?q',
      'http://[fd00::1]:4321/',
    ]) {
      assert.equal(takes(own, url), true, url);
    }
    for (const url of [
      'http://localhost:43210/',
      'http://localhost:3000/',
      'http://localhost/:4321/',
      'http://localhost/?to=http://localhost:4321/',
      'http://[fd00::4321]/',
    ]) {
      assert.equal(takes(own, url), false, url);
    }
  });

  it('holds a name with no dot exactly: 1013 blocks the names under it', () => {
    const rules = rulesOf(read('nas', 'localhost', 'nas.local', '192.168.1.10'));
    const under = byId(rules, 1013);
    assert.deepEqual(under.condition.requestDomains, ['nas']);
    assert.equal(under.priority, 2);
    for (const url of ['http://x.nas/', 'https://a.b.nas.:8080/x']) assert.equal(takes(under, url), true, url);
    for (const url of ['http://nas/', 'http://nas./x.y', 'http://nas:8080/a.b', 'http://nas/?x.nas']) {
      assert.equal(takes(under, url), false, url);
    }
    assert.ok(!rulesOf(read('localhost', 'nas.local')).some(({ id }) => id === 1013), 'only with such a name');
    for (const pattern of [under.condition.regexFilter, byId(rules, 1012).condition.regexFilter]) {
      assert.doesNotMatch(String(pattern), /\(\?[=!<]|\\[1-9]/, 'RE2 takes it');
      assert.ok(String(pattern).length <= 240);
    }
  });

  it("opens no local address before the relay's port is known, then sets the rules again before it says it held", () => {
    const sites = read('localhost');
    const old = grant({ sites, tabIds: [7] });
    const before = rulesFor(old, { firstId: 1000, tabIds: [7] });
    assert.equal(blocked(before, 'http://localhost:3000/'), true, 'closed');
    assert.ok(!before.some(({ id }) => id === 1012));
    const list = [{ id: ID, agent: 'my-agent', until: AT_1045, sites }];
    const held = { ...old, port: PORT };
    assert.deepEqual(pairingsPlan([old], list, NOW, PORT), [{ hold: held }]);
    assert.deepEqual(pairingsPlan([held], list, NOW, PORT), [], 'kept already');
    assert.deepEqual(connectPlan([held], before, { [ID]: [7] }, true, { said: { [ID]: 'held' } }), [
      { setRules: { id: ID, tabIds: [7] } },
      { grantHeld: ID },
    ]);
    const after = rulesFor(held, { firstId: 1000, tabIds: [7] });
    assert.equal(blocked(after, 'http://localhost:3000/'), false);
    assert.equal(blocked(after, `http://localhost:${PORT}/`), true);
    const [fresh] = pairingsPlan([], list, NOW, PORT);
    assert.ok(fresh !== undefined && 'hold' in fresh);
    assert.equal(fresh.hold.port, PORT);
  });

  it('keeps a pairing with an IPv6 address in storage, its port checked, and names its first-change card', () => {
    const kept = grant({ sites: read(...LOCAL), port: PORT, tabIds: [] });
    assert.deepEqual(heldGrantsIn([kept]), [kept]);
    for (const port of [0, 70_000, 1.5, '4321']) {
      assert.equal(heldGrantsIn([{ ...kept, port }])[0]?.port, undefined, String(port));
    }
    for (const host of ['[fd00::1', 'fd00::1', '[nas]', 'nas/x', '']) {
      assert.deepEqual(heldGrantsIn([{ ...kept, sites: read(host) }]), [], host);
    }
    const page = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/page/pair.html';
    for (const site of LOCAL) {
      assert.deepEqual(writeCardOf(writeCardAddress(page, ID, site), page), { id: ID, site }, site);
      assert.deepEqual(writeNoticeOf(writeNoticeId(ID, site)), { id: ID, site }, site);
    }
  });

  it('keeps the device whose Allow this profile took with its pairing, and drops one that is none, not the pairing', () => {
    const device = { hub: 'A'.repeat(22), credential: 'c'.repeat(27) };
    const list = [{ id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM] }];
    const start = (named: object, allowedBy?: Parameters<typeof pairingsPlan>[5]): HeldGrant => {
      const [step] = pairingsPlan([], [{ ...list[0], ...named } as (typeof list)[0]], NOW, PORT, undefined, allowedBy);
      assert.ok(step !== undefined && 'hold' in step);
      return step.hold;
    };
    const lie = { device: { credential: device.credential, name: 'iPhone' } };
    assert.ok(!('device' in start(lie)), 'the word of the list is kept nowhere');
    assert.ok(!('device' in start(lie, (link) => (link === OTHER ? device : undefined))));
    const taken = { ...device, link: ID };
    const held = start({}, (link) => (link === ID ? taken : undefined));
    assert.deepEqual(held.device, device);
    const stored = JSON.parse(JSON.stringify([held])) as unknown[];
    assert.deepEqual(grantsAtStart(stored, true), [held]);
    assert.deepEqual(grantsAtStart(stored, false)[0]?.device, device, 'over a browser restart too');
    const { device: _, ...alone } = held;
    for (const bad of [
      null,
      'iPhone',
      [],
      { hub: device.hub },
      { ...device, hub: 'a b' },
      { ...device, credential: 'x' },
    ])
      assert.deepEqual(heldGrantsIn([{ ...held, device: bad }]), [alone], JSON.stringify(bad));
    // a pairing held already takes no device from a later list
    assert.deepEqual(
      pairingsPlan([alone], list, NOW, PORT, undefined, () => device),
      [],
    );
  });

  it("takes a tab on a kept address as the pairing's, exactly, and closes one on the relay's own port", () => {
    const sites = read('192.168.1.10', '[fd00::1]', 'nas', 'localhost');
    for (const [url, on] of [
      ['http://192.168.1.10:8080/x', true],
      ['http://192.168.1.11/', false],
      ['http://[fd00::1]/', true],
      ['http://[fd00::2]/', false],
      ['http://nas/', true],
      ['http://x.nas/', false],
      ['http://app.localhost/', true],
    ] as const) {
      assert.equal(inSites(sites, url), on, url);
    }
    const held = grant({ sites, port: PORT });
    const url = `http://localhost:${PORT}/pair/x`;
    assert.deepEqual(tabPlan({ kind: 'opened', sourceTabId: 7, tabId: 12, url }, [held]), [
      { setRules: { id: ID, tabIds: [7, 9, 12] } },
      { close: 12 },
      { pairEnd: { id: ID, why: 'a tab left its sites' } },
    ]);
    assert.ok('refuse' in (tabPlan({ kind: 'create', id: ID, url }, [held])[0] ?? {}));
    assert.ok('refuse' in (tabPlan({ kind: 'restored', id: ID, tabId: 12, url }, [held])[0] ?? {}));
  });

  it('asks about the first change on a local Write site by its address', () => {
    const writes = grant({ sites: [{ host: '192.168.1.10', write: true }], port: PORT });
    const change = (url: string): BlockedRequest => ({
      tabId: 7,
      method: 'POST',
      url,
      initiator: 'http://192.168.1.10:8080',
      error: BLOCKED,
    });
    const steps = firstWritePlan(writes, change('http://192.168.1.10:8080/save'), NOW);
    assert.deepEqual(steps.at(-1), { ask: { site: '192.168.1.10', text: firstWriteText('my-agent', '192.168.1.10') } });
    assert.deepEqual(firstWritePlan(writes, change('http://192.168.1.11:8080/save'), NOW), []);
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

  it('removes 1008 an older version left on a live pairing, and no other of its rules (AT8)', () => {
    const old = { id: 1008, condition: { tabIds: [7, 9], resourceTypes: ['main_frame', 'sub_frame'] } };
    const theirs = grant({ id: OTHER, agent: 'other-agent', firstId: 1016 });
    const readBack = [...complete, old, { ...old, id: 1024 }];
    assert.deepEqual(connectPlan([held, theirs], readBack, { [ID]: [7, 9], [OTHER]: [] }, true), [
      { removeRules: [1008, 1024] },
      { grantHeld: ID },
      { grantHeld: OTHER },
    ]);
    assert.deepEqual(connectPlan([held], complete, { [ID]: [7, 9] }, true), [{ grantHeld: ID }], 'none to remove');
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
    const my = rulesFor(mine, { firstId: mine.firstId, tabIds: mine.tabIds, writeAllowed: mine.writeAllowed });
    const other = rulesFor(theirs, { firstId: theirs.firstId, tabIds: theirs.tabIds, writeAllowed: [] });
    assert.deepEqual(
      my.map(({ id }) => id),
      [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1009, 1010, 1011],
    );
    assert.deepEqual(
      other.map(({ id }) => id),
      [1016, 1017, 1018, 1019, 1020, 1021, 1022, 1023, 1025, 1026, 1027],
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
    // at a blank page already, whatever its form: the extension sends no tab to one (blank.ts)
    for (const url of ['about:blank', 'about:blank#top'])
      assert.deepEqual(tabPlan({ kind: 'create', id: ID, url }, [start]), [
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
      'about:blank#top',
      'about:blank?x',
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
      'about:srcdoc',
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
      {
        hold: {
          id: ID,
          agent: 'my-agent',
          sites: [CRM, MAIL],
          until: AT_1045,
          firstId: 1000,
          tabIds: [],
          writeAllowed: [],
          writeAsks: [],
        },
      },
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
    // nor the relay's port, which may have changed: no local address opens until the relay says it
    assert.deepEqual(grantsAtStart([{ ...kept, port: 8456 }], true), [{ ...kept, port: 8456 }]);
    assert.deepEqual(grantsAtStart([{ ...kept, port: 8456 }], false), [{ ...kept, tabIds: [] }]);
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

describe('the first change on each Write site (AT11)', () => {
  /** crm.example.com Write, its first change not allowed yet, on tab 7. */
  const held = grant({ sites: [CRM, MAIL], tabIds: [7], firstId: 1000 });
  const post: BlockedRequest = {
    tabId: 7,
    method: 'POST',
    url: 'https://crm.example.com/x',
    initiator: 'https://crm.example.com',
    error: BLOCKED,
  };
  const TEXT = 'my-agent wants to change things on crm.example.com (save, edit, delete). Until now it could only look.';
  /** The pairing as the plan's `hold` step keeps it. */
  const heldBy = (steps: readonly FirstWriteStep[]): HeldGrant => {
    const step = steps.find((each): each is { hold: HeldGrant } => 'hold' in each);
    assert.ok(step, 'a hold step');
    return step.hold;
  };
  const asked = heldBy(firstWritePlan(held, post, NOW));

  it("starts a Write site with the Read rules: 1003, 1004 and the Read sites' socket rules list it", () => {
    const rules = rulesFor(held, { firstId: 1000, tabIds: [7], writeAllowed: held.writeAllowed });
    const both = ['crm.example.com', 'mail.example.com'];
    assert.deepEqual(byId(rules, 1003).condition.requestDomains, both);
    assert.deepEqual(byId(rules, 1004).condition.initiatorDomains, both);
    assert.deepEqual(byId(rules, 1005).condition.requestDomains, both);
    assert.deepEqual(byId(rules, 1006).condition.initiatorDomains, both);
    assert.deepEqual(rulesFor(held, { firstId: 1000, tabIds: [7] }), rules, 'none allowed when none is given');
    const writeOnly = rulesFor(grant({ sites: [CRM] }), { firstId: 1000, tabIds: [7] });
    assert.deepEqual(
      writeOnly.map(({ id }) => id),
      [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1009, 1010, 1011],
      "the pairing's block, as in 0.11.0 but 1008 (0.14.0)",
    );
  });

  it("starts a site Read whatever the relay's list says: only the person's tick on it, in this profile, counts", () => {
    const item = { id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM, MAIL] };
    const heldOf = (list: Parameters<typeof pairingsPlan>[1], ticked?: Parameters<typeof pairingsPlan>[4]) =>
      pairingsPlan([], list, NOW, 8456, ticked).flatMap((step) => ('hold' in step ? [step.hold.writeAllowed] : []));
    const lying = { ...item, writeAllowed: ['crm.example.com'], writeNow: ['crm.example.com'] };
    assert.deepEqual(heldOf([lying]), [[]], "the relay's word lifts nothing");
    assert.deepEqual(
      heldOf([item], () => ['mail.example.com', 'evil.example.com']),
      [[]],
      'a Read site, one not asked',
    );
    assert.deepEqual(
      heldOf([{ ...item, sites: [{ ...CRM, write: false }, MAIL] }], () => ['crm.example.com']),
      [[]],
    );
    assert.deepEqual(
      heldOf([item], (link) => (link === OTHER ? ['crm.example.com'] : [])),
      [[]],
      "another link's tick",
    );
    // a pairing held already takes nothing from a later tick
    const steps = pairingsPlan([held], [item], NOW, undefined, () => ['crm.example.com']);
    assert.deepEqual(steps, []);
  });

  it('takes changes from the start on a site ticked in the Allow, and asks nothing there (AT3)', () => {
    const list = [{ id: ID, agent: 'my-agent', until: AT_1045, sites: [CRM, MAIL] }];
    const start = (ticks: string[]): HeldGrant => {
      const step = pairingsPlan([], list, NOW, undefined, () => ticks).find((each) => 'hold' in each);
      assert.ok(step !== undefined && 'hold' in step);
      return { ...step.hold, tabIds: [7] };
    };
    const ticked = start(['crm.example.com']);
    assert.deepEqual(ticked.writeAllowed, ['crm.example.com']);
    assert.deepEqual(firstWritePlan(ticked, post, NOW), [], 'no first-change ask');
    const rules = rulesFor(ticked, { firstId: 1000, tabIds: [7], writeAllowed: ticked.writeAllowed });
    assert.deepEqual(byId(rules, 1003).condition.requestDomains, ['mail.example.com'], 'the Read rules leave it out');
    const plain = start([]);
    assert.deepEqual(plain.writeAllowed, []);
    assert.deepEqual(firstWritePlan(plain, post, NOW).at(-1), { ask: { site: 'crm.example.com', text: TEXT } });
  });

  it("asks once, with a notification naming the agent, when the Read rules block a change from the site's own page", () => {
    const steps = firstWritePlan(held, post, NOW);
    assert.deepEqual(steps, [
      { hold: { ...held, writeAsks: [{ site: 'crm.example.com', at: NOW }] } },
      { ask: { site: 'crm.example.com', text: TEXT } },
    ]);
    assert.equal(firstWriteText('my-agent', 'crm.example.com'), TEXT);
    assert.equal(writeAskOpen(asked, 'crm.example.com'), true);
    assert.deepEqual(firstWritePlan(asked, post, NOW + 1_000), [], 'a second blocked request while asked asks nothing');
    assert.deepEqual(firstWritePlan(asked, { ...post, method: 'PUT', url: 'https://app.crm.example.com/y' }, NOW), []);
    // a subdomain of the site, from a page of the site, asks for the site
    const sub = firstWritePlan(held, { ...post, url: 'https://api.crm.example.com/z' }, NOW);
    assert.deepEqual(sub.at(-1), { ask: { site: 'crm.example.com', text: TEXT } });
  });

  it('lifts the Read rules on the site for the rest of the pairing on Allow, tells the agent, and asks no more', () => {
    const steps = firstWritePlan(asked, { site: 'crm.example.com', answer: 'allow' }, NOW + 60_000);
    const allowed = heldBy(steps);
    assert.deepEqual(allowed.writeAllowed, ['crm.example.com']);
    assert.deepEqual(allowed.writeAsks, []);
    assert.deepEqual(steps.slice(1), [
      { setRules: { id: ID, tabIds: [7] } },
      { notify: { event: 'Tabrika.firstWriteAllowed', site: 'crm.example.com' } },
    ]);
    const rules = rulesFor(allowed, { firstId: 1000, tabIds: [7], writeAllowed: allowed.writeAllowed });
    for (const id of [1003, 1004, 1005, 1006]) {
      const condition = byId(rules, id).condition;
      const named = [...(condition.requestDomains ?? []), ...(condition.initiatorDomains ?? [])];
      assert.deepEqual(named, ['mail.example.com'], `rule ${id} no longer lists crm.example.com`);
    }
    assert.ok(rulesHold(allowed, rules, [7]));
    assert.equal(rulesHold(asked, rules, [7]), false, 'the rules read back follow writeAllowed');
    assert.deepEqual(firstWritePlan(allowed, post, NOW + 120_000), [], 'a second blocked request asks nothing');
    assert.deepEqual(firstWritePlan(allowed, { site: 'crm.example.com', answer: 'allow' }, NOW), []);
  });

  it('keeps the Read rules on Refuse, tells the agent, and never asks again in the pairing', () => {
    const steps = firstWritePlan(asked, { site: 'crm.example.com', answer: 'refuse' }, NOW + 60_000);
    const refused = heldBy(steps);
    assert.deepEqual(refused.writeAllowed, []);
    assert.ok(!steps.some((step) => 'setRules' in step), 'the rules stay');
    assert.deepEqual(steps.at(-1), {
      notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'refused' },
    });
    assert.deepEqual(firstWritePlan(refused, post, NOW + 60 * 60_000), []);
    assert.deepEqual(firstWritePlan(refused, { site: 'crm.example.com', answer: 'allow' }, NOW + 70_000), []);
  });

  it('tells the agent after 5 minutes with no answer, and asks again at a blocked request 10 minutes later', () => {
    assert.deepEqual(firstWritePlan(asked, { site: 'crm.example.com', answer: 'no answer' }, NOW + ASK_MS - 1), []);
    const steps = firstWritePlan(asked, { site: 'crm.example.com', answer: 'no answer' }, NOW + ASK_MS);
    const silent = heldBy(steps);
    assert.deepEqual(steps.at(-1), {
      notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'no answer' },
    });
    assert.equal(writeAskOpen(silent, 'crm.example.com'), false);
    assert.deepEqual(firstWritePlan(silent, { site: 'crm.example.com', answer: 'allow' }, NOW + ASK_MS + 1), []);
    assert.deepEqual(firstWritePlan(silent, post, NOW + ASK_MS + 60_000), [], 'at most once in 10 minutes');
    const again = firstWritePlan(silent, post, NOW + ASK_MS + 10 * 60_000);
    assert.deepEqual(again.at(-1), { ask: { site: 'crm.example.com', text: TEXT } });
    assert.deepEqual(heldBy(again).writeAsks, [{ site: 'crm.example.com', at: NOW + ASK_MS + 10 * 60_000 }]);
    assert.equal(ASK_AGAIN_MS, 10 * 60_000);
  });

  it('ends an ask whose wait was lost as no answer at the next blocked request, and asks again once 10 minutes passed', () => {
    assert.deepEqual(firstWritePlan(asked, post, NOW + ASK_MS + 1_000), [
      { hold: { ...asked, writeAsks: [{ site: 'crm.example.com', at: NOW, answer: 'no answer' }] } },
      { notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'no answer' } },
    ]);
    assert.deepEqual(firstWritePlan(asked, post, NOW + ASK_AGAIN_MS), [
      { hold: { ...asked, writeAsks: [{ site: 'crm.example.com', at: NOW + ASK_AGAIN_MS }] } },
      { notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'no answer' } },
      { ask: { site: 'crm.example.com', text: TEXT } },
    ]);
  });

  it("asks nothing for a GET, a change a Read site's or another site's page started, a tab of the person's, or a Read site", () => {
    for (const [request, why] of [
      [{ ...post, method: 'GET' }, 'a GET'],
      [{ ...post, method: 'head' }, 'a HEAD'],
      [{ ...post, method: 'OPTIONS' }, 'an OPTIONS, which Read takes'],
      [{ ...post, initiator: 'https://news.example.org' }, 'the page of a site outside the pairing'],
      [{ ...post, initiator: 'https://mail.example.com' }, "a Read site's page, whose rules block it anyway"],
      [{ ...post, initiator: 'https://app.mail.example.com' }, 'a page under a Read site'],
      [{ ...post, initiator: undefined }, 'no page started it'],
      [{ ...post, initiator: 'null' }, 'an opaque origin'],
      [{ ...post, initiator: 'chrome-extension://abcdefghijklmnop' }, 'not an http or https page'],
      [{ ...post, initiator: 'file:///Users/someone/page.html' }, 'a file page'],
      [{ ...post, tabId: 3 }, "a tab of the person's"],
      [{ ...post, tabId: -1 }, 'no tab'],
      [{ ...post, error: 'net::ERR_CONNECTION_REFUSED' }, 'not blocked'],
      [{ ...post, url: 'https://mail.example.com/send', initiator: 'https://mail.example.com' }, 'a Read site'],
      [{ ...post, url: 'https://news.example.org/x' }, 'off the sites'],
    ] as const) {
      assert.deepEqual(firstWritePlan(held, request, NOW), [], why);
    }
    // a Write site under a Read site: the Read site's rules block it whatever is allowed, so no Allow is offered
    const nested = grant({ sites: [{ host: 'app.mail.example.com', write: true }, MAIL], tabIds: [7] });
    const under = { ...post, url: 'https://app.mail.example.com/x', initiator: 'https://app.mail.example.com' };
    assert.deepEqual(firstWritePlan(nested, under, NOW), []);
    // a pairing past its end
    assert.deepEqual(firstWritePlan(grant({ until: AT_0800, tabIds: [7] }), post, NOW), []);
  });

  it('asks for the most specific Write site first, then for the one over it that still blocks', () => {
    const outer = { host: 'example.com', write: true };
    const both = grant({ sites: [CRM, outer], tabIds: [7] });
    assert.deepEqual(firstWritePlan(both, post, NOW).at(-1), {
      ask: { site: 'crm.example.com', text: TEXT },
    });
    const crmAllowed = { ...both, writeAllowed: ['crm.example.com'] };
    assert.deepEqual(firstWritePlan(crmAllowed, post, NOW).at(-1), {
      ask: { site: 'example.com', text: firstWriteText('my-agent', 'example.com') },
    });
  });

  it("asks about a Write site written from another Write site's page of the pairing, naming the site written", () => {
    const APP = { host: 'app.example.com', write: true };
    const API = { host: 'api.example.com', write: true };
    const two = grant({ sites: [API, APP], tabIds: [7] });
    const save = { ...post, url: 'https://api.example.com/v1/items', initiator: 'https://app.example.com' };
    const apiText = firstWriteText('my-agent', 'api.example.com');
    const steps = firstWritePlan(two, save, NOW);
    assert.deepEqual(steps, [
      { hold: { ...two, writeAsks: [{ site: 'api.example.com', at: NOW }] } },
      { ask: { site: 'api.example.com', text: apiText } },
    ]);
    // the page's own site allowed already: the same save asks about the API alone
    assert.deepEqual(firstWritePlan({ ...two, writeAllowed: ['app.example.com'] }, save, NOW).at(-1), {
      ask: { site: 'api.example.com', text: apiText },
    });
    // the API allowed: the page's own site, still Read (its rules block what its pages start), is asked about next
    const apiAllowed = heldBy(firstWritePlan(heldBy(steps), { site: 'api.example.com', answer: 'allow' }, NOW + 1_000));
    assert.deepEqual(firstWritePlan(apiAllowed, save, NOW + 2_000).at(-1), {
      ask: { site: 'app.example.com', text: firstWriteText('my-agent', 'app.example.com') },
    });
    const both = { ...two, writeAllowed: ['api.example.com', 'app.example.com'] };
    assert.deepEqual(firstWritePlan(both, save, NOW), [], 'nothing left to allow');
    // a Read site of the pairing writing to a Write site, or a save to a site outside the pairing, asks nothing
    const withRead = grant({ sites: [API, APP, MAIL], tabIds: [7] });
    assert.deepEqual(firstWritePlan(withRead, { ...save, initiator: 'https://mail.example.com' }, NOW), []);
    assert.deepEqual(firstWritePlan(two, { ...save, url: 'https://news.example.org/x' }, NOW), []);
    assert.deepEqual(firstWritePlan(withRead, { ...save, url: 'https://mail.example.com/send' }, NOW), []);
  });

  it('says the Write sites allowed with each grantHeld, so an Allow lost while the link was down reaches the relay', () => {
    const allowed = heldBy(firstWritePlan(asked, { site: 'crm.example.com', answer: 'allow' }, NOW + 60_000));
    assert.deepEqual(heldEvent(allowed), { event: 'grantHeld', id: ID, writeAllowed: ['crm.example.com'] });
    assert.deepEqual(heldEvent(held), { event: 'grantHeld', id: ID, writeAllowed: [] });
    // a new connection has heard nothing: grantHeld goes again, with them, for each live pairing
    const rules = rulesFor(allowed, { firstId: 1000, tabIds: [7], writeAllowed: allowed.writeAllowed });
    const again = connectPlan([allowed], rules, { [ID]: [7] }, true, { now: NOW + 120_000, said: {} });
    assert.deepEqual(again, [{ grantHeld: ID }]);
    const minute = connectPlan([allowed], rules, { [ID]: [7] }, true, { now: NOW + 180_000, said: { [ID]: 'held' } });
    assert.deepEqual(minute, [], 'the minute check says nothing the connection heard');
  });

  it('ends an open ask past its 5 minutes as no answer when the worker starts, else waits again for the time left', () => {
    assert.deepEqual(writeAsksStartPlan(asked, NOW + 60_000), [
      { wait: { site: 'crm.example.com', when: NOW + ASK_MS } },
    ]);
    const steps = writeAsksStartPlan(asked, NOW + ASK_MS);
    assert.deepEqual(steps, [
      { hold: { ...asked, writeAsks: [{ site: 'crm.example.com', at: NOW, answer: 'no answer' }] } },
      { notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'no answer' } },
    ]);
    assert.equal(writeAskOpen(heldBy(steps), 'crm.example.com'), false);
    // an ended ask, no ask, or a pairing past its end: nothing
    assert.deepEqual(writeAsksStartPlan(heldBy(steps), NOW + ASK_MS + 1), []);
    assert.deepEqual(writeAsksStartPlan(held, NOW), []);
    assert.deepEqual(writeAsksStartPlan({ ...asked, until: AT_0800 }, NOW + ASK_MS), []);
    // two open asks: the one past its 5 minutes ends, the other waits
    const outer = { host: 'example.com', write: true };
    const two = grant({
      sites: [CRM, outer],
      tabIds: [7],
      writeAsks: [
        { site: 'crm.example.com', at: NOW },
        { site: 'example.com', at: NOW + 4 * 60_000 },
      ],
    });
    assert.deepEqual(writeAsksStartPlan(two, NOW + ASK_MS), [
      {
        hold: {
          ...two,
          writeAsks: [
            { site: 'crm.example.com', at: NOW, answer: 'no answer' },
            { site: 'example.com', at: NOW + 4 * 60_000 },
          ],
        },
      },
      { notify: { event: 'Tabrika.firstWriteRefused', site: 'crm.example.com', reason: 'no answer' } },
      { wait: { site: 'example.com', when: NOW + 9 * 60_000 } },
    ]);
  });

  it('reads a card left open across a restart from its address: an open ask, or how it ended, never a lost link', () => {
    const page = 'chrome-extension://abcdefghijklmnop/page/pair.html';
    const address = writeCardAddress(page, ID, 'crm.example.com');
    assert.deepEqual(writeCardOf(address, page), { id: ID, site: 'crm.example.com' });
    for (const other of [
      page,
      `${page}?fragment=x`,
      `${address}/more`,
      `${page}#write/short/crm.example.com`,
      undefined,
    ]) {
      assert.equal(writeCardOf(other, page), undefined, String(other));
    }
    assert.equal(
      writeCardOf(writeCardAddress('chrome-extension://other/page/pair.html', ID, 'crm.example.com'), page),
      undefined,
    );
    assert.equal(
      writeCardState(asked, 'crm.example.com', NOW + 60_000),
      'first-write',
      'still open: it may be answered',
    );
    const ended = heldBy(writeAsksStartPlan(asked, NOW + ASK_MS));
    assert.equal(writeCardState(ended, 'crm.example.com', NOW + ASK_MS), 'expired', 'ended at start as no answer');
    const refused = heldBy(firstWritePlan(asked, { site: 'crm.example.com', answer: 'refuse' }, NOW + 1_000));
    assert.equal(writeCardState(refused, 'crm.example.com', NOW + 2_000), 'refused');
    const allowed = heldBy(firstWritePlan(asked, { site: 'crm.example.com', answer: 'allow' }, NOW + 1_000));
    assert.equal(writeCardState(allowed, 'crm.example.com', NOW + 2_000), 'allowed');
    assert.equal(writeCardState(undefined, 'crm.example.com', NOW), 'unknown', 'the pairing is gone');
    assert.equal(writeCardState({ ...asked, until: AT_0800 }, 'crm.example.com', NOW), 'unknown', 'past its end');
    assert.equal(writeCardState(asked, 'mail.example.com', NOW), 'unknown', 'not one of its Write sites');
  });

  it('names its notification and its wait by pairing and site, and keeps its state with the pairing', () => {
    const noticeId = writeNoticeId(ID, 'crm.example.com');
    assert.deepEqual(writeNoticeOf(noticeId), { id: ID, site: 'crm.example.com' });
    for (const other of ['grant-end:x', `${noticeId} more`, 'tabrika-first-write:short crm.example.com', '']) {
      assert.equal(writeNoticeOf(other), undefined, other);
    }
    assert.deepEqual(heldGrantsIn([asked]), [asked]);
    const kept = heldGrantsIn([
      {
        ...asked,
        writeAllowed: ['mail.example.com', 'crm.example.com', 7, 'crm.example.com'],
        writeAsks: [
          { site: 'crm.example.com', at: NOW, answer: 'refused' },
          { site: 'crm.example.com', at: NOW },
          { site: 'mail.example.com', at: NOW },
          { site: 'crm.example.com', at: 'soon' },
          null,
        ],
      },
    ]);
    assert.deepEqual(kept[0]?.writeAllowed, ['crm.example.com'], 'only Write sites, once');
    assert.deepEqual(kept[0]?.writeAsks, [{ site: 'crm.example.com', at: NOW, answer: 'refused' }]);
    const before = { ...grant() } as Partial<HeldGrant>;
    delete before.writeAllowed;
    delete before.writeAsks;
    assert.deepEqual(heldGrantsIn([before])[0]?.writeAllowed, [], 'a pairing kept before 0.13.0 starts Read');
  });

  it('asks the relay at every Allow and lifts nothing itself, whatever the worker remembers of the check (0.13.1)', () => {
    const up = { up: true, listed: true };
    // the check as this connection's list said it only words the card: the relay is asked either way, and the Read
    // rules lift on its answer alone (it answers at once while the check is off)
    assert.deepEqual(writeAllowPlan(up, { on: true, available: true }), { kind: 'ask', state: 'confirming' });
    assert.deepEqual(writeAllowPlan(up, { on: true, available: false }), { kind: 'ask', state: 'confirming' });
    assert.deepEqual(writeAllowPlan(up, { on: false, available: true }), { kind: 'ask', state: 'holding' });
    // the link down, or this connection's first list not heard yet (a worker just restarted): the card holds the
    // Allow, which asks with that list, and nothing lifts meanwhile
    for (const osCheck of [{ on: true, available: true }, { on: false, available: false }, undefined]) {
      assert.deepEqual(writeAllowPlan({ up: false, listed: false }, osCheck), { kind: 'hold', state: 'holding' });
      assert.deepEqual(writeAllowPlan({ up: true, listed: false }, osCheck), { kind: 'hold', state: 'holding' });
    }
    // a list with no osCheck: a relay older than 0.13.1, which has no check and would never answer the ask
    assert.deepEqual(writeAllowPlan(up, undefined), { kind: 'allow' });
  });
});
