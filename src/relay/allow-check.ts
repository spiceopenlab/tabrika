// The check at Allow (0.13.1), off by default (config.ts, `savedOsCheck`). While it is on, every Allow the relay records
// (a link's, here or remote, and an agent's first change on a Write site) first asks the computer: Touch ID or the login
// password on macOS, Windows Hello on Windows (os-check.ts). Turning it on asks the computer once, and turning it off
// asks it too, while it can ask.
import { hostsText, whenText } from '../../extension/src/pairing.ts';
import type { Env } from '../platform/system.ts';
import { type AllowState, askOf, type OsAnswer, showOver } from './allow-state.ts';
import type { Browser } from './browser.ts';
import { savedOsCheck, saveOsCheck } from './config.ts';
import { log } from './log.ts';
import { askOs, type OsRun, osCheckAvailable, runHelper } from './os-check.ts';
import type { Pairing } from './pairing.ts';

/** Why a remote link ended when the computer did not confirm its Allow with the check at Allow on (0.13.1): a no, 60
 * seconds with no answer, or a helper that failed. Its page says `failed`. */
export const OS_FAILED = 'the computer did not confirm its Allow';

/** What the computer's own prompt says at an Allow with the check on (0.13.1): the agent, the browser profile, the end,
 * and the sites whose second question the Allow skips (0.19.0), which this one prompt then covers. Passed to the prompt
 * as data (os-check.ts), never as code. */
export const osAllowText = (agent: string, browser: string, until: string, skipped: readonly string[] = []): string =>
  `Allow ${agent} in ${browser} until ${until}${skipped.length === 0 ? '' : `, and to change things on ${hostsText(skipped)} with no second question`}?`;

/** What the computer's prompt says at the Allow of an agent's first change on a Write site (0.13.1). */
export const osWriteText = (agent: string, site: string, browser: string, until: string): string =>
  `Allow ${agent} to change things on ${site} in ${browser} until ${until}?`;

/** What the computer's prompt says before the check at Allow is turned off (0.13.1). */
export const OS_OFF_TEXT = 'Turn off Touch ID or Windows Hello at Allow?';

/** What the computer's prompt says before the check at Allow is turned on (0.13.1): only a yes turns it on, so a computer
 * whose check cannot ask never leaves it on with every Allow refused. */
export const OS_ON_TEXT = 'Turn on Touch ID or Windows Hello at Allow?';

/** What the person is told when the check at Allow stays off after they ticked it (0.13.1). */
export const osStaysOffText = (unavailable: boolean): string =>
  `Tabrika: Ask Touch ID or Windows Hello at Allow stays off: ${unavailable ? "your computer can't ask right now" : 'your computer did not confirm it'}.`;

/** The longest end the computer's prompt names: a length past it is not one the page offers. */
const MAX_PROMPT_MS = 31 * 24 * 3_600_000;

/** When an Allow of `pairing` now would end, as the computer's prompt says it: the length the page kept when it is a
 * length at all, else the one asked. */
export function untilText(allow: AllowState, pairing: Pairing, grant: unknown): string {
  const kept = (typeof grant === 'object' && grant !== null ? grant : {}) as { forMs?: unknown };
  const forMs =
    typeof kept.forMs === 'number' && Number.isFinite(kept.forMs) && kept.forMs > 0 && kept.forMs <= MAX_PROMPT_MS
      ? kept.forMs
      : pairing.forMs;
  const now = (allow.host.options.clock ?? Date.now)();
  return whenText(new Date(now + Math.min(forMs, MAX_PROMPT_MS)).toISOString());
}

/** The sites whose second question an answer not checked yet would skip, as the computer's prompt names them: those of
 * `pairing`'s own Write sites it names, nothing else it holds (`checkAnswer` reads it whole once confirmed). */
export function skippedIn(pairing: Pairing, grant: unknown): string[] {
  const { writeNow } = (typeof grant === 'object' && grant !== null ? grant : {}) as { writeNow?: unknown };
  if (!Array.isArray(writeNow)) return [];
  return (pairing.sites ?? []).filter(({ host, write }) => write && writeNow.includes(host)).map(({ host }) => host);
}

/** How the relay runs the computer's helpers: this system's own, or the test's. */
function osHow({ host }: AllowState): { platform: NodeJS.Platform; run: OsRun; env: Env } {
  const how = host.options.osCheck ?? {};
  return { platform: how.platform ?? process.platform, run: how.run ?? runHelper, env: how.env ?? process.env };
}

/** Looks whether the computer can ask now: true, false (its own answer that it cannot, or a system with no check), or
 * `failed` (its helper did not answer). The menu's switch reads the last answer, and every connected browser profile
 * hears a change (the fresh `osCheck {on, available}`), whichever look found it. */
export function osLook(allow: AllowState): Promise<boolean | 'failed'> {
  const { check, closing, host } = allow;
  if (check.looking !== undefined) return check.looking;
  const { platform, run, env } = osHow(allow);
  const look = osCheckAvailable(platform, run, { env, signal: closing.signal })
    .catch((): 'failed' => 'failed')
    .then((can) => {
      const before = check.available === true;
      check.available = can === true;
      if (check.available !== before && !closing.signal.aborted)
        for (const each of host.browsers) host.sendPairings(each);
      return can;
    })
    .finally(() => {
      check.looking = undefined;
    });
  check.looking = look;
  return look;
}

