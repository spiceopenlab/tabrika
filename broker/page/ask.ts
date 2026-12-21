// One link as its device holds it (0.22.0): what the computer last said of it, the browser the person picked, and their
// choices of sites, length and name, which are the computer's own Allow page's (extension/src/pairing.ts: the same
// first choice, the same narrowing, the same words). What a passkey signs is made here, of exactly what the page shows
// at the click. An ask that changed since the person last saw it never goes with the old click: Allow waits a moment, as
// it does as an ask first shows. No browser call here, so the tests run every rule in Node.
import { type DeviceAllow, NONCE_MS } from '../../extension/src/device-allow.ts';
import { nameFree } from '../../extension/src/known-agents.ts';
import {
  ARM_MS,
  choose,
  onAllow,
  onCode,
  PAGE_START,
  type PageChange,
  type PageModel,
  type PagePrompt,
  type PageView,
  pageState,
  pageView,
  typedCode,
} from '../../extension/src/pairing.ts';
import type { FAILED_WHY, TalkAsk, TalkBrowser, TalkHome, TalkTaker } from '../../src/relay/device-talk.ts';

type Of<State> = Extract<TalkAsk, { state: State }>;
export type OpenAsk = Of<'open'>;

/** Why nothing was allowed at the last try. `moved`: the ask changed while the person confirmed, so nothing was sent;
 * the rest is the computer's own word. */
export type Failed = (typeof FAILED_WHY)[number] | 'moved';

/** What the page does with the person's answer: it waits for the device's check, or for the computer. */
export type Doing = 'confirm' | 'allow' | 'refuse';

/** An open ask, with what the person did on it. `ask` is the computer's last word but why the last Allow failed, which
 * counts once (`failed`). `sees`: what of it Allow would allow, as last shown; `changed`: that
 * changed since; `numbersAt`: when its numbers came, by the page's clock. */
export interface Asked {
  ask: OpenAsk;
  /** The browser picked, by its id in this connection, and its name, which another connection knows it by. */
  browser: string;
  in: string;
  model: PageModel;
  sees: string;
  /** Everything the page shows of it, to know whether it changed. */
  shows: string;
  changed: boolean;
  numbersAt: number;
  failed?: Failed | undefined;
  doing?: Doing | undefined;
}

/** What a browser of no name is called: the computer names each. */
const NO_NAME = 'a browser on your computer';
const nameOf = (browsers: readonly TalkBrowser[], id: string): string =>
  browsers.find((each) => each.id === id)?.name ?? NO_NAME;

/** The ask as the computer's Allow page takes one, in the browser of `taker`. */
function promptOf(ask: OpenAsk, { known }: TalkTaker, browser: string, host: string): PagePrompt {
  const { link, agent, until, sites, forMs, code, triesLeft } = ask;
  const state =
    code === 'wrong' ? 'code-wrong' : known === undefined ? 'new' : code === 'none' ? 'known' : 'known-code';
  return {
    ...{ tabId: -1, link, state, agent, until, browser, host, sites, askedForMs: forMs, writeNow: true },
    taken: [],
    card: {
      calls: agent,
      ...(known === undefined ? {} : known),
      ...(triesLeft === undefined ? {} : { triesLeft }),
      ...(code === 'right' ? { matched: true } : {}),
    },
  };
}

/** The state once the computer, or the person, moved it on: a name the page proposes is checked as a typed one is. */
function checked(model: PageModel): PageModel {
  if (model.nameFor === undefined || model.nameChecked === true) return model;
  return choose(model, named(model.name ?? ''));
}

/** A new agent's name as typed, with why it is refused. The page knows no saved agent's name: the browser that takes the
 * Allow refuses one that looks like it. */
function named(name: string): PageChange {
  const check = nameFree(name, []);
  return { kind: 'name', name, why: check.ok ? undefined : check.why };
}

/** A code this device typed right before the page was loaded again: the computer says it matched, and not what it was.
 * The digits stand for it in the state, which offers Allow with a code alone, and the dots in the field. Neither is
 * sent. */
const TYPED_BEFORE = { typed: '0 0 0 0 0 0', shown: '••• •••' };
const withCode = (model: PageModel, code: OpenAsk['code']): PageModel =>
  code === 'right' && typedCode(model.typed ?? '') === undefined ? { ...model, typed: TYPED_BEFORE.typed } : model;

/** Holds Allow back for a moment, where the state offers it. */
const armed = (model: PageModel, now: number): PageModel =>
  model.offer === undefined ? model : { ...model, armsAt: now + ARM_MS };

/** What the page holds of a link once the computer said how it stands. The person's choices stay while it is the same
 * ask, and so does the browser they picked, by its name in another connection. */
