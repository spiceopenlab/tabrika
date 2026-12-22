// `a11y [url]`: what an assistive program would stumble on, in the shape of agent-browser 0.45's `a11y`
// (test/driver/golden/b-page.txt). agent-browser carries axe-core; this driver takes no package for it, so it runs a
// small set of checks of its own (audit.ts) and says so in the first line: a page that passes them may still fail
// axe-core. As agent-browser, it runs them apart from the page's scripts (apart.ts), which so cannot answer for them,
// and on the page itself, whichever frame `frame` chose.
import { apartFrom } from './apart.ts';
import { flagValue, strange } from './args.ts';
import { audit, type Checked, type Offender } from './audit.ts';
import { type BasicSession, pageAt } from './basics.ts';
import { Failure, oneLine, printed, refused } from './output.ts';
import type { Command } from './types.ts';

const FLAGS = { '--tags': 'value', '--selector': 'value', '-s': 'value' } as const;

/** How many elements are listed under a check; `--json` has them all. */
const LISTED = 5;

/** A check's lines: its weight, its name and what it asks, then the elements it is about. */
function checkLines(mark: string, { id, help }: Checked, nodes: readonly Offender[]): string[] {
  const more = nodes.length - LISTED;
  return [
    `[${oneLine(mark)}] ${oneLine(id)}: ${oneLine(help)} (${nodes.length} node${nodes.length === 1 ? '' : 's'})`,
    ...nodes.slice(0, LISTED).map(({ target }) => `  - ${oneLine(target)}`),
    ...(more > 0 ? [`  - and ${more} more`] : []),
  ];
}

/** What the checks came to, as it is printed. */
export function auditLines(url: string, checks: readonly Checked[]): string[] {
  const broken = checks.filter(({ violations }) => violations.length > 0);
  const unsettled = checks.filter((check) => check.unsettled.length > 0);
  return [
    `url: ${oneLine(url)}`,
    `Tabrika's own checks, not axe-core: ${checks.length}  violations: ${broken.length}  incomplete: ${unsettled.length}  passes: ${passed(checks).length}`,
    ...broken.flatMap((check) => checkLines(check.impact, check, check.violations)),
    ...unsettled.flatMap((check) => checkLines('incomplete', check, check.unsettled)),
  ];
}

const passed = (checks: readonly Checked[]) =>
  checks.filter(({ applied, violations, unsettled }) => applied && violations.length + unsettled.length === 0);

/** What `--json` says of the checks, under agent-browser's names. */
function auditData(url: string, checks: readonly Checked[]) {
  const listed = (nodesOf: (check: Checked) => Offender[]) =>
    checks
      .filter((check) => nodesOf(check).length > 0)
      .map((check) => {
        const { id, impact, help, tags } = check;
        const nodes = nodesOf(check).map(({ target, html }) => ({ html, target: [target] }));
        return { id, impact, help, tags, nodeCount: nodes.length, nodes };
      });
  const violations = listed((check) => check.violations);
  const incomplete = listed((check) => check.unsettled);
  return {
    engine: 'tabrika',
    url,
    counts: {
      inapplicable: checks.filter(({ applied }) => !applied).length,
      incomplete: incomplete.length,
      passes: passed(checks).length,
      violations: violations.length,
    },
    violations,
    incomplete,
  };
}

export const A11Y: Command = {
  flags: FLAGS,
  async run(call, session) {
    const unknown = strange(call, FLAGS);
    if (unknown !== undefined) {
      return refused(
        `Unknown flag: ${unknown}`,
        'Usage: agent-browser a11y [url] [--tags <tag1,tag2>] [--selector <css>] [--json]',
      );
    }
    const [address] = call.words;
    const tab = address === undefined ? await session.tabs.current() : await pageAt(session as BasicSession, address);
    const selector = flagValue(call, '--selector', '-s');
    const tags = flagValue(call, '--tags')
      ?.split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== '');
    const given = [selector, tags].map((value) => JSON.stringify(value) ?? 'undefined').join(', ');
    const apart = await apartFrom(tab);
    const checks = (await apart(`(${audit.toString()})(${given})`)) as Checked[] | undefined;
    if (checks === undefined) throw new Failure(`No element matches selector: ${selector}`);
    const { url } = await tab.where();
    return { ...printed(...auditLines(url, checks)), data: auditData(url, checks) };
  },
};
