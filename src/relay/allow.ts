// The person's Allow, from the pages that show a pairing's link to what the relay records: a link opened, a remote
// link's card and its code, Allow, Refuse and Forget. Before an Allow is recorded, the card offers it, the computer
// confirms it while the check at Allow is on (allow-check.ts), and, for a remote link, the browser still holds the key
// its card showed. What waits meanwhile is allow-state.ts's; the relay ends pairings and holds the remote links
// (relay.ts).
import { whenText } from '../../extension/src/pairing.ts';
import type { Event } from '../../extension/src/protocol.ts';
import { OS_FAILED, osAllowText, osConfirm, osDone, osEnd, skippedIn, untilText } from './allow-check.ts';
import {
  type AllowState,
  askOf,
  cardIn,
  closeAsk,
  type OsOver,
  type RemoteAsk,
  recordInTurn,
  showCard,
  shownIn,
  tabSurface,
} from './allow-state.ts';
import type { Browser, PairingEvent } from './browser.ts';
import { savedOsCheck } from './config.ts';
import { keepWriteAllowed, readAgain, secondsSkipped } from './first-write.ts';
import type { KeyCard } from './key-proof.ts';
import { log } from './log.ts';
import { CODE_LOCKED, FORGOTTEN, type Pairing } from './pairing.ts';
import { linkBrowserSeat } from './remote.ts';

/** How long the relay waits for the browser's answer to the key proof's requests (0.12.0: `signExporter`, `nameCheck`,
 * `lookupAgain`): within the agent's 10 s for a frame. No answer to `lookupAgain` records no Allow. */
export const KEY_ASK_MS = 5_000;

type PairAnswer = Extract<Event, { event: 'pairAnswer' }>;

/** A pairing link opened, answered or ended in a browser; or its rules hold a pairing, or no longer can. */
export function pairingEvent(allow: AllowState, browser: Browser, event: PairingEvent): void {
  const { host } = allow;
  const { pairings } = host;
  if (event.event === 'grantHeld' || event.event === 'grantLost') {
    const pairing = pairings.live(event.id);
    if (pairing === undefined || browser.install === '' || pairing.install !== browser.install) return;
    // the Write sites that browser lifted (0.13.0), read before the agent may work: one it holds at Read is so here too
    const allowed = event.event === 'grantHeld' ? event.writeAllowed : undefined;
    if (Array.isArray(allowed)) readAgain(allow, pairing, allowed);
    host.rulesHeld(browser, pairing.id, event.event === 'grantHeld');
    log(`${pairing.agent}: ${browser.name} ${event.event === 'grantHeld' ? 'holds' : 'no longer holds'} its sites`);
    // an Allow whose own answer was lost while the link was down
    if (Array.isArray(allowed)) {
      for (const { host: site, write } of pairing.sites ?? []) {
        if (write && allowed.includes(site)) keepWriteAllowed(allow, browser, pairing, site);
      }
    }
    return;
  }
  // The number check of an extension older than 0.12.0: it is gone, and no remote link of such an extension pairs.
  if (event.event === 'pairOpened' && event.remote !== undefined && !pairings.has(event.id)) {
    host
      .remoteOpened(browser, { ...event, remote: event.remote })
      .catch((error: unknown) => log(`${browser.name}: a remote pairing link failed:`, error));
    return;
  }
  if (event.event === 'pairEnd') {
    const pairing = pairings.live(event.id);
    if (pairing !== undefined && pairing.install === browser.install && browser.install !== '') {
      const why =
        event.why === 'a tab left its sites' || event.why === 'its time ran out'
          ? event.why
          : 'the person ended it from the extension menu';
      void host.endPairing(pairing, why);
    }
    return;
  }
  if (event.event === 'pairOpened') {
    const shown = pairings.prompt(event.id, event.code);
    // A remote link with a card shows the card, never the plain ask; one that waits with no card (none outside a
    // restart, which ends it at load) can no longer be allowed, and says so: never a live Allow.
    const remote = shown.state === 'ask' ? allow.asks.get(event.id)?.remote : undefined;
    const keyed = remote === undefined ? undefined : shownIn(remote, browser);
    const lost = shown.state === 'ask' && shown.pairing?.remote !== undefined && keyed === undefined;
    const surface = tabSurface(browser, event.tabId);
    // the check at Allow over the page while the computer asks, or cannot ask (0.13.1)
    let over: OsOver | undefined;
    if (shown.state === 'ask' && !lost) {
      const ask = askOf(allow, event.id);
      const others = ask.surfaces.filter((each) => !(each.browser === browser && each.place === surface.place));
      ask.surfaces = [...others, surface];
      over = ask.over;
    }
    const state = over ?? keyed?.state ?? (lost ? 'restarted' : shown.state);
    log(`${browser.name}: a pairing link opened in tab ${event.tabId} (${state})`);
    surface.show(event.id, state, shown.pairing, keyed === undefined ? {} : { card: keyed.card });
    return;
  }
  if (browser.install === '') {
    log(`${browser.name}: a pairing answer from an extension older than 0.7.0 is ignored`);
    return;
  }
  // A remote link's card (0.12.0): the relay allows only what the card offers.
  const keyed = allow.asks.get(event.id)?.remote;
  if (keyed !== undefined) {
    keyAnswer(allow, browser, keyed, event).catch((error: unknown) =>
      log(`${browser.name}: an answer to a remote link's card failed:`, error),
    );
    return;
  }
  // A remote link with no card (one that waited when the relay restarted ends at load) records no Allow: only its
  // card allows. A Refuse still ends one.
  const waitingRemote = pairings.prompt(event.id, event.code).pairing?.remote;
  if (event.allow && waitingRemote !== undefined) {
    log(`${browser.name}: an Allow of a remote link with no card was not recorded`);
    return;
  }
  // With the check at Allow on (0.13.1), the computer confirms first, before the Allow is recorded.
  if (event.allow && savedOsCheck(host.home)) {
    osLocalAllow(allow, browser, event).catch((error: unknown) =>
      log(`${browser.name}: an Allow with the check at Allow failed:`, error),
    );
    return;
  }
  answerLocal(allow, browser, event);
}

