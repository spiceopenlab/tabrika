// The first change on each Write site of a pairing (0.13.0), as the relay hears it from the browser profile that holds
// the pairing: its ask, its Allow (which the computer confirms first while the check at Allow is on, allow-check.ts) and
// how it ended; or the Allow of the link itself, whose tick skips that question on a site (0.19.0). The browser's rules
// hold the site Read or lift it (the extension's first-write.ts and first-ticks.ts), whatever the relay hears; the relay
// keeps an Allow with the pairing and tells its agent. The device whose passkey allowed the pairing may answer too
// (0.23.0): that passkey then stands for the computer's check (device-writes.ts).
import { whenText } from '../../extension/src/pairing.ts';
import type { Event } from '../../extension/src/protocol.ts';
import { osAsk, osWriteText } from './allow-check.ts';
import { type AllowState, askOf, type OsAnswer, type WriteCheck } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { savedOsCheck } from './config.ts';
import { log } from './log.ts';
import type { Pairing } from './pairing.ts';

/** The live pairing of this browser profile that an event about the first change on `site` names; undefined, and the
 * event is dropped, for another profile's, a pairing that is not live, or a site that is not one of its Write sites. */
function writePairing(allow: AllowState, browser: Browser, id: string, site: string): Pairing | undefined {
  if (browser.install === '' || typeof id !== 'string' || typeof site !== 'string') return undefined;
  const pairing = allow.host.pairings.live(id);
  if (pairing === undefined || pairing.install !== browser.install) return undefined;
  return pairing.sites?.some((each) => each.host === site && each.write) === true ? pairing : undefined;
}

/** A first-write ask of a pairing's Write site from the browser profile that holds the pairing (0.13.0), or how it
 * ended: an Allow is kept with the pairing (pairings.json), and the pairing's connections hear
 * `Tabrika.firstWriteAllowed {site}` once per site (`keepWriteAllowed`), or
 * `Tabrika.firstWriteRefused {site, reason}` after a Refuse (`refused`) or 5 minutes with no answer (`no answer`). */
export function firstWriteEvent(
  allow: AllowState,
  browser: Browser,
  event: Extract<Event, { event: 'firstWriteAsk' | 'firstWriteAnswer' }>,
): void {
  const { pairing: id, site } = event;
  const pairing = writePairing(allow, browser, id, site);
  if (pairing === undefined) return;
  if (event.event === 'firstWriteAsk') {
    // a new ask: whatever the computer confirmed for an earlier one of this site no longer counts
    writeEnded(allow, id, site);
    // the browser holds the site Read: an Allow kept here that it lost (a tick, as its worker stopped) goes, so that a
    // Refuse counts and the agent hears the next Allow
    allow.host.pairings.heldAtRead(id, site);
    askOf(allow, id).changes.set(site, { at: (allow.host.options.clock ?? Date.now)() });
    log(`${pairing.agent}: ${browser.name} asks the person before its first change on ${site}`);
    allow.host.writeMoved(browser, id, site);
    return;
  }
  if (typeof event.allow !== 'boolean') return;
  const here = event.device === true;
  if (event.allow) {
    keepWriteAllowed(allow, browser, pairing, site, here ? 'device' : 'computer');
    // a device hears it was allowed once it is kept here: the agent works on nothing less
    const kept = pairing.writeAllowed?.includes(site) === true;
    allow.host.writeMoved(browser, id, site, kept ? 'allowed' : undefined, here);
    return;
  }
  // its ask ended with no Allow: a prompt still asking stops, and a confirmation not used goes
  writeEnded(allow, id, site);
  allow.asks.get(id)?.changes.delete(site);
  const reason = event.reason === 'no answer' ? 'no answer' : 'refused';
  log(`${pairing.agent}: its first change on ${site} was not allowed in ${browser.name} (${reason})`);
  tellPaired(allow, pairing, 'Tabrika.firstWriteRefused', { site, reason });
  allow.host.writeMoved(browser, id, site, reason === 'refused' ? 'kept' : 'late', here);
}

/** The person allowed the first change on a Write site of a live pairing of this browser profile (0.13.0), as its
 * `firstWriteAnswer` or a `grantHeld` says: kept with the pairing, and its connections hear
 * `Tabrika.firstWriteAllowed {site}` only when it is kept now, so once per site and pairing, whichever came first.
 * With the check at Allow on (0.13.1), only once the computer confirmed that Allow (`writeConfirm`), or the passkey of
 * the device that allowed the pairing did (0.23.0, `writeSigned`): each stands for its own answer, as `by` says, and
 * either for a site the browser says it lifted with no word of whose answer that was. */