/** Asks the computer, one prompt at a time, with `text` on its prompt: `confirmed`, `unavailable` (it says it cannot
 * ask now, and nothing was asked), or `failed` (a no, a cancel, 60 seconds with no answer, or a helper that failed).
 * `stop` ends its prompt, or skips it while it waits its turn, once what it asks about ended: then `failed`. */
export function osAsk(allow: AllowState, text: string, stop?: AbortSignal): Promise<OsAnswer> {
  const { check, closing } = allow;
  // read again after each wait: the relay may close, or what it asks about end, while it waits
  const stopped = (): boolean => closing.signal.aborted || stop?.aborted === true;
  const asked = check.turn.then(async (): Promise<OsAnswer> => {
    if (stopped()) return 'failed';
    const can = await osLook(allow);
    if (can === false) return 'unavailable';
    if (can !== true || stopped()) return 'failed';
    const { platform, run, env } = osHow(allow);
    const signal = stop === undefined ? closing.signal : AbortSignal.any([closing.signal, stop]);
    return (await askOs(text, run, { platform, env, signal })) ? 'confirmed' : 'failed';
  });
  check.turn = asked.catch(() => {});
  return asked;
}

/** Asks the computer before an Allow of the waiting link `pairing` is recorded: its page shows `confirming` while the
 * computer asks, and `unavailable` while it cannot ask, the link still waiting. After `confirmed` the `confirming` mark
 * stays until the caller recorded the Allow or gave up (`osDone`), so a second click asks nothing meanwhile. `busy`: the
 * computer is asked about this link already, one prompt per Allow; `gone`: the link or its card ended meanwhile, which
 * stops the prompt (`osEnd`). */
export async function osConfirm(
  allow: AllowState,
  pairing: Pairing,
  text: string,
): Promise<OsAnswer | 'busy' | 'gone'> {
  const { id } = pairing;
  if (allow.asks.get(id)?.over === 'confirming') return 'busy';
  const stop = new AbortController();
  const ask = askOf(allow, id);
  ask.stop = stop;
  ask.over = 'confirming';
  showOver(allow, pairing);
  const answer = await osAsk(allow, text, stop.signal);
  if (allow.asks.get(id)?.stop === stop) delete allow.asks.get(id)?.stop;
  // ended meanwhile, or the relay closes: nothing to record, and no link ends as not confirmed
  if (stop.signal.aborted || allow.closing.signal.aborted || allow.host.pairings.waitingOne(id) === undefined) {
    delete allow.asks.get(id)?.over;
    return 'gone';
  }
  if (answer === 'unavailable') {
    askOf(allow, id).over = 'unavailable';
    log(`${pairing.agent}: an Allow was not recorded: the computer cannot confirm it now`);
    showOver(allow, pairing);
    return answer;
  }
  if (answer === 'failed') delete allow.asks.get(id)?.over;
  return answer;
}

/** A confirmed Allow of link `id` was recorded, or will not be: its `confirming` mark goes. */
export function osDone(allow: AllowState, id: string): void {
  if (allow.asks.get(id)?.over === 'confirming') delete allow.asks.get(id)?.over;
}

/** Link `id`, or its card, ended: the computer's prompt about it stops, and its page's mark goes. */
export function osEnd(allow: AllowState, id: string): void {
  const ask = allow.asks.get(id);
  if (ask === undefined) return;
  delete ask.over;
  ask.stop?.abort();
  delete ask.stop;
}

/** The person ticked or unticked the switch in a browser's icon menu. On asks the computer once, and only its yes
 * turns the check on: a no, no answer, a helper that fails or a computer that cannot ask keeps it off, and the person
 * is told why, so a computer whose check cannot ask never leaves it on with every Allow refused. Off asks the computer
 * first while it can ask, and a no keeps it on; only the computer's own answer that it cannot ask turns it off with no
 * prompt, and a helper that fails keeps it on. Every browser then hears how it stands, and a link whose page said the
 * computer cannot ask shows its own state again once the check is off. */
export async function osSwitch(allow: AllowState, browser: Browser, on: unknown): Promise<void> {
  const { check, host } = allow;
  if (browser.install === '' || typeof on !== 'boolean' || check.switching) return;
  const { home } = host;
  if (on !== savedOsCheck(home)) {
    check.switching = true;
    try {
      if (on) {
        const asked = await osAsk(allow, OS_ON_TEXT);
        if (asked === 'confirmed') saveOsCheck(home, true);
        const why = asked === 'unavailable' ? 'the computer cannot ask now' : 'the computer did not confirm it';
        log(
          asked === 'confirmed'
            ? 'the check at Allow is on: the computer confirmed it'
            : `the check at Allow stays off: ${why}`,
        );
        if (asked !== 'confirmed') host.options.notify?.(osStaysOffText(asked === 'unavailable'));
      } else {
        const asked = await osAsk(allow, OS_OFF_TEXT);
        if (asked !== 'failed') saveOsCheck(home, false);
        log(
          asked === 'confirmed'
            ? 'the check at Allow is off: the computer confirmed it'
            : asked === 'unavailable'
              ? 'the check at Allow is off: the computer cannot ask now'
              : 'the check at Allow stays on: the computer did not confirm turning it off',
        );
      }
    } finally {
      check.switching = false;
    }
  }
  for (const each of host.browsers) host.sendPairings(each);
  if (savedOsCheck(home)) return;
  for (const [id, ask] of allow.asks) {
    if (ask.over !== 'unavailable') continue;
    delete ask.over;
    const pairing = host.pairings.waitingOne(id);
    if (pairing !== undefined) showOver(allow, pairing);
  }
}
