// The first change on each Write site (0.13.0). A Write site keeps the Read rules until the person allows its first
// change (grant-rules.ts, `firstWritePlan`): a change an agent's tab starts there, from the site's own page, that those
// rules block raises a notification; its click opens the card in a new tab, never by itself and never in one of the
// person's own tabs. The device that allowed the pairing may answer it too (0.23.0, device-writes.ts): the first answer
// counts. The relay hears the ask and its answer, and tells the agent. A request the browser does not report blocked asks
// nothing: the site stays Read. The pairings and their rules are background.ts's.
import { PAIR_PAGE, tellPage, writeTabs } from './allow-tabs.js';
import {
  ASK_MS,
  BLOCKED,
  type FirstWriteStep,
  firstWritePlan,
  type HeldGrant,
  type WriteAnswer,
  writeAllowPlan,
  writeAskOpen,
  writeAsksStartPlan,
  writeCardAddress,
  writeCardOf,
  writeCardState,
  writeNoticeId,
  writeNoticeOf,
} from './grant-rules.js';
import type { ExtensionMessage, OsCheck, PairPrompt } from './protocol.js';

/** What the first changes need of the background (background.ts). */
export interface FirstWriteHost {
  /** The pairings the rules hold now. */
  grants(): readonly HeldGrant[];
  /** Keeps a pairing as changed, in place of its record. */
  hold(grant: HeldGrant): Promise<void>;
  /** Sets a pairing's rules on these tabs. */
  setRules(grant: HeldGrant, tabIds: readonly number[]): Promise<void>;
  /** Runs a change in the rules' turn, after the ones before it. */
  inTurn<T>(change: () => Promise<T>): Promise<T>;
  failed(error: unknown): void;
  /** Whether no agent owns, had or debugs the tab. */
  mayAnswerIn(tabId: number): Promise<boolean>;
  /** Opens a page of the extension's own in a new tab of the person's, and gives the tab. */
  openCard(url: string): Promise<number>;
  /** The relay link: whether it is up and has sent this connection's first list, and the check at Allow as last said. */
  relay(): { up: boolean; listed: boolean; osCheck: OsCheck | undefined };
  send(message: ExtensionMessage): void;
  /** How an ask stands changed (`standing`): the home page shows it (0.19.0). */
  changed(): void;
}

/** A first-write ask or answer (0.13.0). An Allow's ask to the relay (`firstWriteConfirm`, 0.13.1) goes its own way:
 * askRelay. */
type WriteEvent = Extract<ExtensionMessage, { event: 'firstWriteAsk' | 'firstWriteAnswer' }>;

/** The states of a first-write card while its ask is open: the card, the check at Allow over it, and its Allow waiting
 * for the relay (0.13.1). */
const WRITE_OPEN: readonly PairPrompt['state'][] = ['first-write', 'confirming', 'unavailable', 'holding'];
/** Those and the card whose Allow the computer did not confirm: it takes no other answer, but its ask is open, and a
 * device may still answer it (0.23.0). */
const WRITE_NOT_ENDED: readonly PairPrompt['state'][] = [...WRITE_OPEN, 'failed'];

/** How an ask still open stands once its Allow was clicked: where the Allow waits, or that it was not confirmed. */
const STANDINGS = ['confirming', 'holding', 'unavailable', 'failed'] as const;
export type WriteStanding = (typeof STANDINGS)[number];

/** A first change's ask, by pairing and site. */
type WriteAskOf = { id: string; site: string };
const writeKey = (id: string, site: string): string => `${id} ${site}`;

