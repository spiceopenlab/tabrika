// Tabrika's version: package.json's, which the extension's manifest repeats and CHANGELOG.md describes. The relay, the
// CLI and the extension each report theirs, so `tabrika status` can tell a browser running an older extension, or a
// relay started from older code, apart from the code on disk (src/cli/main.ts).
import { readFileSync } from 'node:fs';

export const VERSION: string = (
  JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

export type Part = 'major' | 'minor' | 'patch';
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
/** The files that ship (the code, the extension and the skill, and the id of the store's copy, which setup trusts): a
 * change to one needs a new version, and so reaches every computer. */
const SHIPPED = /^((src|extension|skills|installer)\/|store\/id\.txt$)/;
/** The pin of an install line, `npx --yes tabrika@<version>`; a tag such as `latest` is a pin that never matches. */
const PIN = /(npx(?:\.cmd)? --yes tabrika@)([^\s`'"]+)/g;
/** The skill's file, and the most bytes it may have: an agent reads all of it each time. Checked until SKILL_UNTIL. */
const SKILL = 'skills/tabrika/SKILL.md';
export const SKILL_MAX = 16_000;
export const SKILL_UNTIL = '2027-06-30';
/** The commit subjects a changelog lists: features, fixes and speed. */
const LISTED = /^(feat|fix|perf)(\([^)]*\))?!?: (.+)$/;

function parts(version: string): [number, number, number] {
  const match = SEMVER.exec(version);
  if (!match) throw new Error(`not a version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compares two versions: negative when `a` is older. */
export function compare(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export function next(version: string, part: Part): string {
  const [major, minor, patch] = parts(version);
  if (part === 'major') return `${major + 1}.0.0`;
  if (part === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/** The version a JSON file's text declares. */
export function declared(json: string): string {
  return (JSON.parse(json) as { version?: string }).version ?? '';
}

/** The JSON text with its version replaced, everything else as written. */
export function withVersion(json: string, version: string): string {
  const replaced = json.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
  if (declared(replaced) !== version) throw new Error('no "version" field to set');
  return replaced;
}

/** The version of pnpm a package.json's `packageManager` names, `pnpm@<version>`; undefined when it names none. */
export function pnpmVersion(json: string): string | undefined {
  const { packageManager = '' } = JSON.parse(json) as { packageManager?: string };
  return /^pnpm@(\d+\.\d+\.\d+)(?:\+|$)/.exec(packageManager)?.[1];
}

/** The pnpm a package.json depends on, as it says it. */
const pnpmDependency = (json: string): string | undefined =>
  (JSON.parse(json) as { dependencies?: Record<string, string> }).dependencies?.pnpm;

/** The versions the install lines of a text pin, in order: each `npx --yes tabrika@<version>`, or
 * `npx.cmd` as PowerShell runs it. */
export function pinned(text: string): string[] {
  return [...text.matchAll(PIN)].map((match) => match[2] ?? '');
}

/** The text with every install line's pin set to `version`, everything else as written. */
export function withPins(text: string, version: string): string {
  return text.replace(PIN, `$1${version}`);
}

/** The release tags (`v<x.y.z>`, as `refs/tags/<tag>` lines, alone or after a hash and a tab as `git ls-remote`
 * prints them) that have no release page yet, oldest first. */
export function withoutPage(lsRemote: string, pages: string[]): string[] {
  const have = new Set(pages);
  const tags = [...lsRemote.matchAll(/(?:^|\t)refs\/tags\/(v\d+\.\d+\.\d+)$/gm)].map((match) => match[1] ?? '');
  return [...new Set(tags)].filter((tag) => !have.has(tag)).sort((a, b) => compare(a.slice(1), b.slice(1)));
}

/** The changelog's lines for a version: the list under its `## <version>` heading, or undefined without a heading. */
export function section(changelog: string, version: string): string | undefined {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line === `## ${version}` || line.startsWith(`## ${version} `));
  if (start < 0) return undefined;
  const end = lines.findIndex((line, at) => at > start && line.startsWith('## '));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

/** The changelog with a new version's section on top: one line per feature, fix or speed commit since the last one. */
export function withSection(changelog: string, version: string, date: string, subjects: string[]): string {
  const items = subjects.flatMap((subject) => {
    const text = LISTED.exec(subject)?.[3];
    return text === undefined ? [] : [`- ${text.charAt(0).toUpperCase()}${text.slice(1)}`];
  });
  const block = `## ${version} (${date})\n\n${items.join('\n')}\n\n`;
  const first = changelog.indexOf('\n## ');
  return first < 0
    ? `${changelog.trimEnd()}\n\n${block}`
    : `${changelog.slice(0, first + 1)}${block}${changelog.slice(first + 1)}`;
}

export interface Release {
  packageJson: string;
  manifest: string;
  /** installer/package.json, when there is one. */
  installer?: string;
  changelog: string;
  /** The files whose install lines pin a version (the READMEs, the install pages and the skill), by path: each must
   * pin package.json's. */
  pins?: Record<string, string>;
  /** The branch this change merges into: its version and the files the change touches. */
  base?: { packageJson: string; changed: string[] };
  /** The day of the check, YYYY-MM-DD: today's when it is not given. */
  today?: string;
}

/** What stops this tree from being a release: each line says what to do. */
export function problems({
  packageJson,
  manifest,
  installer,
  changelog,
  pins,
  base,
  today = new Date().toISOString().slice(0, 10),
}: Release): string[] {
  const version = declared(packageJson);
  const found: string[] = [];
  if (!SEMVER.test(version)) found.push(`package.json's version "${version}" is not major.minor.patch.`);
  if (declared(manifest) !== version) {
    found.push(
      `extension/manifest.json says ${declared(manifest)} and package.json ${version}: run \`pnpm run bump\`.`,
    );
  }
  if (installer !== undefined && declared(installer) !== version) {
    found.push(
      `installer/package.json says ${declared(installer)} and package.json ${version}: run \`pnpm run bump\`.`,
    );
  }
  // Tabrika runs its own pnpm (src/platform/pnpm.ts), and the installer its own: both the one this repository uses.
  const pnpm = pnpmVersion(packageJson);
  for (const [file, json] of [
    ['package.json', packageJson],
    ['installer/package.json', installer],
  ] as const) {
    if (json === undefined) continue;
    const own = pnpmDependency(json);
    if (own !== pnpm)
      found.push(
        `${file} depends on pnpm ${own ?? '(none)'} and package.json's packageManager is pnpm@${pnpm ?? '(none)'}: give it exactly that version.`,
      );
  }
  for (const [file, text] of Object.entries(pins ?? {})) {
    const says = pinned(text);
    const other = says.find((pin) => pin !== version);
    if (says.length === 0) {
      found.push(`${file} has no \`npx --yes tabrika@${version}\` install line: pin the version it installs.`);
    } else if (other !== undefined) {
      found.push(
        `${file} says npx --yes tabrika@${other} and package.json ${version}: run \`pnpm run bump\` (never @latest).`,
      );
    }
  }
  const skill = Buffer.byteLength(pins?.[SKILL] ?? '');
  if (skill > SKILL_MAX && today <= SKILL_UNTIL) {
    found.push(
      `${SKILL} is ${skill} bytes, more than ${SKILL_MAX}: say it in the command's help or errors, or in a file of references/.`,
    );
  }
  const notes = section(changelog, version);
  if (notes === undefined) found.push(`CHANGELOG.md has no "## ${version}" section.`);
  else if (!notes.split('\n').some((line) => line.startsWith('- '))) {
    found.push(`CHANGELOG.md's ${version} section lists no change: write one "- " line per change.`);
  }
  if (base !== undefined && found.length === 0) {
    const was = declared(base.packageJson);
    const ships = base.changed.some((file) => SHIPPED.test(file));
    if (compare(version, was) < 0) found.push(`the version went back, from ${was} to ${version}.`);
    else if (ships && version === was) {
      found.push(
        `this change ships code and keeps version ${was}: run \`pnpm run bump patch\` (a fix), minor (a feature) or major.`,
      );
    }
  }
  return found;
}
