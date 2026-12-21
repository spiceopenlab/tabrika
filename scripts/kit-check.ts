// The extension's pages, and those a hub serves a device (broker/page), draw with the design kit alone (extension/kit,
// NOTICE.md there): `pnpm check` runs this.
// It refuses a kit file that differs from the hash recorded when it was copied, and a page that uses a class the kit
// lacks, a style of its own, or a colour. `node scripts/kit-check.ts --record` records the hashes after a new copy.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KIT = 'extension/kit';
/** The folders of pages, each with where its pages load the kit from: a hub serves it at /kit/. */
const PAGES: Readonly<Record<string, string>> = { 'extension/page': '../kit/', 'broker/page': '/kit/' };
const HASHES = 'hashes.json';

const kitFiles = (root: string): string[] =>
  readdirSync(join(root, KIT))
    .filter((file) => file !== HASHES && !file.startsWith('.'))
    .sort();

/** The SHA-256 of each file of the kit's folder. */
export function kitHashes(root: string): Record<string, string> {
  const hash = (file: string): string =>
    createHash('sha256')
      .update(readFileSync(join(root, KIT, file)))
      .digest('hex');
  return Object.fromEntries(kitFiles(root).map((file) => [file, hash(file)]));
}

/** The class names the kit's style files hold. */
export const kitClasses = (css: string): Set<string> =>
  new Set([...css.matchAll(/\.(sp-[a-z0-9-]+)/g)].map(([, name]) => name ?? ''));

/** Where a page draws with anything but the kit: one line each. `source` is an HTML file or a page's script. */
export function pageProblems(file: string, source: string, classes: ReadonlySet<string>, kit = '../kit/'): string[] {
  const problems = new Set<string>();
  // comments may name anything
  const text = file.endsWith('.html')
    ? source.replace(/<!--[\s\S]*?-->/g, '')
    : source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const named = [
    ...text.matchAll(/\bclass="([^"]*)"/g),
    ...text.matchAll(/\bclassName\s*\+?=\s*['"`]([^'"`]*)['"`]/g),
    ...text.matchAll(/\bclassList\.\w+\(\s*['"`]([^'"`]*)['"`]/g),
  ].flatMap(([, names = '']) => names.split(/\s+/).filter((name) => name !== ''));
  for (const name of [...named, ...[...text.matchAll(/(?<![\w-])(sp-[a-z0-9-]+)/g)].map(([, each = '']) => each)]) {
    if (!classes.has(name)) problems.add(`${file}: the kit has no class ${name}`);
  }
  if (/<style\b/i.test(text)) problems.add(`${file}: a stylesheet of its own`);
  if (/\sstyle\s*=\s*["']|\.style\b|\.cssText\b|['"]style['"]|adoptedStyleSheets/.test(text))
    problems.add(`${file}: a style of its own`);
  if (/["'`:\s]#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?|oklch)\(/i.test(text))
    problems.add(`${file}: a colour of its own`);
  for (const [, href = ''] of text.matchAll(/<link\b[^>]*\bhref="([^"]*)"/g)) {
    if (/\.css$/.test(href) && !href.startsWith(kit)) problems.add(`${file}: a stylesheet of its own (${href})`);
  }
  return [...problems];
}

/** What is wrong with the kit's copy and the pages in this folder: nothing when it is empty. */
export function kitProblems(root: string): string[] {
  const recorded = JSON.parse(readFileSync(join(root, KIT, HASHES), 'utf8')) as Record<string, string>;
  const now = kitHashes(root);
  const problems = [...new Set([...Object.keys(recorded), ...Object.keys(now)])]
    .sort()
    .filter((file) => recorded[file] !== now[file])
    .map((file) => `${KIT}/${file}: not the kit's file as it was copied`);
  const css = kitFiles(root).filter((file) => file.endsWith('.css'));
  const classes = kitClasses(css.map((file) => readFileSync(join(root, KIT, file), 'utf8')).join('\n'));
  for (const [folder, kit] of Object.entries(PAGES)) {
    const pages = readdirSync(join(root, folder)).filter(
      (file) => /\.(?:html|ts)$/.test(file) && !file.endsWith('.d.ts'),
    );
    for (const file of pages.sort()) {
      problems.push(...pageProblems(`${folder}/${file}`, readFileSync(join(root, folder, file), 'utf8'), classes, kit));
    }
  }
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  if (process.argv.includes('--record')) {
    writeFileSync(join(root, KIT, HASHES), `${JSON.stringify(kitHashes(root), null, 2)}\n`);
  }
  const problems = kitProblems(root);
  for (const problem of problems) console.error(`kit-check: ${problem}`);
  process.exit(problems.length === 0 ? 0 : 1);
}