export class FirstWrites {
  private readonly host: FirstWriteHost;
  /** The asks and answers the relay has not heard: sent while the link was down, or before this connection's first
   * relay list (as the worker starts, before it connects), they go with that list, once, in order. An Allow also goes
   * with each `grantHeld` (heldEvent), and the relay tells the agent once per site. Kept while this worker lives. */
  private owed: WriteEvent[] = [];
  /** The Allows waiting for the relay's answer (0.13.1), by pairing and site: only an answer to an ask of this worker's
   * lifts anything, and a restart forgets them (the card asks again). */
  private readonly confirming = new Map<string, WriteAskOf>();
  /** Those the relay has not heard on this connection: held while the link was down or before its first list, or sent
   * on a link that closed before the relay answered. They go with the next connection's first list. */
  private readonly unheard = new Map<string, WriteAskOf>();
  /** How each open ask stands once its Allow was clicked, as its cards say it, for the home page, which shows it with
   * no card open (0.19.0). A restart forgets them, as it does the cards: the ask then waits for the person again. */
  private readonly standings = new Map<string, WriteStanding>();

  constructor(host: FirstWriteHost) {
    this.host = host;
  }

  /** Hears the browser's blocked requests and the clicks on its notifications, from the worker's first turn on. */
  listen(): void {
    const { host } = this;
    chrome.webRequest.onErrorOccurred.addListener(
      ({ tabId, method, url, initiator, error }) => {
        // most failed requests are none of a pairing's: they cost nothing more than this
        if (error !== BLOCKED || tabId < 0 || /^(get|head|options)$/i.test(method)) return;
        host
          .inTurn(async () => {
            const now = Date.now();
            const grant = host.grants().find((each) => each.tabIds.includes(tabId) && Date.parse(each.until) > now);
            if (grant === undefined) return;
            await this.apply(grant.id, firstWritePlan(grant, { tabId, method, url, initiator, error }, now));
          })
          .catch(host.failed);
      },
      { urls: ['<all_urls>'] },
    );

    chrome.notifications.onClicked.addListener((noticeId) => {
      const asked = writeNoticeOf(noticeId);
      if (asked === undefined) return;
      void chrome.notifications.clear(noticeId).catch(() => false);
      host.inTurn(() => this.openCard(asked.id, asked.site)).catch(host.failed);
    });
  }

  /** Sends an ask or an answer to the relay, or keeps it for the next connection's first list. */
  private send(message: WriteEvent): void {
    const { up, listed } = this.host.relay();
    if (!up || !listed) this.owed.push(message);
    else this.host.send(message);
  }

  /** This connection's first relay list came: the asks and answers it owes go now. */
  sendOwed(): void {
    const { owed } = this;
    this.owed = [];
    for (const message of owed) this.host.send(message);
  }

  /** The first-write card of an open ask, in a new tab of its own in the last window the person used, from a click on
   * its notification; the card already open comes to the front instead. Nothing once the ask ended. */
  private async openCard(id: string, site: string): Promise<void> {
    const grant = this.held(id);
    if (grant === undefined || !writeAskOpen(grant, site) || !(Date.parse(grant.until) > Date.now())) return;
    for (const [tabId, card] of writeTabs) {
      if (card.id !== id || card.site !== site || !WRITE_OPEN.includes(card.prompt.state)) continue;
      await chrome.tabs.update(tabId, { active: true });
      return;
    }
    // its address names its ask, so that the card reads how it stands after a restart (restoreCard)
    const tabId = await this.host.openCard(writeCardAddress(PAIR_PAGE, id, site));
    const prompt: PairPrompt = { tabId, link: '', state: 'first-write', agent: grant.agent, until: grant.until, site };
    writeTabs.set(tabId, { id, site, prompt });
    await tellPage(prompt);
  }

  /** The person clicked Allow or Refuse on a first-write card (checked again: no agent owns, had or debugs its tab): the
   * answer goes through the plan once, and the card says how the ask ended, also when it ended before the click. */
  async cardAnswer(tabId: number, allow: boolean): Promise<boolean> {
    const card = writeTabs.get(tabId);
    if (card === undefined || card.prompt.state !== 'first-write' || !(await this.host.mayAnswerIn(tabId)))
      return false;
    await this.host.inTurn(() => this.take(card.id, card.site, allow));
    return true;
  }

