// What the consent page (pair-page.ts) runs of extension/src/pairing.ts, which the extension's own compile puts beside
// the page as pairing.js: the page states the parts it reads itself. test/pairing.test.ts holds pairing.ts to them:
// each name of `Logic` is there with its kind, and the states of `Shown` are pairing.ts's.

export type Shown =
  | 'loading'
  | 'sending'
  | 'relay-down'
  | 'ask'
  | 'allowed'
  | 'refused'
  | 'used'
  | 'expired'
  | 'unknown'
  | 'connecting'
  | 'check'
  | 'mismatch'
  | 'meeting-point-down'
  | 'stopped'
  | 'restarted'
  | 'local'
  | 'local-all'
  | 'answer-refused'
  | 'no-sites'
  | 'no-access';

/** What the background says for this tab (protocol.ts, `PairPrompt`); the page reads none of it itself. */
export type Prompt = { readonly state: Shown };

/** The page's state (pairing.ts, `PageModel`): the page reads only `shown`, and changes it only to `relay-down`. */
export type Model = { readonly shown: Shown };

/** A change the person makes (pairing.ts, `PageChange`). */
export type Change =
  | { kind: 'kept'; host: string; kept: boolean }
  | { kind: 'write'; host: string; write: boolean }
  | { kind: 'length'; forMs: number };

/** What the page draws (pairing.ts, `PageView`). */
export interface View {
  title: string;
  lead?: string;
  why?: string;
  number?: string;
  choice?: {
    sites: { host: string; kept: boolean; write: boolean; askedWrite: boolean; words: string }[];
    lengths: { ms: number; text: string }[];
    forMs: number;
    summary?: string;
  };
  detail: string;
  hint?: string;
  status?: string;
  allow?: string;
  refuse?: string;
  cancel?: boolean;
  allowOff: boolean;
  locked: boolean;
}

/** A click's outcome (pairing.ts, `PageStep`): the page after it, and the message for the background, if any. */
export interface Step {
  model: Model;
  send?: Record<string, unknown>;
}

/** The functions of pairing.ts the page runs. */
export interface Logic {
  PAGE_START: Model;
  PAGE_FINAL: readonly Shown[];
  pageState(prompt: Prompt | null, model: Model): Model;
  pageView(model: Model): View;
  choose(model: Model, change: Change): Model;
  onAllow(model: Model): Step;
  onRefuse(model: Model): Step;
  onCancel(model: Model): Step;
}
