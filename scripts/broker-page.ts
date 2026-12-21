// What a hub serves a device (broker/page) as one committed module, broker/src/page.generated.ts, so that a hub deploys
// with no build step and no dependency. Each script is its TypeScript with the types taken out by Node itself, each
// import of `./x.ts` or `../../src/relay/x.ts` pointed at the `./x.js` served beside it, and the kit's style files and
// font come from extension/kit as they are, as do the manifest and the icons a phone keeps on its Home Screen (0.24.0).
// `node scripts/broker-page.ts` writes the module; with `--check` (`pnpm check` runs it) it exits 1 when the committed
// one is not what the sources make. The module is the same on every computer: sorted, with one form of line ending.
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface PageFile {
  type: string;
  body: string;
  base64?: true;
}
export type PageFiles = Record<string, PageFile>;

const KIT = 'extension/kit';
export const GENERATED = 'broker/src/page.generated.ts';
/** The pages, by their addresses: an invite's; the device's own; an agent's link's, which has no script, and the one its
 * button opens (the hub serves these two at `/pair/<id>` and `/pair/<id>?here=1`). */
const PAGES: Readonly<Record<string, string>> = {
  '/add': 'broker/page/add.html',
  '/device': 'broker/page/device.html',
  '/pair': 'broker/page/pair.html',
  '/here': 'broker/page/here.html',
};
/** The scripts of the pages anybody may open, and the one that shows a notification with no page open. They import
 * nothing: every module is served to a signed-in person alone. */
const PUBLIC_SCRIPTS: Readonly<Record<string, string>> = {
  '/add.js': 'broker/page/add.ts',
  '/here.js': 'broker/page/here.ts',
  '/push.js': 'broker/page/push.ts',
};
/** What a phone reads to keep the page on its Home Screen, with no sign-in: its browser asks for it without one. */
const MANIFEST = '/app.webmanifest';
const MANIFEST_FILE = 'broker/page/app.webmanifest';
const ICONS = 'broker/page/icons';
/** Where the device's page has its modules served, and the first of them. */
const MODULES = '/device/';
const FIRST_MODULE = 'broker/page/device.ts';

const HTML = 'text/html; charset=utf-8';
const SCRIPT = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const FONT = 'font/woff2';
const PNG = 'image/png';
const APP = 'application/manifest+json';

/** What this script refuses: one plain line for the person who runs it. */
export class PageError extends Error {}

/** A file's text with one form of line ending, whatever the checkout made of it. */
const textOf = (root: string, file: string): string => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');

/** The imports of a script whose types are out: the words before the address, its quote, the address. */
const IMPORTS = /^([ \t]*(?:import|export)\b[^'"`;]*?\bfrom\s*|[ \t]*import\s*)(['"])([^'"\n]*)\2/gm;
const withoutComments = (script: string): string =>
  script.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

/** The file of this repository an import names, or a refusal: a page can load only what the hub serves it. */
function importedFile(root: string, file: string, address: string): string {
  if (address.startsWith('node:')) throw new PageError(`${file} imports ${address}: a browser has no such module`);
  if (!/^\.{1,2}\//.test(address) || !address.endsWith('.ts')) {
    throw new PageError(`${file} imports ${address}: a hub serves only TypeScript files of this repository`);
  }
  const named = posix.join(posix.dirname(file), address);
  if (named.startsWith('../') || !existsSync(join(root, named))) {
    throw new PageError(`${file} imports ${address}: there is no such file in this repository`);
  }
  return named;
}