  /** The person's answer from the home page (0.19.0), which background.ts takes only from that page: the card's own, once,
   * and only while the ask they saw (the one that ends at `until`) waits for them; whether it was taken. Its
   * notification goes, as at its click. */
  homeAnswer(id: string, site: string, until: string, allow: boolean): Promise<boolean> {
    return this.host.inTurn(async () => {
      const ask = this.held(id)?.writeAsks.find((each) => each.site === site && each.answer === undefined);
      if (ask === undefined || Date.parse(until) !== ask.at + ASK_MS) return false;
      if (this.standings.has(writeKey(id, site))) return false;
      await chrome.notifications.clear(writeNoticeId(id, site)).catch(() => false);
      await this.take(id, site, allow);
      return true;
    });
  }

  /** The answer of the device that allowed pairing `id` (0.23.0), called `by`, once device-writes.ts checked it: it counts
   * in the rules' turn as a click on the card does, once, and the cards say where it came from. Its passkey stands for
   * the computer's own check, so an Allow asks the relay nothing. `mayAnswer` is read in that turn: the wait for it may
   * have changed what was checked. Whether it counted. */
  deviceAnswer(
    id: string,
    site: string,
    allow: boolean,
    by: string,
    mayAnswer: () => Promise<boolean>,
  ): Promise<boolean> {
    return this.host.inTurn(
      async () => (await mayAnswer()) && (await this.answer(id, site, allow ? 'allow' : 'refuse', by)),
    );
  }

  /** How the ask about `site` in pairing `id` stands since its Allow was clicked; undefined while it waits for the
   * person. */
  standing(id: string, site: string): WriteStanding | undefined {
    return this.standings.get(writeKey(id, site));
  }

  /** Allow or Refuse, in the rules' turn. */
  private async take(id: string, site: string, allow: boolean): Promise<void> {
    // an Allow always asks the relay first, which answers at once while its check at Allow is off (0.13.1)
    if (allow) {
      await this.askRelay(id, site);
      return;
    }
    if (await this.answer(id, site, 'refuse')) return;
    await this.showCards(id, site, writeCardState(this.held(id), site, Date.now()));
  }

  /** A first-write card whose tab the worker no longer knows (the worker restarted, or the extension or the browser
   * did), read again from the ask its address names (in the rules' turn, after the pairings were read at start): an open
   * ask may still be answered there; else the card says how it ended, never a lost link. A card the worker knows
   * stays. */
  restoreCard(tabId: number, url: string | undefined): Promise<PairPrompt | null> {
    return this.host.inTurn(async () => {
      const known = writeTabs.get(tabId);
      if (known !== undefined) return known.prompt;
      const named = writeCardOf(url, PAIR_PAGE);
      if (named === undefined) return null;
      const grant = this.held(named.id);
      const prompt: PairPrompt = {
        tabId,
        link: '',
        state: writeCardState(grant, named.site, Date.now()),
        site: named.site,
        ...(grant === undefined ? {} : { agent: grant.agent, until: grant.until }),
      };
      writeTabs.set(tabId, { id: named.id, site: named.site, prompt });
      return prompt;
    });
  }

  /** An answer to the ask about `site` in pairing `id`, given on the device `by` if any, or the end of its 5 minutes (in
   * the rules' turn): whether it counted. */
  async answer(id: string, site: string, answer: WriteAnswer['answer'], by?: string): Promise<boolean> {
    const grant = this.held(id);
    if (grant === undefined) return false;
    const steps = firstWritePlan(grant, { site, answer }, Date.now());
    await this.apply(id, steps, by);
    return steps.length > 0;
  }

  /** The open asks of a pairing as the worker starts, in the rules' turn: they end, or wait again (writeAsksStartPlan). */
  async start(grant: HeldGrant, now: number): Promise<void> {
    await this.apply(grant.id, writeAsksStartPlan(grant, now));
  }