export function keepWriteAllowed(
  allow: AllowState,
  browser: Browser,
  pairing: Pairing,
  site: string,
  by?: 'computer' | 'device',
): void {
  const ask = allow.asks.get(pairing.id);
  // the browser opened the site, so its ask is over, whether or not the Allow is kept below
  ask?.changes.delete(site);
  const check = ask?.writes.get(site);
  const signed = ask?.signed.has(site) === true || (typeof check === 'object' && 'signed' in check);
  const confirmed = (by !== 'device' && check === 'confirmed') || (by !== 'computer' && signed);
  // a confirmation counts once: used now, whether it records the Allow or finds it recorded already
  if (confirmed) writeEnded(allow, pairing.id, site);
  if (pairing.writeAllowed?.includes(site) === true) return;
  // with the check at Allow on (0.13.1), only a first change the computer confirmed is recorded
  if (savedOsCheck(allow.host.home) && !confirmed) {
    log(`${pairing.agent}: its first change on ${site} was not recorded: the computer did not confirm it`);
    return;
  }
  if (!allow.host.pairings.allowWrite(pairing.id, site)) return;
  log(`${pairing.agent}: the person allowed its first change on ${site} in ${browser.name}`);
  tellPaired(allow, pairing, 'Tabrika.firstWriteAllowed', { site });
}

/** An Allow just recorded skips the second question on some of its Write sites (0.19.0), kept with the pairing as their
 * first change allowed (pairing.ts, `answer`): the agent, which takes its token after the Allow, hears
 * `Tabrika.firstWriteAllowed {site}` for each at the first command it sends (`pairedCommand`). */
export function secondsSkipped(allow: AllowState, browser: Browser, pairing: Pairing): void {
  const sites = pairing.writeAllowed ?? [];
  if (sites.length === 0) return;
  log(`${pairing.agent}: the person allowed its first change with the pairing in ${browser.name}: ${sites.join(', ')}`);
  allow.untold.add(pairing.id);
}

/** A connection of pairing `id` sent a command: the first one that comes while the browser holds the pairing's sites has
 * it hear each site whose first change was allowed with the pairing, and that the browser lifted (`readAgain`). */
export function pairedCommand(allow: AllowState, id: string): void {
  if (!allow.untold.has(id)) return;
  const pairing = allow.host.pairings.live(id);
  if (pairing !== undefined && allow.host.notHeld(pairing) !== undefined) return;
  allow.untold.delete(id);
  if (pairing === undefined) return;
  for (const site of pairing.writeAllowed ?? []) tellPaired(allow, pairing, 'Tabrika.firstWriteAllowed', { site });
}

/** The browser said which Write sites of a pairing it lifted (`grantHeld`), before any command of the agent's is taken:
 * a site kept here as allowed that it holds at Read goes back to Read here too. A tick is lost so when its worker
 * stopped just after the click, or when two tabs of one link were answered differently: the person is then asked at the
 * first change, and until then the agent gets no sign-in cookie of that site either. */
export function readAgain(allow: AllowState, pairing: Pairing, lifted: readonly string[]): void {
  for (const site of [...(pairing.writeAllowed ?? [])]) {
    if (lifted.includes(site)) continue;
    allow.host.pairings.heldAtRead(pairing.id, site);
    log(`${pairing.agent}: its browser holds ${site} at Read: the person is asked at its first change there`);
  }
}

/** The person clicked Allow on the first-write card of `site` (0.13.1; the extension sends it at every such Allow):
 * the relay asks the computer while the check at Allow is on, then tells that browser profile how it answered
 * (`firstWriteConfirmed`), and records the Allow its `firstWriteAnswer` then brings only once the computer confirmed
 * it. With the check off it says `confirmed` at once and keeps nothing. */
export async function writeConfirm(
  allow: AllowState,
  browser: Browser,
  event: Extract<Event, { event: 'firstWriteConfirm' }>,
): Promise<void> {
  const { pairing: id, site } = event;
  const pairing = writePairing(allow, browser, id, site);
  if (pairing === undefined) return;
  const checked = savedOsCheck(allow.host.home);
  const result = checked ? await writeChecked(allow, pairing, site, browser) : 'confirmed';
  if (!allow.host.browsers.includes(browser)) return;
  await browser.link
    .request('firstWriteConfirmed', { pairing: id, site, result })
    .catch((error: unknown) => log(`${browser.name}: a first change's check was not sent:`, error));
  // the ask waits for the person again, or it is over: the browser gave no device a number for it meanwhile
  if (checked) allow.host.writeMoved(browser, id, site);
}

