// The extension as the browser's store takes it (0.29.0): one zip, made on this computer and sent nowhere. A person sends
// it, with the words and pictures in store/. It holds the built extension without the `key` that gives the folder's copy
// its id (the store gives its own), and only the files that the manifest, the pages and the scripts name. The same
// sources, built by the compiler the lockfile names, make the same bytes on every computer: sorted, undated and stored as
// they are, since what a compressor makes differs from one computer to another. `pnpm run store-package` builds the
// extension, then runs this:
//   node scripts/store-package.ts [--from <code folder>] [file.zip]
// It makes no zip, and exits 1, for a file that is missing, a `key`, a script loaded from an address, a description
// longer than a store takes, or a permission with no written reason in store/permissions.md.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { crc32 } from 'node:zlib';
import { extensionBuild, folderBuild } from '../src/version/build.ts';

/** The files of a package, by their path in the extension. */
export type Files = ReadonlyMap<string, Buffer>;

const MANIFEST = 'manifest.json';
const REASONS = 'store/permissions.md';
/** The most characters of the manifest's `description` a store takes. */
const DESCRIPTION_MAX = 132;
/** What no code names and what the package must carry: the licences of the design kit and of its font. */
const LICENCES = ['kit/LICENSE', 'kit/NOTICE.md', 'kit/inter-LICENSE'] as const;

/** What this script refuses: plain lines for the person who runs it. */
export class PackageError extends Error {}

// ---- what a file names --------------------------------------------------------------------------------------------