/** An Allow of a link on this computer with the check at Allow on (0.13.1): recorded only once the computer confirmed
 * it. A no, 60 seconds with no answer or a helper that failed refuses the link (its page says `failed`); a computer
 * that cannot ask now records nothing, and the link still waits (`unavailable`). */
async function osLocalAllow(allow: AllowState, browser: Browser, event: PairAnswer): Promise<void> {
  const { pairings } = allow.host;
  const shown = pairings.prompt(event.id, event.code);
  const pairing = shown.pairing;
  if (shown.state === 'ask' && pairing !== undefined) {
    const { agent } = pairing;
    const until = untilText(allow, pairing, event.grant);
    const text = osAllowText(agent, browser.name, until, skippedIn(pairing, event.grant));
    const asked = await osConfirm(allow, pairing, text);
    if (asked === 'busy' || asked === 'unavailable' || asked === 'gone') return;
    if (asked === 'failed') {
      const result = pairings.answer(event.id, event.code, false, browser.install, browser.name);
      log(`${pairing.agent}: the computer did not confirm an Allow in ${browser.name}; nothing was paired`);
      for (const surface of closeAsk(allow, event.id)) {
        surface.show(event.id, surface.browser === browser ? 'failed' : 'used', result.pairing ?? pairing);
      }
      return;
    }
    // confirmed: the mark stays until the Allow is recorded, so a second click asks nothing
    try {
      answerLocal(allow, browser, event);
    } finally {
      osDone(allow, pairing.id);
    }
    return;
  }
  answerLocal(allow, browser, event);
}

/** The person's answer on the page of a link on this computer, recorded. */
function answerLocal(allow: AllowState, browser: Browser, event: PairAnswer): void {
  const { host } = allow;
  const result = host.pairings.answer(event.id, event.code, event.allow, browser.install, browser.name, event.grant);
  const pairing = result.pairing;
  if (pairing === undefined) return;
  if (result.state === 'answer-refused') {
    answerNotTaken(allow, browser, pairing, result.why);
    return;
  }
  if (result.state === 'allowed' || result.state === 'refused') {
    // answered: a prompt of the computer's still asking about this link stops
    osEnd(allow, event.id);
    for (const surface of closeAsk(allow, event.id))
      surface.show(event.id, surface.browser === browser ? result.state : 'used', pairing);
  }
  if (result.state === 'allowed') {
    log(`${pairing.agent}: paired with ${browser.name} until ${pairing.until}`);
    tellAllowed(allow, browser, pairing);
  } else if (result.state === 'refused') {
    log(`${pairing.agent}: no pairing with ${browser.name} (${pairing.why})`);
    // A remote agent hears a Refuse at once: its room ends, and its next try finds none.
    if (pairing.remote !== undefined) {
      host
        .meetingPointAt(pairing.remote.host)
        .end(pairing.id, linkBrowserSeat(event.code))
        .catch((error: unknown) => log(`${pairing.agent}: the room of a refused link did not end:`, error));
    }
  }
}