/** The computer's answer about the first change on `site` of `pairing`, with the check at Allow on: one it confirmed
 * and that is not recorded yet counts at once (the extension asks again after its link came back); an ask about a site
 * the computer is asked about now waits for that prompt, and one a device's passkey answered waits for the browser's
 * word on that; else the computer is asked, and its yes is kept until the Allow is recorded or its ask ends
 * (`writeEnded`), which settles this at once, though its prompt may wait behind another. */
function writeChecked(allow: AllowState, pairing: Pairing, site: string, browser: Browser): Promise<OsAnswer> {
  const { writes } = askOf(allow, pairing.id);
  const known = writes.get(site);
  if (known === 'confirmed') return Promise.resolve('confirmed');
  if (known !== undefined) {
    if ('answer' in known) return known.answer;
    return known.signed.then((waits) => (waits ? writeChecked(allow, pairing, site, browser) : 'failed'));
  }
  const stop = new AbortController();
  const stopped = new Promise<OsAnswer>((done) =>
    stop.signal.addEventListener('abort', () => done('failed'), { once: true }),
  );
  const text = osWriteText(pairing.agent, site, browser.name, whenText(pairing.until ?? ''));
  const answer = Promise.race([osAsk(allow, text, stop.signal), stopped]).then((asked): OsAnswer => {
    const result = stop.signal.aborted ? 'failed' : asked;
    log(`${pairing.agent}: the computer's check of its first change on ${site} in ${browser.name}: ${result}`);
    // a check that was stopped left already, and another ask of the site may be in its place
    if (!stop.signal.aborted) {
      if (result === 'confirmed') writes.set(site, 'confirmed');
      else writes.delete(site);
    }
    return result;
  });
  writes.set(site, { answer, stop });
  return answer;
}

/** The ask about the first change on `site` of pairing `id` ended: a prompt still asking about it stops, and a
 * confirmation not used goes, the computer's and the passkey's. */
function writeEnded(allow: AllowState, id: string, site: string): void {
  checkEnded(allow, id, site);
  allow.asks.get(id)?.signed.delete(site);
}

/** The computer's check of it alone: its prompt stops, and its confirmation goes. */
function checkEnded(allow: AllowState, id: string, site: string): void {
  const writes = allow.asks.get(id)?.writes;
  const check = writes?.get(site);
  if (typeof check === 'object' && 'stop' in check) check.stop.abort();
  writes?.delete(site);
}

/** A device answers the ask about the first change on `site` of pairing `id` (0.23.0): a prompt of the computer's about
 * it stops, and its browser was told so once this settles. False, with nothing stopped, when the computer confirmed it
 * already: that answer was the first. An earlier Allow of the device's, whose browser said nothing yet, stands on: the
 * site may be open by it. */
export async function writeStopped(allow: AllowState, id: string, site: string): Promise<boolean> {
  const check = allow.asks.get(id)?.writes.get(site);
  if (check === undefined) return true;
  if (check === 'confirmed' || 'signed' in check) return false;
  checkEnded(allow, id, site);
  await check.answer;
  return true;
}

/** The passkey of the device that allowed pairing `id` holds over the first change on `site`, no prompt of the computer's
 * is left (`writeStopped`) and the browser is about to be asked (0.23.0): from now on it stands for the computer's check,
 * once, for the Allow that browser says is the device's (`keepWriteAllowed`). What this gives is called once the browser
 * answered: one it refused goes. One it may have taken (`mayHave`: it closed, or said nothing in time) stands until its
 * ask ends: that site may be open there, and the agent must hear it. */
export function writeSigned(allow: AllowState, id: string, site: string): (mayHave: boolean) => void {
  const { writes, signed: standing } = askOf(allow, id);
  const { promise: signed, resolve } = Promise.withResolvers<boolean>();
  const check: WriteCheck = { signed };
  writes.set(site, check);
  return (mayHave) => {
    const waits = writes.get(site) === check;
    if (waits) writes.delete(site);
    if (waits && mayHave) standing.add(site);
    resolve(waits);
  };
}

/** Pairing `id` ended: each of its first changes' asks ends with it. */
export function writesEnded(allow: AllowState, id: string): void {
  allow.untold.delete(id);
  const ask = allow.asks.get(id);
  for (const site of [...(ask?.writes.keys() ?? []), ...(ask?.signed ?? [])]) writeEnded(allow, id, site);
}

/** Sends an event of Tabrika's own to each connection of a live pairing, as the agent's CDP client hears events. */
function tellPaired(allow: AllowState, pairing: Pairing, method: string, params: Record<string, unknown>): void {
  for (const agent of allow.host.agentsOf(pairing.id)) agent.send({ method, params });
}