/** An address that is not the extension's own: another scheme, or another host. An empty or `#` one is the page. */
const elsewhere = (address: string): boolean => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(address);
/** The one form in which a script loads another as it runs: a file beside it, written out. */
const LOADED = /\bimport\s*\(\s*new URL\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)\.href\s*\)/g;
const IMPORTED = /^[ \t]*(?:(?:import|export)\b[^'"`;]*?\bfrom\s*|import\s*)(['"])([^'"\n]+)\1/gm;
/** An extension's file by its path from the top, as `getURL` and `executeScript` take it. */
const FROM_THE_TOP = /(['"`])\/?((?:dist|page|icons|kit)\/[\w./-]+\.\w+)\1/g;
const IN_STYLE = /@import\s+(['"])([^'"]+)\1|url\(\s*(['"]?)([^'")]+)\3\s*\)/g;
const TAGS = /<(script|link|img|iframe|source|object|embed)\b([^>]*)>/gi;
const ADDRESS = /\b(?:src|href|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

const matches = (text: string, form: RegExp, ...groups: number[]): string[] =>
  [...text.matchAll(form)].flatMap((match) => groups.map((group) => match[group] ?? '')).filter((name) => name !== '');

/** Every string of the manifest that names a file. */
function manifestFiles(value: unknown): string[] {
  if (typeof value === 'string') return /^[\w./-]+\.(js|html|css|png|svg|woff2)$/.test(value) ? [value] : [];
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(manifestFiles) : [];
}

const tagsIn = (text: string): { tag: string; address: string | undefined }[] =>
  [...text.replace(/<!--[\s\S]*?-->/g, '').matchAll(TAGS)].map(([, tag = '', rest = '']) => {
    const found = ADDRESS.exec(rest);
    return { tag: tag.toLowerCase(), address: found?.[1] ?? found?.[2] ?? found?.[3] };
  });

/** The addresses a file loads, as it writes them. */
function addressesIn(file: string, text: string): string[] {
  if (file.endsWith('.html')) return tagsIn(text).flatMap(({ address }) => address ?? []);
  if (file.endsWith('.css')) return matches(text, IN_STYLE, 2, 4);
  if (file.endsWith('.js')) return [...matches(text, IMPORTED, 2), ...matches(text, LOADED, 2)];
  return [];
}

/** The extension's own files that a file names, by their path in the extension. */
function filesNamed(file: string, text: string): string[] {
  if (file === MANIFEST) return manifestFiles(JSON.parse(text));
  const beside = addressesIn(file, text)
    .filter((address) => !elsewhere(address) && !address.startsWith('#'))
    .map((address) => address.replace(/[?#].*$/, ''))
    .map((address) => (address.startsWith('/') ? address.slice(1) : posix.join(posix.dirname(file), address)));
  return [...beside, ...(file.endsWith('.js') ? matches(text, FROM_THE_TOP, 2) : [])].map((name) =>
    posix.normalize(name),
  );
}

// ---- the package ---------------------------------------------------------------------------------------------------

/** What the package of this code folder holds: the manifest without its `key`, and every file it leads to. Throws a
 * `PackageError` when the extension there is not built from the sources beside it, or a named file is missing. */
export function packageFiles(root: string): Files {
  const build = folderBuild(root);
  if (build === undefined || build !== extensionBuild(root)) {
    throw new PackageError(`the extension in ${root} is not built from its sources: run \`pnpm run build\` first`);
  }
  const { key: _, ...manifest } = JSON.parse(readFileSync(join(root, 'extension', MANIFEST), 'utf8')) as {
    key?: string;
  };
  const files = new Map([[MANIFEST, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)]]);
  const waiting: { file: string; by: string }[] = [
    ...LICENCES.map((file) => ({ file, by: 'the package' })),
    { file: MANIFEST, by: '' },
  ];
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const { file, by } = next;
    if (file !== MANIFEST) {
      if (files.has(file)) continue;
      const path = join(root, 'extension', file);
      if (file.startsWith('../') || !existsSync(path)) {
        throw new PackageError(`${by} names ${file}, and the extension has no such file`);
      }
      files.set(file, readFileSync(path));
    }
    const text = files.get(file)?.toString('utf8') ?? '';
    waiting.push(...filesNamed(file, text).map((name) => ({ file: name, by: file })));
  }
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Each permission's written reason, by the headings of store/permissions.md: a line `## ` and its name in backquotes. */
function reasonsIn(text: string): Map<string, string> {
  const [, ...parts] = text.replace(/\r\n/g, '\n').split(/^## `(.+)`[ \t]*$/m);
  return new Map(parts.flatMap((name, at) => (at % 2 === 0 ? [[name, parts[at + 1]?.trim() ?? ''] as const] : [])));
}

/** Why a script or a page is refused: what it runs may come from elsewhere, or cannot be told from its text. */
function remoteIn(file: string, text: string): string[] {
  const from = addressesIn(file, text).filter((address) => elsewhere(address) && !/^data:/i.test(address));
  const lines = from.map((address) => `${file} loads ${address}: the package loads its own files alone`);
  if (file.endsWith('.html') && tagsIn(text).some(({ tag, address }) => tag === 'script' && address === undefined))
    lines.push(`${file} has a script written in the page: a store refuses it`);
  if (!file.endsWith('.js')) return lines;
  const bare = matches(text, IMPORTED, 2).filter((address) => !elsewhere(address) && !/^\.{0,2}\//.test(address));
  lines.push(...bare.map((name) => `${file} imports ${name}, which is no file of the extension`));
  const literal = matches(text, LOADED, 2).length;
  if ((text.match(/\bimport\s*\(/g) ?? []).length !== literal)
    lines.push(
      `${file} loads a script this check cannot name: write \`import(new URL('./x.js', import.meta.url).href)\``,
    );
  for (const [form, what] of [
    [/https?:\/\/[^\s'"`]+\.m?js\b/, 'holds the address of a script'],
    [/\bcreateElement\(\s*['"`]script/i, 'makes a script element'],
    [/\bimportScripts\s*\(/, 'uses importScripts'],
    [/\beval\s*\(|\bnew Function\s*\(/, 'runs text as code'],
  ] as const)
    if (form.test(text) && !lines.some((line) => line.includes('loads http'))) lines.push(`${file} ${what}`);
  return lines;
}

/** Why these files are no package, a line each; `reasons` is the text of store/permissions.md. */
export function refusals(files: Files, reasons: string): string[] {
  const manifest = JSON.parse(files.get(MANIFEST)?.toString('utf8') ?? '{}') as Record<string, unknown>;
  const lines = 'key' in manifest ? [`${MANIFEST} holds a \`key\`: the store gives its copy an id of its own`] : [];
  const said = typeof manifest.description === 'string' ? manifest.description.length : 0;
  if (said > DESCRIPTION_MAX)
    lines.push(
      `the \`description\` of ${MANIFEST} is ${said} characters long: a store takes ${DESCRIPTION_MAX} at most`,
    );
  for (const [file, body] of files) lines.push(...remoteIn(file, body.toString('utf8')));
  const asked = ['permissions', 'optional_permissions', 'host_permissions', 'optional_host_permissions'].flatMap(
    (list) => (manifest[list] ?? []) as string[],
  );
  const written = reasonsIn(reasons);
  for (const name of asked)
    if (!written.get(name)) lines.push(`\`${name}\` has no reason: write it under "## \`${name}\`" in ${REASONS}`);
  for (const name of written.keys())
    if (!asked.includes(name))
      lines.push(`${REASONS} gives a reason for \`${name}\`, which the extension does not ask`);
  return lines;
}

// ---- the zip -------------------------------------------------------------------------------------------------------

/** 1 January 1980, the first day a zip can write, for every file. */
const DAY = 0x0021;
/** Names are UTF-8. */
const FLAGS = 0x0800;

/** These files as one zip: sorted by name, none compressed, with nothing of the computer or the day it was made on. */
export function zipOf(files: Files): Buffer {
  const parts: Buffer[] = [];
  const table: Buffer[] = [];
  let at = 0;
  for (const [file, body] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const name = Buffer.from(file, 'utf8');
    // what both headers say: the version that reads it, its flags, no compression, its date, its sum, its two sizes
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(FLAGS, 2);
    shared.writeUInt16LE(DAY, 8);
    shared.writeUInt32LE(crc32(body), 10);
    shared.writeUInt32LE(body.length, 14);
    shared.writeUInt32LE(body.length, 18);
    shared.writeUInt16LE(name.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), shared, name, body);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE((0o100644 << 16) >>> 0, 6); // a plain file, for its reader's own system
    rest.writeUInt32LE(at, 10);
    table.push(Buffer.from('PK\x01\x02\x14\x03', 'latin1'), shared, rest, name);
    at += 4 + shared.length + name.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(Buffer.concat(table).length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...table, end]);
}

function main(): number {
  const { values, positionals } = parseArgs({ options: { from: { type: 'string' } }, allowPositionals: true });
  const root = resolve(values.from ?? fileURLToPath(new URL('..', import.meta.url)));
  try {
    const files = packageFiles(root);
    const wrong = refusals(files, readFileSync(join(root, REASONS), 'utf8'));
    if (wrong.length > 0) throw new PackageError(wrong.join('\nstore-package: '));
    const { version } = JSON.parse(files.get(MANIFEST)?.toString('utf8') ?? '') as { version: string };
    // beside what the build made: a folder git keeps out, and that the extension itself reads by name
    const made = resolve(positionals[0] ?? join(root, 'extension', 'dist', `tabrika-${version}.zip`));
    const zip = zipOf(files);
    writeFileSync(made, zip);
    const sum = createHash('sha256').update(zip).digest('hex');
    console.log(
      `${made}\nTabrika ${version}: ${files.size} files, ${zip.length} bytes, sha256 ${sum}. Nothing was sent.`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof PackageError)) throw error;
    console.error(`store-package: ${error.message}`);
    return 1;
  }
}

const started = process.argv[1];
if (started !== undefined && import.meta.url === pathToFileURL(realpathSync(started)).href) process.exitCode = main();
