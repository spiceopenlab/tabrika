// Keeps an installed Tabrika on its newest signed release. When an agent uses the CLI, at most every 6 hours, a folder
// that is a clean checkout of main tracking origin/main fetches the release tags and moves to the highest one above its
// own version whose signature verifies against the release keys this copy already holds (~/.tabrika/release-signers.txt,
// written by setup) and whose commit is on origin/main; setup then installs, builds and restarts the relay, and the
// relay's restart makes each browser's extension reload itself from the folder (Relay.connectExtension). A merge to main
// reaches no one until its release is signed. A folder on another branch, with changes of its own, or turned off is
// never touched.

/** How often the CLI looks for a newer release. */
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
/** The file whose presence in ~/.tabrika turns automatic updates off. */
export const OPT_OUT = 'no-auto-update';
/** The keys a release tag must be signed with: the repo's file, and the copy setup keeps in ~/.tabrika, which is the one
 * an update checks against, so a new tag can never bring its own key. */
export const SIGNERS = 'release-signers.txt';

export interface Checkout {
  /** The branch checked out, or `HEAD` when detached. */
  branch: string;
  /** The branch it tracks, e.g. `origin/main`; empty when none. */
  upstream: string;
  /** Whether it has changes of its own, committed or not, that main does not have. */
  dirty: boolean;
  /** Where origin points. */
  origin: string;
  /** Whether some of those changes are commits; undefined when not known. */
  ahead?: boolean;
}

/** The repos an installed Tabrika follows: the public one, and the private one it was prepared in. */
const TABRIKA_REPO = /^(git@github\.com:|https:\/\/github\.com\/)(spiceopenlab|Spice-Finance)\/tabrika(\.git)?$/i;

/** Why this folder is left as it is, or undefined when it may follow the releases. */
export function skipReason(checkout: Checkout, optedOut: boolean): string | undefined {
  if (optedOut) return `automatic updates are off (~/.tabrika/${OPT_OUT})`;
  if (checkout.branch !== 'main') return `the folder is on ${checkout.branch}, not main: a developer's checkout`;
  if (checkout.upstream !== 'origin/main') return 'main does not track origin/main';
  if (checkout.dirty) return 'the folder has changes of its own';
  if (!TABRIKA_REPO.test(checkout.origin)) return `origin is ${checkout.origin || 'not set'}, not spiceopenlab/tabrika`;
  return undefined;
}

/**
 * Whether a folder whose one fault is changes in its tree may be put back on its own signed release: a copy the
 * installer made (`installer`, its mark), on main tracking origin/main, with no commit of its own, and updates on. On
 * Windows an antivirus can hold a file while an update moves the tree, and the tree it leaves half moved would
 * otherwise count as changes of its own for ever.
 */
export function mayReset(
  checkout: Checkout,
  { installer, optedOut }: { installer: boolean; optedOut: boolean },
): boolean {
  return (
    installer &&
    checkout.dirty &&
    checkout.ahead === false &&
    skipReason({ ...checkout, dirty: false }, optedOut) === undefined
  );
}

/** Whether a check is due, given when the last one started (ms since the epoch) and how long to wait after one. */
export function due(lastCheck: number | undefined, now: number, every: number = CHECK_EVERY_MS): boolean {
  return lastCheck === undefined || now - lastCheck >= every || lastCheck > now;
}

type Triple = [number, number, number];

/** A version's three numbers, from `0.4.0` or a release tag `v0.4.0`; undefined for anything else. */
export function versionOf(text: string): Triple | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

const compare = (a: Triple, b: Triple): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export interface Choice {
  /** The release tag to move to; undefined when none above this copy's version can be trusted. */
  tag?: string;
  /** Each newer tag passed over, newest first, and why. */
  skipped: { tag: string; why: string }[];
}

/** The release to move to: of the tags `v<x.y.z>` above `own`, the highest that `problem` finds nothing wrong with. */
export function chooseRelease(tags: string[], own: string, problem: (tag: string) => string | undefined): Choice {
  const mine = versionOf(own);
  if (mine === undefined) return { skipped: [] };
  const newer = tags
    .map((tag) => ({ tag, version: tag.startsWith('v') ? versionOf(tag) : undefined }))
    .filter((t): t is { tag: string; version: Triple } => t.version !== undefined && compare(t.version, mine) > 0)
    .sort((a, b) => compare(b.version, a.version));
  const skipped: Choice['skipped'] = [];
  for (const { tag } of newer) {
    const why = problem(tag);
    if (why === undefined) return { tag, skipped };
    skipped.push({ tag, why });
  }
  return { skipped };
}
