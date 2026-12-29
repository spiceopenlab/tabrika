// What the consent page (pair-page.ts) runs of extension/src/pairing.ts, which the extension's own compile puts beside
// the page as pairing.js, and of extension/src/known-agents.ts (known-agents.js), whose name rule the page checks a new
// agent's name with: the page states the parts it reads itself. test/pairing.test.ts holds both files to them: each
// name of `Logic` and `Keys` is there with its kind, and the states of `Shown` are pairing.ts's.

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
  | 'meeting-point-down'
  | 'stopped'
  | 'restarted'
  | 'local'
  | 'local-all'
  | 'answer-refused'
  | 'no-sites'
  | 'no-access'
  | 'waiting-agent'
  | 'known'
  | 'known-code'
  | 'new'
  | 'older'
  | 'name-clash'
  | 'code-wrong'
  | 'code-locked'
  | 'signature-bad'
  | 'first-write'
  | 'confirming'
  | 'failed'
  | 'unavailable'
  | 'holding';

/** What the background says for this tab (protocol.ts, `PairPrompt`); the page reads none of it itself, and a state it
 * does not draw (one an older relay sends) pairing.ts shows as a link that can't be used. */
export type Prompt = { readonly state: string };

/** The page's state (pairing.ts, `PageModel`): the page reads only `shown`, and `checking` while the relay checks a
 * typed code, and changes it only to `relay-down`. */
export type Model = { readonly shown: Shown; readonly checking?: string | undefined };

/** One asked site's pick (pairing.ts, `SiteAccess`). */
export type Access = 'off' | 'read' | 'change';

/** A change the person makes (pairing.ts, `PageChange`). */
export type Change =
  | { kind: 'access'; host: string; access: Access }
  | { kind: 'skip'; host: string; skip: boolean }
  | { kind: 'length'; forMs: number }
  | { kind: 'name'; name: string; why?: string | undefined };

/** One asked site (pairing.ts, `SiteRow`). */
export interface SiteRow {
  host: string;
  access: Access;
  askedChange: boolean;
  note?: string;
  skip?: { text: string; ticked: boolean };
}

/** What the page draws (pairing.ts, `PageView`). */
export interface View {
  title: string;
  path?: string;
  lead?: string;
  why?: string;
  notice?: { tone: 'success' | 'warning' | 'danger'; head?: string; text: string };
  calls?: string;
  code?: { label: string; value: string; note?: string; matched: boolean; locked: boolean };
  name?: { value: string; why?: string; taken: string[]; unchecked: boolean };
  choice?: {
    sites: SiteRow[];
    words: string;
    lengths: { ms: number; text: string }[];
    forMs: number;
    length: string;
    changed?: string;
    summary?: { does: string; text: string };
  };
  detail: string;
  hint?: string;
  status?: string;
  allow?: string;
  refuse?: string;
  every?: { press: string; text: string };
  different?: string;
  cancel?: boolean;
  hub?: string;
  allowOff: boolean;
  refuseOff?: boolean;
  wakeAt?: number;
  focus?: 'code';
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
  onEvery(model: Model): Step;
  onCancel(model: Model): Step;
  onCode(model: Model, text: string): Step;
  onDifferent(model: Model): Step;
  onHub(model: Model): Step;
}

/** The function of known-agents.ts the page runs: whether a new agent's name looks like none of the saved names. */
export interface Keys {
  nameFree(name: string, agents: readonly { name: string }[]): { ok: true; name: string } | { ok: false; why: string };
}
