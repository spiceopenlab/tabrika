// A remote link's first connection (0.12.0), after its TLS handshake with the link's key: the agent proves its key, and
// the browsers that may take the link's Allow say what they hold of it, which gives each its card. A link opened in a tab
// is that profile's alone. One opened on a device (0.22.0) is asked of every browser that holds the device, at once: each
// checks the agent's signature itself, and the best of them answers the agent. One proof stands for all of them: they are
// behind one relay. When none takes it, the relay answers the agent nothing and lets go of the link, which the person can
// still open on the computer.
import type { TLSSocket } from 'node:tls';
import type { SignedKey } from '../../extension/src/protocol.ts';
import { KEY_ASK_MS } from './allow.ts';
import { type AllowState, type DeviceHolder, type RemoteAsk, type RemoteCard, showCard } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { partsOf } from './device-visit.ts';
import { answerHolds, type BrowserAnswer, KEYS_ALPN, KEYS_SINCE, KeyCard, relayProof } from './key-proof.ts';
import { log } from './log.ts';
import { madeSince } from './made-since.ts';
import { type Pairing, SIGNATURE_BAD, TOO_MANY } from './pairing.ts';

/** Why a remote link ended when its browser did not answer the key proof's request. */
const BROWSER_UNANSWERED = "tabrika: Tabrika in this browser did not check the agent's key";

/** Whether this browser's extension runs the key proof's card (0.12.0). */
export const hasKeys = (browser: Browser): boolean => madeSince(browser.version, KEYS_SINCE);

/** What a browser said of a link's agent, once its own signature was checked. */
interface Voucher {
  browser: Browser;
  answer: BrowserAnswer;
}

/** A remote link's first connection: its agent's TLS handshake completed, so the link now counts toward the waiting ones
 * (a sixth ends, `stopped`); then the key proof, or, for an agent that shows none, whether its name looks like a saved
 * agent's. The cards move on; false ends this connection (the agent may try again, unless the link ended). */
export async function firstContact(
  allow: AllowState,
  pairing: Pairing,
  socket: TLSSocket,
  number: string,
): Promise<boolean> {
  const { host } = allow;
  const { pairings } = host;
  const remote = allow.asks.get(pairing.id)?.remote;
  if (remote === undefined || remote.met || pairings.waitingOne(pairing.id) === undefined) return false;
  host.heardFrom(pairing);
  const taken = pairings.connected(pairing.id);
  if (taken !== 'ok') {
    log(`${pairing.agent}: a remote link ends: ${taken === 'full' ? TOO_MANY : 'its name already has a pairing'}`);
    await host.endPairing(pairing, taken === 'full' ? TOO_MANY : `tabrika: ${pairing.agent} already has a pairing`);
    return false;
  }
  const met =
    socket.alpnProtocol === KEYS_ALPN
      ? await withKey(allow, pairing, remote, socket)
      : await withNumber(allow, pairing, remote, number);
  if (!met || allow.asks.get(pairing.id)?.remote !== remote) return false; // ended meanwhile
  remote.met = true;
  const cards = [...new Set(remote.takers.map(({ card }) => card.state))].join(', ');
  log(`${pairing.agent}: the agent of a remote link connected; its card is ${cards}`);
  showCard(allow, pairing);
  return true;
}

/** The agent offers the key proof: each browser that may take the link gets its card from it. */
async function withKey(allow: AllowState, pairing: Pairing, remote: RemoteAsk, socket: TLSSocket): Promise<boolean> {
  const { host } = allow;
  let vouchers: Voucher[] = [];
  const shown: { agent: SignedKey; value: string }[] = [];
  const proof = await relayProof(socket, async (agent, value) => {
    shown.push({ agent, value });
    vouchers = await vouched(allow, pairing, remote, agent, value);
    const [best] = vouchers;
    if (best === undefined) throw new Error('no browser takes it from a device');
    return best.answer;
  });
  if (proof.kind === 'lost') return false;
  // the link ended, or the relay let go of it, while a browser was asked
  if (allow.asks.get(pairing.id)?.remote !== remote) return false;
  if (proof.kind === 'unanswered' && remote.shared && vouchers.length === 0) {
    host.letGo(pairing);
    return false;
  }
  if (proof.kind !== 'proved') {
    log(`${pairing.agent}: a remote link's key proof failed (${proof.why})`);
    await host.endPairing(pairing, proof.kind === 'bad' ? SIGNATURE_BAD : BROWSER_UNANSWERED);
    return false;
  }
  const { agentFingerprint, agentKnows, code } = proof;
  const [said] = shown;
  if (said !== undefined) remote.proof = { agentFingerprint, agentKnows, code, ...said };
  const known = agentKnows && proof.verdict.kind === 'saved';
  remote.takers = vouchers
    .filter(({ answer }) => !known || answer.verdict.kind === 'saved' || !remote.shared)
    .map(({ browser, answer }) => cardOf(remote, browser, answer));
  return true;
}

/** A browser's card of a link whose agent proved its key. */
function cardOf(remote: RemoteAsk, browser: Browser, { verdict }: BrowserAnswer): RemoteCard {
  const card = remote.takers.find((taker) => taker.browser === browser)?.card ?? new KeyCard(remote.calls, remote.code);
  if (remote.proof !== undefined) card.proved({ ...remote.proof, verdict });
  return { card, browser };
}