/** The page sent more than the agent asked, or a length off the menu: it says which, and the pairing still waits. */
function answerNotTaken(allow: AllowState, browser: Browser, pairing: Pairing, why?: string): void {
  log(`${pairing.agent}: an answer from ${browser.name} was not taken (${why})`);
  for (const surface of allow.asks.get(pairing.id)?.surfaces ?? [])
    if (surface.browser === browser) surface.show(pairing.id, 'answer-refused', pairing, { why: why ?? '' });
}

/** An Allow was recorded: the person is told, the browser profile hears its pairings with this one, and the sites whose
 * second question it skips are said to the agent as after their card's Allow. `name`: what the person calls that
 * browser, when a device allowed it there (0.22.0). */
export function tellAllowed(allow: AllowState, browser: Browser, pairing: Pairing, name = browser.name): void {
  const { host } = allow;
  secondsSkipped(allow, browser, pairing);
  const from = pairing.device === undefined ? '' : `, allowed from ${pairing.device.name}`;
  host.options.notify?.(`Tabrika: ${pairing.agent} can now use ${name} until ${whenText(pairing.until ?? '')}${from}`);
  host.sendPairings(browser);
}

/** The key proof's events from a browser (0.12.0): a typed code, "This is a different agent", and Forget. */
export function keyEvent(
  allow: AllowState,
  browser: Browser,
  event: Extract<Event, { event: 'pairCode' | 'pairDifferent' | 'forgetAgent' }>,
): void {
  if (browser.install === '') return;
  if (event.event === 'forgetAgent') {
    forgotAgent(allow, browser, event.fingerprint);
    return;
  }
  const { pairings } = allow.host;
  const remote = allow.asks.get(event.id)?.remote;
  const card = remote === undefined ? undefined : cardIn(remote, browser);
  const pairing = pairings.prompt(event.id, event.code).state === 'ask' ? pairings.waitingOne(event.id) : undefined;
  if (card === undefined || pairing === undefined) return;
  // while the computer asks, or cannot ask, the card takes no code and no other agent (0.13.1)
  if (allow.asks.get(pairing.id)?.over !== undefined) return;
  if (event.event === 'pairDifferent') {
    if (card.different()) showCard(allow, pairing);
    return;
  }
  const result = card.typed(event.typed);
  if (result === 'locked') {
    log(`${pairing.agent}: three wrong codes; the remote link ends`);
    void allow.host.endPairing(pairing, CODE_LOCKED);
  } else if (result !== undefined) showCard(allow, pairing);
}

/** The person forgot a known agent in a browser: that key's live pairings there end now, and a card still open for it
 * allows nothing. */
function forgotAgent(allow: AllowState, browser: Browser, fingerprint: string): void {
  if (!/^[A-Za-z0-9_-]{43}$/.test(fingerprint)) return;
  for (const [id, { remote, surfaces }] of allow.asks) {
    const card = remote === undefined ? undefined : cardIn(remote, browser);
    if (card === undefined || card.agentKey !== fingerprint) continue;
    card.forgotten = true;
    // its card ended: a prompt of the computer's about its Allow stops (0.13.1), and a device offers this browser no more
    osEnd(allow, id);
    const pairing = allow.host.pairings.waitingOne(id);
    for (const surface of surfaces) if (surface.browser === undefined) surface.show(id, 'ask', pairing);
  }
  const live = allow.host.pairings.allowed(browser.install).filter((pairing) => pairing.agentKey === fingerprint);
  for (const pairing of live) void allow.host.endPairing(pairing, FORGOTTEN);
  log(`${browser.name}: the person forgot an agent key${live.length > 0 ? `; its ${live.length} pairing(s) end` : ''}`);
}

/** The person answered a remote link's card (0.12.0). Refuse ends the link and its room. Allow is recorded only when
 * the card offers it (a known agent, or the right code), and the browser, asked again, still holds the key the card
 * showed (5 s, else nothing is recorded); then it confirms the room at once and binds the pairing to that key. */