  /** The pairing the rules hold now, by its id. */
  private held(id: string): HeldGrant | undefined {
    return this.host.grants().find((each) => each.id === id);
  }

  /** Applies a first-write plan's steps in order (in the rules' turn); one that fails does not stop the next. `by`: the
   * device whose answer they are of. */
  private async apply(id: string, steps: readonly FirstWriteStep[], by?: string): Promise<void> {
    for (const step of steps) {
      await this.applyStep(id, step, by).catch((error: unknown) =>
        console.warn('tabrika: a step of a first-write ask failed:', error),
      );
    }
  }

  private async applyStep(id: string, step: FirstWriteStep, by: string | undefined): Promise<void> {
    if ('hold' in step) {
      await this.host.hold(step.hold);
    } else if ('setRules' in step) {
      const grant = this.held(step.setRules.id);
      if (grant !== undefined) await this.host.setRules(grant, step.setRules.tabIds);
    } else if ('wait' in step) {
      await chrome.alarms.create(writeNoticeId(id, step.wait.site), { when: step.wait.when });
    } else if ('ask' in step) {
      const noticeId = writeNoticeId(id, step.ask.site);
      await chrome.alarms.create(noticeId, { when: Date.now() + ASK_MS });
      this.send({ event: 'firstWriteAsk', pairing: id, site: step.ask.site });
      await chrome.notifications.create(noticeId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/128.png'),
        title: 'Tabrika',
        message: step.ask.text,
        requireInteraction: true,
      });
    } else {
      const { site } = step.notify;
      const allowed = step.notify.event === 'Tabrika.firstWriteAllowed';
      const reason = step.notify.event === 'Tabrika.firstWriteRefused' ? step.notify.reason : undefined;
      const noticeId = writeNoticeId(id, site);
      await chrome.alarms.clear(noticeId).catch(() => false);
      await chrome.notifications.clear(noticeId).catch(() => false);
      const why = {
        ...(reason === undefined ? {} : { reason }),
        ...(by === undefined ? {} : { device: true as const }),
      };
      // the ask ended: an Allow still waiting for the relay's answer about it waits no more
      this.confirming.delete(writeKey(id, site));
      this.unheard.delete(writeKey(id, site));
      this.send({ event: 'firstWriteAnswer', pairing: id, site, allow: allowed, ...why });
      await this.showCards(id, site, allowed ? 'allowed' : reason === 'refused' ? 'refused' : 'expired', by);
    }
  }

  /** The first-write cards of the ask about `site` in pairing `id` (all of a pairing's with no site) say how it ended;
   * also while the computer is asked, or cannot ask, about its Allow (0.13.1); `by`, the device it was answered on. */
  private async showCards(
    id: string,
    site: string | undefined,
    state: PairPrompt['state'],
    by?: string,
  ): Promise<void> {
    this.stand(id, site, state);
    const open = by === undefined ? WRITE_OPEN : WRITE_NOT_ENDED;
    for (const card of writeTabs.values()) {
      if (card.id !== id || (site !== undefined && card.site !== site) || !open.includes(card.prompt.state)) continue;
      card.prompt = { ...card.prompt, state, ...(by === undefined ? {} : { by }) };
      await tellPage(card.prompt);
    }
  }

  /** Keeps how an ask stands, for the home page: nothing once it ended, or waits for the person again. */
  private stand(id: string, site: string | undefined, state: PairPrompt['state']): void {
    const standing = STANDINGS.find((each) => each === state);
    if (site !== undefined && standing !== undefined) this.standings.set(writeKey(id, site), standing);
    else if (site !== undefined) this.standings.delete(writeKey(id, site));
    else for (const key of this.standings.keys()) if (key.startsWith(`${id} `)) this.standings.delete(key);
    this.host.changed();
  }

  /** Allow on a first-write card (0.13.1), in the rules' turn: the card holds the Allow, and nothing is lifted until the
   * relay answers (relayAnswered), at once while its check at Allow is off; the relay is asked now when the link is up and
   * has sent this connection's first list, else with that list (writeAllowPlan). With a relay older than 0.13.1, which
   * has no check, the Allow counts as it did there. One whose ask ended says how. */
  private async askRelay(id: string, site: string): Promise<void> {
    const key = writeKey(id, site);
    const grant = this.held(id);
    const { up, listed, osCheck } = this.host.relay();
    const plan = writeAllowPlan({ up, listed }, osCheck);
    if (grant === undefined || !writeAskOpen(grant, site) || plan.kind === 'allow') {
      this.confirming.delete(key);
      this.unheard.delete(key);
      if (plan.kind === 'allow' && (await this.answer(id, site, 'allow'))) return;
      await this.showCards(id, site, writeCardState(grant, site, Date.now()));
      return;
    }
    this.confirming.set(key, { id, site });
    await this.showCards(id, site, plan.state);
    if (plan.kind === 'hold') {
      this.unheard.set(key, { id, site });
      return;
    }
    this.unheard.delete(key);
    this.host.send({ event: 'firstWriteConfirm', pairing: id, site });
  }

  /** This connection's first list came (0.13.1): each first-write Allow held for the relay asks it now, in the rules'
   * turn. */
  async sendHeldConfirms(): Promise<void> {
    for (const { id, site } of [...this.unheard.values()]) await this.askRelay(id, site);
  }

  /** The relay link closed (0.13.1), in the rules' turn: each first-write Allow it was asked about and has not answered
   * is held for the next connection, and its card says it waits. */
  async holdConfirms(): Promise<void> {
    for (const [key, ask] of this.confirming) {
      if (this.unheard.has(key)) continue;
      this.unheard.set(key, ask);
      await this.showCards(ask.id, ask.site, 'holding');
    }
  }

  /** How the computer answered the check at Allow of a first change (0.13.1), in the rules' turn: confirmed lifts the
   * Read rules as an Allow does; failed lifts nothing, the card says so, and the ask ends as with no answer once its 5
   * minutes pass; unavailable keeps the ask open, and its card says how to turn the check off. Only for an ask this
   * worker sent. */
  async relayAnswered(id: string, site: string, result: unknown): Promise<void> {
    const key = writeKey(id, site);
    this.unheard.delete(key);
    if (!this.confirming.delete(key)) return;
    if (result === 'confirmed') {
      if (await this.answer(id, site, 'allow')) return;
      await this.showCards(id, site, writeCardState(this.held(id), site, Date.now()));
      return;
    }
    if (result === 'unavailable') {
      await this.showCards(id, site, 'unavailable');
      return;
    }
    await this.showCards(id, site, 'failed');
  }

  /** The first-write cards that said the computer cannot ask show their ask again once the check is off (0.13.1), in the
   * rules' turn; one whose ask ended says how. */
  async cardsAgain(): Promise<void> {
    for (const [key, standing] of this.standings) if (standing === 'unavailable') this.standings.delete(key);
    this.host.changed();
    for (const card of writeTabs.values()) {
      if (card.prompt.state !== 'unavailable') continue;
      card.prompt = { ...card.prompt, state: writeCardState(this.held(card.id), card.site, Date.now()) };
      await tellPage(card.prompt);
    }
  }

  /** A pairing's record goes: its open asks end with it, their notifications and waits too, and its cards say its access
   * ended. The agent's connections end with the pairing: it is told nothing more. */
  async ended(grant: HeldGrant): Promise<void> {
    for (const [key, ask] of this.confirming) {
      if (ask.id !== grant.id) continue;
      this.confirming.delete(key);
      this.unheard.delete(key);
    }
    for (const ask of grant.writeAsks) {
      if (ask.answer !== undefined) continue;
      const noticeId = writeNoticeId(grant.id, ask.site);
      await chrome.alarms.clear(noticeId).catch(() => false);
      await chrome.notifications.clear(noticeId).catch(() => false);
    }
    await this.showCards(grant.id, undefined, 'unknown');
  }
}