export function heard(before: Asked | undefined, said: OpenAsk, home: TalkHome, host: string, now: number): Asked {
  const { failed, ...ask } = said;
  const same = before?.ask.link === ask.link ? before : undefined;
  const names = ask.takers.map(({ browser }) => nameOf(home.browsers, browser));
  const byId = ask.takers.findIndex(({ browser }) => browser === same?.browser);
  const at = Math.max(0, byId === -1 ? names.indexOf(same?.in ?? '') : byId);
  const taker = ask.takers[at];
  const name = names[at] ?? NO_NAME;
  if (taker === undefined) throw new Error('an ask no browser takes');
  const { agent, agentKey, sites, forMs, code } = ask;
  const sees = JSON.stringify([agent, agentKey, sites, forMs, name, taker.known ?? null]);
  const shows = JSON.stringify([sees, names, ask.takers.map(({ known }) => known ?? null), code]);
  const changed = same !== undefined && (same.sees !== sees || same.changed);
  const model = withCode(checked(pageState(promptOf(ask, taker, name, host), same?.model ?? PAGE_START, now)), code);
  const answered = failed !== undefined && same?.doing === 'allow';
  const numbers = (from: OpenAsk): string => JSON.stringify(from.takers.map(({ nonce }) => nonce));
  return {
    ...{ ask, browser: taker.browser, in: name, sees, shows, changed },
    model: same === undefined || same.shows !== shows ? armed(model, now) : model,
    numbersAt: same !== undefined && numbers(same.ask) === numbers(ask) ? same.numbersAt : now,
    failed: answered ? failed : same?.failed,
    doing: answered ? undefined : same?.doing,
  };
}

/** The person's change: what they saw changed and why nothing was allowed are read by then. */
const touched = (asked: Asked, model: PageModel): Asked =>
  asked.doing === undefined ? { ...asked, model, changed: false, failed: undefined } : asked;

/** The person picks a site's access, its tick, or the length, or types a new agent's name. */
export const changed = (asked: Asked, change: PageChange): Asked =>
  touched(asked, choose(asked.model, change.kind === 'name' ? named(change.name) : change));

/** Every site to Read, or off, as one press. */
export const changedAll = (asked: Asked, access: 'read' | 'off'): Asked =>
  touched(
    asked,
    asked.ask.sites.reduce((model, { host }) => choose(model, { kind: 'access', host, access }), asked.model),
  );

/** The person picks the browser: their choice of sites stays, and what that browser holds of the agent shows. */
export function picked(asked: Asked, browser: string, home: TalkHome, host: string, now: number): Asked {
  const taker = asked.ask.takers.find((each) => each.browser === browser);
  if (taker === undefined || asked.doing !== undefined) return asked;
  const name = nameOf(home.browsers, browser);
  const next = heard({ ...asked, browser, in: name }, asked.ask, home, host, now);
  return touched(next, next.model);
}

/** The person types the agent's code: once it is six digits, `send` is what to check. */
export function typed(asked: Asked, text: string): { asked: Asked; send?: string } {
  if (asked.doing !== undefined) return { asked };
  const { model, send } = onCode(asked.model, text);
  const next = { ...asked, model };
  return send?.kind === 'pairCode' ? { asked: next, send: send.typed } : { asked: next };
}

/** The page is looked at again after it changed unseen: Allow waits a moment. */
export const lookedAt = (asked: Asked, now: number): Asked => ({ ...asked, model: armed(asked.model, now) });

/** The connection the ask was heard on is lost, and what was on its way with it: the choices stay. */
export function cutOff({ doing: _doing, model: { checking: _checking, ...model }, ...asked }: Asked): Asked {
  return { ...asked, model };
}

/** Whether the numbers of the ask are too old to sign with: the page asks new ones, and Allow waits for them. */
export const isStale = ({ numbersAt }: Asked, now: number): boolean => now - numbersAt >= NONCE_MS;

/** The ask as the page draws it: the computer's Allow page's own view. */
export function viewOfAsk({ model }: Asked, now: number): PageView {
  const { code, ...view } = pageView(model, new Date(now));
  if (code === undefined) return view;
  return { ...view, code: code.value === TYPED_BEFORE.typed ? { ...code, value: TYPED_BEFORE.shown } : code };
}

/** What a press of Allow allows, as its passkey signs it: exactly what the page shows then. Undefined while Allow is off:
 * no site kept, no code yet, a name refused, an ask that just showed or changed, or numbers that are too old. */
export function allowed(asked: Asked, now: number): DeviceAllow | undefined {
  const { ask, model, browser, doing } = asked;
  const nonce = ask.takers.find((each) => each.browser === browser)?.nonce;
  if (doing !== undefined || nonce === undefined || isStale(asked, now)) return undefined;
  if (viewOfAsk(asked, now).allowOff) return undefined;
  const { send } = onAllow(model);
  if (send?.kind !== 'pairAnswer' || send.grant === undefined) return undefined;
  const { link, agent, agentKey } = ask;
  const kept = send.name === undefined ? undefined : nameFree(send.name, []);
  if (kept?.ok === false) return undefined;
  return { ...{ link, agent, agentKey, nonce, grant: send.grant }, ...(kept === undefined ? {} : { name: kept.name }) };
}
