// The person's own tabs: which new tab leaves the agents' group, and which tab may show a consent page. No browser call
// here, so the tests run it in Node.

/** The browser's own new-tab page, as a tab's first address names it in Chrome, Edge and Brave. */
const NEW_TAB_PAGE = /^(chrome|edge|brave):\/\/newtab\/?$/i;

/** Chrome's group id for a tab in no group (`chrome.tabGroups.TAB_GROUP_ID_NONE`). */
export const NO_GROUP = -1;

/** A tab as Chrome reports it when it is created. */
export interface NewTab {
  id: number;
  groupId: number;
  pendingUrl?: string | undefined;
  url?: string | undefined;
}

/** Which agent owns each tab, and the agents' group it was put in (background.ts keeps it). */
export type TabOwners = Readonly<Record<number, { agent: string; groupId: number }>>;

/** The agents' groups: each group a tab of an agent was put in. */
export function agentsGroups(owners: TabOwners): Set<number> {
  return new Set(Object.values(owners).map(({ groupId }) => groupId));
}

/** Whether a tab Chrome just created goes out of the agents' group: a new tab of the person's own (the browser's new-tab
 * page, Cmd+T or the + button), or the extension's consent page (`consentPage`, which a local agent's ask opens in a
 * new tab), that Chrome put in the agents' group because an agent's tab was the active one, as it created it or a
 * moment after. No agent owns it, and the relay's own new tabs never start at either page. A tab the person drags into
 * the group later is not a new one, and is left alone. */
export function leavesAgentsGroup(tab: NewTab, owners: TabOwners, consentPage?: string): boolean {
  if (tab.groupId === NO_GROUP || !agentsGroups(owners).has(tab.groupId)) return false;
  if (owners[tab.id] !== undefined) return false;
  const address = tab.pendingUrl || tab.url || '';
  return NEW_TAB_PAGE.test(address) || (consentPage !== undefined && address.split('#')[0] === consentPage);
}

/** Whether a tab an agent had is marked for good: one it owned, attached to or opened. Its page opens a tab: marked as
 * well when the tab that opened it is (a popup included), and stays marked after that tab closed. */
export function marksOpened(openerTabId: number | undefined, marked: ReadonlySet<number>): boolean {
  return openerTabId !== undefined && marked.has(openerTabId);
}

/** Whether a pairing link's consent page may show in this tab: never in a tab an agent ever owned, attached to or
 * opened (`marked`, kept for the browser's session), nor in one such a tab opened, even once the opener is gone, nor
 * while those tabs cannot be read (`marked` undefined: every tab counts as one). The live checks (the tab's owner now, a
 * debugger on it) are the extension's too. */
export function mayShowConsent(
  tabId: number,
  openerTabId: number | undefined,
  marked: ReadonlySet<number> | undefined,
): boolean {
  return marked !== undefined && !marked.has(tabId) && !marksOpened(openerTabId, marked);
}