async function keyAnswer(allow: AllowState, browser: Browser, remote: RemoteAsk, event: PairAnswer): Promise<void> {
  const { host } = allow;
  const shown = host.pairings.prompt(event.id, event.code);
  const pairing = shown.pairing;
  if (shown.state !== 'ask' || pairing === undefined) return;
  const card = cardIn(remote, browser);
  // a link opened on a device has no card yet while its agent has not connected: the tab beside it may cancel it
  const early = remote.takers.length === 0 && shows(allow, browser, pairing);
  if (card === undefined && !early) return;
  if (!event.allow) {
    log(`${pairing.agent}: refused in ${browser.name}`);
    await refuseLink(allow, pairing, browser);
    return;
  }
  if (card === undefined) return;
  // while the computer asks about this link's Allow, or its confirmed Allow is being recorded (0.13.1), a second click
  // asks nothing more and counts no code
  if (allow.asks.get(pairing.id)?.over === 'confirming') return;
  const answer = card.allow(event.typed);
  if (answer === 'locked') {
    await host.endPairing(pairing, CODE_LOCKED);
    return;
  }
  if (answer !== 'ok') {
    log(`${pairing.agent}: an Allow its card does not offer (${card.state}) was not recorded`);
    showCard(allow, pairing);
    return;
  }
  // With the check at Allow on (0.13.1), the computer confirms before anything is recorded: a no ends the link.
  if (savedOsCheck(host.home)) {
    const until = untilText(allow, pairing, event.grant);
    const text = osAllowText(card.name ?? pairing.agent, browser.name, until, skippedIn(pairing, event.grant));
    const asked = await osConfirm(allow, pairing, text);
    if (asked === 'failed') {
      log(`${pairing.agent}: the computer did not confirm an Allow in ${browser.name}; the remote link ends`);
      await host.endPairing(pairing, OS_FAILED);
    }
    if (asked !== 'confirmed') return;
    // confirmed: the mark stays while the Allow is recorded (the browser's lookup included), then goes
    try {
      await recordInTurn(remote, () => keyRecord(allow, browser, remote, card, event, pairing));
    } finally {
      osDone(allow, pairing.id);
    }
    return;
  }
  await recordInTurn(remote, () => keyRecord(allow, browser, remote, card, event, pairing));
}

const shows = (allow: AllowState, browser: Browser, { id }: Pairing): boolean =>
  allow.asks.get(id)?.surfaces.some((surface) => surface.browser === browser) === true;

/** The person refused a remote link, on its card in a browser or on a device (`from`: that browser, or the device's
 * name): it ends with its room, and each place that shows it hears so. */
export async function refuseLink(allow: AllowState, pairing: Pairing, from: Browser | string): Promise<void> {
  const { host } = allow;
  if (host.pairings.answerTo(pairing, false, '', '').state !== 'refused') return;
  osEnd(allow, pairing.id);
  for (const surface of closeAsk(allow, pairing.id))
    surface.show(
      pairing.id,
      surface.browser !== undefined && surface.browser === from ? 'refused' : 'used',
      pairing,
      typeof from === 'string' ? { by: from } : {},
    );
  await host.endRemote(pairing.id);
}

/** Records the Allow of a remote link's card that offers it (and, with the check at Allow on, that the computer
 * confirmed): only while the browser, asked again, still holds the key the card showed (5 s, else nothing is
 * recorded); then it confirms the room at once and binds the pairing to that key. */
async function keyRecord(
  allow: AllowState,
  browser: Browser,
  remote: RemoteAsk,
  card: KeyCard,
  event: PairAnswer,
  pairing: Pairing,
): Promise<void> {
  const { host } = allow;
  // a device's Allow, or another browser's, was recorded as this one waited its turn (0.22.0)
  if (allow.asks.get(pairing.id)?.remote !== remote) return;
  if (card.agentKey !== undefined) {
    const again = await browser.link
      .request('lookupAgain', { link: pairing.id, fingerprint: card.agentKey }, host.options.keyAskMs ?? KEY_ASK_MS)
      .catch(() => undefined);
    const saved = again !== undefined && typeof again === 'object' ? again.saved : undefined;
    const fits = card.state === 'known' || card.state === 'known-code' ? saved === true : typeof saved === 'boolean';
    if (!fits) {
      log(`${pairing.agent}: an Allow was not recorded: the browser no longer holds the key its card showed`);
      osDone(allow, pairing.id);
      showCard(allow, pairing);
      return;
    }
  }
  // the card may have ended, or its key been forgotten, while the browser was asked
  if (allow.asks.get(pairing.id)?.remote !== remote || card.forgotten || card.allow() !== 'ok') return;
  const knownAs = card.name ?? (card.state === 'new' && typeof event.name === 'string' ? event.name : undefined);
  const result = host.pairings.answer(event.id, event.code, true, browser.install, browser.name, event.grant, {
    ...(card.agentKey === undefined ? {} : { agentKey: card.agentKey }),
    ...(knownAs === undefined ? {} : { knownAs }),
  });
  if (result.state === 'answer-refused') {
    answerNotTaken(allow, browser, pairing, result.why);
    return;
  }
  if (result.state !== 'allowed') return;
  for (const surface of closeAsk(allow, pairing.id))
    surface.show(pairing.id, surface.browser === browser ? 'allowed' : 'used', pairing);
  host.confirmRemote(pairing);
  log(
    `${pairing.agent}: paired with ${browser.name} through ${pairing.remote?.host} until ${pairing.until}${card.agentKey === undefined ? ', bound to no key' : ''}`,
  );
  tellAllowed(allow, browser, pairing);
}
