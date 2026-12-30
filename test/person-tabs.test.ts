import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  agentsGroups,
  holdsAtOnce,
  leavesAgentsGroup,
  marksOpened,
  mayShowConsent,
  NO_GROUP,
  openedBy,
} from '../extension/src/person-tabs.ts';

describe('a new tab of the person', () => {
  // the agents' group 5 in window 1, with agent tab 7 the active one
  const owners = { 7: { agent: 'my-agent', groupId: 5 } };

  it("leaves the agents' group when it opens at the browser's new-tab page and no agent owns it", () => {
    for (const url of ['chrome://newtab/', 'edge://newtab/', 'brave://newtab/']) {
      assert.equal(leavesAgentsGroup({ id: 12, groupId: 5, pendingUrl: url }, owners), true, url);
    }
    assert.equal(leavesAgentsGroup({ id: 12, groupId: 5, url: 'chrome://newtab' }, owners), true, 'the address only');
  });

  it("takes the consent page a local agent's ask opens out of the agents' group, also once Chrome grouped it late", () => {
    const page = 'chrome-extension://abcdefghijklmnop/page/pair.html';
    // as created, and as read again or reported a moment later with its group
    assert.equal(leavesAgentsGroup({ id: 14, groupId: 5, pendingUrl: page }, owners, page), true);
    assert.equal(leavesAgentsGroup({ id: 14, groupId: 5, url: page }, owners, page), true);
    assert.equal(leavesAgentsGroup({ id: 14, groupId: NO_GROUP, url: page }, owners, page), false, 'in no group');
    assert.equal(leavesAgentsGroup({ id: 14, groupId: 9, url: page }, owners, page), false, "a group of the person's");
    assert.equal(leavesAgentsGroup({ id: 14, groupId: 5, url: page }, owners), false, 'only the page named');
  });

  it("stays where it is when it is the relay's own new tab, an agent's, or outside the agents' groups", () => {
    assert.equal(
      leavesAgentsGroup({ id: 13, groupId: 5, pendingUrl: 'about:blank' }, owners),
      false,
      "the relay's own new tab, before its owner is written",
    );
    assert.equal(leavesAgentsGroup({ id: 12, groupId: NO_GROUP, pendingUrl: 'chrome://newtab/' }, owners), false);
    assert.equal(
      leavesAgentsGroup({ id: 12, groupId: 9, pendingUrl: 'chrome://newtab/' }, owners),
      false,
      "a group of the person's own",
    );
    assert.equal(leavesAgentsGroup({ id: 7, groupId: 5, url: 'chrome://newtab/' }, owners), false, "an agent's tab");
    assert.equal(leavesAgentsGroup({ id: 12, groupId: 5, pendingUrl: 'https://example.com/' }, owners), false);
    assert.deepEqual([...agentsGroups(owners)], [5]);
  });
});

describe('who opened a new tab whose opener is an agent’s', () => {
  // what Chrome 158 said of each as it was created, the agent's tab being in group 5
  const link = 'https://news.example.org/a';

  it('the person, at an address the browser opens for no page: Cmd+T, the source of the page, its own pages', () => {
    for (const url of [
      'chrome://newtab/',
      'edge://newtab/',
      'brave://newtab/',
      'chrome://settings/',
      'view-source:x',
    ]) {
      assert.equal(openedBy({ url: '', pendingUrl: url }), 'person', url);
      assert.equal(openedBy({ url }), 'person', url);
      assert.equal(holdsAtOnce({ groupId: NO_GROUP, url: '', pendingUrl: url }), false, url);
      assert.equal(holdsAtOnce({ groupId: 5, url }), false, `${url}, in the group from the start`);
    }
  });

  it('a page, when the tab has no address yet: under the rules at once, in a window of its own too', () => {
    assert.equal(openedBy({ url: '' }), 'page');
    assert.equal(openedBy({}), 'page');
    assert.equal(holdsAtOnce({ groupId: 5, url: '' }), true);
    assert.equal(holdsAtOnce({ groupId: NO_GROUP, url: '' }), true, 'a popup window');
  });

  it('either one, at an address of the web: under the rules at once only in the group of the tab it came from', () => {
    assert.equal(openedBy({ url: '', pendingUrl: link }), 'unsaid');
    assert.equal(holdsAtOnce({ groupId: 5, url: '', pendingUrl: link }), true, 'a Cmd+click in the page');
    assert.equal(holdsAtOnce({ groupId: NO_GROUP, url: '', pendingUrl: link }), false, 'a link of another program');
    assert.equal(holdsAtOnce({ groupId: 5, url: link, pendingUrl: link }), false, 'a copy of the tab, there already');
  });
});

describe('where a consent page may show', () => {
  // tab 7: an agent owned it until its pairing ended; tab 9: an agent's tab, closed since, that opened popup 13
  const marked = new Set([7, 9]);

  it('never in a tab an agent owned, attached to or opened, nor in one such a tab opened, even after it closed', () => {
    assert.equal(mayShowConsent(7, undefined, marked), false);
    assert.equal(mayShowConsent(13, 9, marked), false);
    assert.equal(marksOpened(9, marked), true, 'the popup is marked as well when it opens');
  });

  it('in a tab no agent ever had', () => {
    assert.equal(mayShowConsent(20, undefined, marked), true);
    assert.equal(mayShowConsent(21, 20, marked), true, "opened by the person's own tab");
    assert.equal(marksOpened(undefined, marked), false);
  });

  it('in no tab while the tabs agents had cannot be read', () => {
    assert.equal(mayShowConsent(20, undefined, undefined), false, 'a failed read counts as marked');
    assert.equal(mayShowConsent(21, 20, undefined), false);
  });
});