/** An agent that shows no key: a device never takes it, so the link is a tab's, or let go of. */
async function withNumber(allow: AllowState, pairing: Pairing, remote: RemoteAsk, number: string): Promise<boolean> {
  const { host } = allow;
  const first = remote.shared ? tabsOwn(allow, pairing, remote) : remote.takers[0];
  if (first === undefined) {
    host.letGo(pairing);
    return false;
  }
  const named = await first.browser.link
    .request('nameCheck', { link: pairing.id, calls: pairing.agent }, host.options.keyAskMs ?? KEY_ASK_MS)
    .catch(() => undefined);
  if (allow.asks.get(pairing.id)?.remote !== remote) return false;
  if (named === undefined || typeof named !== 'object') {
    await host.endPairing(pairing, BROWSER_UNANSWERED);
    return false;
  }
  first.card.older(number.replace(' ', ''), typeof named.looksLike === 'string' ? named.looksLike : undefined);
  return true;
}

/** The link becomes the one of the browser whose tab shows it too, when no browser takes it from a device. */
function tabsOwn(allow: AllowState, { id }: Pairing, remote: RemoteAsk): RemoteCard | undefined {
  const tab = allow.asks.get(id)?.surfaces.find(({ browser }) => browser !== undefined && hasKeys(browser))?.browser;
  if (tab === undefined) return undefined;
  const own = { card: new KeyCard(remote.calls, remote.code), browser: tab };
  remote.shared = false;
  remote.takers = [own];
  return own;
}

/** What the browsers that may take the link say of its agent, the best first: one that saved its key, then the last to
 * connect. */
async function vouched(
  allow: AllowState,
  pairing: Pairing,
  remote: RemoteAsk,
  agent: SignedKey,
  value: string,
): Promise<Voucher[]> {
  if (remote.shared) {
    const asked = allow.host.holders(remote.devices);
    const said = await Promise.all(asked.map((holder) => askHolder(allow, pairing, remote, holder, agent, value)));
    const all = said.filter((each) => each !== undefined);
    const saved = ({ answer }: Voucher): boolean => answer.verdict.kind === 'saved';
    if (all.length > 0) return [...all.filter(saved), ...all.filter((each) => !saved(each))];
  }
  const own = remote.shared ? tabsOwn(allow, pairing, remote) : remote.takers[0];
  if (own === undefined) return [];
  const args = { link: pairing.id, value, agent, calls: pairing.agent };
  const askMs = allow.host.options.keyAskMs ?? KEY_ASK_MS;
  const answer = await own.browser.link.request('signExporter', args, askMs);
  if (partsOf(partsOf(answer).verdict).kind === 'unsaved') remote.strangers.add(own.browser);
  return [{ browser: own.browser, answer }];
}

/** What one browser that holds the device says of the agent; undefined unless it takes the link from that device: it
 * saved the key, or the key is new, its name is like no saved agent's, and the person lets a device allow new agents
 * there. */
async function askHolder(
  allow: AllowState,
  pairing: Pairing,
  remote: RemoteAsk,
  { browser, hub, credential }: DeviceHolder,
  agent: SignedKey,
  value: string,
): Promise<Voucher | undefined> {
  const { id: link, agent: calls, sites = [], forMs } = pairing;
  const ask = { hub, credential, link, calls, sites, forMs, value, agent };
  const answer = await browser.link
    .request('deviceOpened', ask, allow.host.options.keyAskMs ?? KEY_ASK_MS)
    .catch(() => undefined);
  if (!answerHolds(answer, Buffer.from(value, 'base64url'))) return undefined;
  const { kind } = answer.verdict;
  remote.strangers.delete(browser);
  if (kind === 'saved' || (kind === 'unsaved' && partsOf(answer).newAgents === true)) return { browser, answer };
  if (kind === 'unsaved') remote.strangers.add(browser);
  return undefined;
}

/** Asks the browsers of a link's devices that have no card of it yet, once its agent proved its key: one that connected
 * again, or those of a second device. Each checks the agent for itself; the agent hears nothing. */
export async function askAgain(allow: AllowState, pairing: Pairing): Promise<void> {
  const remote = allow.asks.get(pairing.id)?.remote;
  if (remote?.proof === undefined || !remote.met || !remote.shared) return;
  const { agent, value, agentKnows } = remote.proof;
  // the agent showed no code: a browser that would ask one cannot take it
  const known = agentKnows && remote.takers.some(({ card }) => card.name !== undefined);
  const asked = allow.host
    .holders(remote.devices)
    .filter(({ browser }) => !remote.takers.some((taker) => taker.browser === browser));
  const said = await Promise.all(asked.map((holder) => askHolder(allow, pairing, remote, holder, agent, value)));
  if (allow.asks.get(pairing.id)?.remote !== remote) return;
  for (const each of said) {
    if (each === undefined || (known && each.answer.verdict.kind !== 'saved')) continue;
    if (remote.takers.some(({ browser }) => browser === each.browser)) continue; // asked twice at once
    // one that connected again takes the place of the connection it had
    const others = remote.takers.filter(({ browser }) => browser.install !== each.browser.install);
    remote.takers = [...others, cardOf(remote, each.browser, each.answer)];
  }
}
