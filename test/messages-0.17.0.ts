// The messages of Tabrika 0.17.0, as its extension/src/protocol.ts listed them: what its relay sent and what its
// extension sent, each with its parts. test/skew.test.ts holds this release's two sides to them when the other side is
// that old. Never changed: that release is out.

type Parts = Readonly<Record<string, readonly string[]>>;

/** What the relay asked the extension, but the `id` and `op` of each. */
export const REQUESTS_0170: Parts = {
  listTargets: [],
  openTab: ['agent', 'url'],
  closeTab: ['tabId'],
  attach: ['tabId'],
  detach: ['tabId'],
  command: ['tabId', 'sessionId', 'method', 'params'],
  findDownload: ['url', 'startedAfter'],
  reload: ['version', 'build'],
  pairPrompt: [
    ...['tabId', 'link', 'state', 'agent', 'until', 'browser', 'host', 'why', 'local', 'sites', 'askedForMs', 'card'],
    'site',
  ],
  localAsk: ['agent', 'all', 'ask'],
  pairings: ['port', 'list', 'meetingPoint', 'osCheck'],
  closeTabs: ['pairing'],
  signExporter: ['link', 'value', 'agent', 'calls'],
  nameCheck: ['link', 'calls'],
  lookupAgain: ['link', 'fingerprint'],
  firstWriteConfirmed: ['pairing', 'site', 'result'],
};

/** The parts of a pairing in a `pairings` list, and of the check at Allow beside it. */
export const PAIRING_0170 = ['id', 'agent', 'until', 'sites', 'fingerprint'];
export const OS_CHECK_0170 = ['on', 'available'];

/** What the extension told the relay by itself, but the name of each. */
export const EVENTS_0170: Parts = {
  hello: ['browser', 'userAgent', 'version', 'profile', 'build', 'install'],
  cdp: ['tabId', 'sessionId', 'method', 'params'],
  detached: ['tabId', 'reason', 'extensions'],
  reattached: ['tabId'],
  tabCreated: ['target'],
  tabUpdated: ['target'],
  tabRemoved: ['tabId'],
  downloadsBubble: ['why', 'quiet', 'focus', 'agentDownloads'],
  pairOpened: ['tabId', 'id', 'code', 'remote'],
  pairAnswer: ['id', 'code', 'allow', 'grant', 'typed', 'name'],
  pairCode: ['id', 'code', 'typed'],
  pairDifferent: ['id', 'code'],
  pairEnd: ['id', 'why'],
  forgetLocal: ['agent'],
  forgetAgent: ['fingerprint'],
  grantHeld: ['id', 'writeAllowed'],
  grantLost: ['id'],
  firstWriteAsk: ['pairing', 'site'],
  firstWriteAnswer: ['pairing', 'site', 'allow', 'reason'],
  osCheck: ['on'],
  firstWriteConfirm: ['pairing', 'site'],
};

/** What of these messages 0.17.0 does not know, `name` (their kind) and `own` (what every one of them has) aside. */
export function unknownIn(
  messages: readonly object[],
  known: Parts,
  name: 'op' | 'event',
  own: readonly string[] = [],
): string[] {
  return messages.flatMap((message) => {
    const { [name]: kind, ...rest } = message as Record<string, unknown>;
    const parts = known[String(kind)];
    if (parts === undefined) return [String(kind)];
    return Object.keys(rest)
      .filter((part) => !own.includes(part) && !parts.includes(part))
      .map((part) => `${String(kind)}.${part}`);
  });
}