/** A script as it is served, and the files it imports. */
function scriptOf(root: string, file: string): { body: string; imports: string[] } {
  const imports: string[] = [];
  const stripped = stripTypeScriptTypes(textOf(root, file));
  if (/\bimport\s*\(/.test(withoutComments(stripped))) {
    throw new PageError(`${file} imports something as it runs: name each file at its top`);
  }
  const body = stripped.replace(IMPORTS, (_all, words: string, quote: string, address: string) => {
    const named = importedFile(root, file, address);
    imports.push(named);
    return `${words}${quote}./${basename(named, '.ts')}.js${quote}`;
  });
  return { body, imports };
}

/** The device's page's modules, from the first one on: each once, under its own name. */
function modules(root: string): PageFiles {
  const files: PageFiles = {};
  const from = new Map<string, string>();
  const waiting = [FIRST_MODULE];
  for (let file = waiting.pop(); file !== undefined; file = waiting.pop()) {
    const at = `${MODULES}${basename(file, '.ts')}.js`;
    const held = from.get(at);
    if (held === file) continue;
    if (held !== undefined) throw new PageError(`${held} and ${file} would both be served at ${at}: rename one`);
    from.set(at, file);
    const { body, imports } = scriptOf(root, file);
    files[at] = { type: SCRIPT, body };
    waiting.push(...imports);
  }
  return files;
}

/** The kit's style files and its font. */
function kit(root: string): PageFiles {
  const files: PageFiles = {};
  for (const file of readdirSync(join(root, KIT))) {
    if (file.startsWith('.')) continue;
    if (file.endsWith('.css')) files[`/kit/${file}`] = { type: CSS, body: textOf(root, `${KIT}/${file}`) };
    if (file.endsWith('.woff2')) {
      files[`/kit/${file}`] = {
        type: FONT,
        body: readFileSync(join(root, KIT, file)).toString('base64'),
        base64: true,
      };
    }
  }
  return files;
}

/** The page's icons, each named by its size. */
function icons(root: string): PageFiles {
  const files: PageFiles = {};
  for (const file of readdirSync(join(root, ICONS))) {
    if (!file.endsWith('.png')) continue;
    files[`/icons/${file}`] = {
      type: PNG,
      body: readFileSync(join(root, ICONS, file)).toString('base64'),
      base64: true,
    };
  }
  return files;
}

/** The addresses a manifest names: the page it opens, and its icons. */
function namedIn(text: string): string[] {
  try {
    const { start_url: start, icons: drawn } = JSON.parse(text) as { start_url: string; icons: { src: string }[] };
    return [start, ...drawn.map(({ src }) => src)];
  } catch {
    throw new PageError(`${MANIFEST_FILE} is not a manifest with a page and icons`);
  }
}

/** All a hub serves a device, by address, sorted. */
export function pageFiles(root: string): PageFiles {
  const files: PageFiles = { ...modules(root), ...kit(root), ...icons(root) };
  const manifest = textOf(root, MANIFEST_FILE);
  files[MANIFEST] = { type: APP, body: manifest };
  for (const [at, file] of Object.entries(PUBLIC_SCRIPTS)) {
    const { body, imports } = scriptOf(root, file);
    if (imports.length > 0)
      throw new PageError(`${file} imports ${imports[0]}: it is public, and what it imports is not`);
    files[at] = { type: SCRIPT, body };
  }
  for (const [at, file] of Object.entries(PAGES)) files[at] = { type: HTML, body: textOf(root, file) };
  for (const [at, file] of Object.entries(PAGES)) {
    for (const [, asked = ''] of (files[at]?.body ?? '').matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="([^"]*)"/g)) {
      if (!Object.hasOwn(files, asked)) throw new PageError(`${file} loads ${asked}, which the hub does not serve`);
    }
  }
  for (const asked of namedIn(manifest)) {
    if (!Object.hasOwn(files, asked)) {
      throw new PageError(`${MANIFEST_FILE} names ${asked}, which the hub does not serve`);
    }
  }
  const sorted = Object.keys(files).sort();
  return Object.fromEntries(sorted.map((at) => [at, files[at] as PageFile]));
}

/** The module that carries the files. */
export function pageModule(files: PageFiles): string {
  const entry = ([at, { type, body, base64 }]: [string, PageFile]): string =>
    `  ${JSON.stringify(at)}: {\n    type: ${JSON.stringify(type)},\n${base64 ? '    base64: true,\n' : ''}    body: ${JSON.stringify(body)},\n  },\n`;
  return `// Written by \`node scripts/broker-page.ts\` from broker/page, the modules it imports and extension/kit (its NOTICE.md
// names the kit's and the font's licences): never edit it here. \`pnpm check\` refuses it when it is stale.
export interface PageFile {
  type: string;
  body: string;
  /** The body is bytes, in base64. */
  base64?: true;
}

/** Every file a hub serves a device, by the address it is served at. */
export const PAGE_FILES: Readonly<Record<string, PageFile>> = {
${Object.entries(files).map(entry).join('')}};
`;
}

/** Whether the committed module is what the sources make. */
export const isFresh = (root: string): boolean =>
  existsSync(join(root, GENERATED)) && textOf(root, GENERATED) === pageModule(pageFiles(root));

// Node names this file by its real path, and the command line maybe by a link to it: a check that saw two files would pass
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  try {
    if (!process.argv.includes('--check')) writeFileSync(join(root, GENERATED), pageModule(pageFiles(root)));
    else if (!isFresh(root)) {
      throw new PageError(`${GENERATED} is not what broker/page makes now: run \`node scripts/broker-page.ts\``);
    }
  } catch (error) {
    if (!(error instanceof PageError)) throw error;
    console.error(`broker-page: ${error.message}`);
    process.exit(1);
  }
}
