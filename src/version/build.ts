// A short fingerprint of the code in the folder, so that newer code reaches what runs even when the version did not
// change (a rebuild, a fix on the same version). The extension carries its own in its code (scripts/build-id.ts writes
// it before each build), and the relay keeps the one of its own code from when it started: each compares with the
// folder's, and a browser restart is no help, since a browser keeps running an extension's cached code until it reloads.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/** The files under `dir` (relative to `root`) that `keep` accepts, as paths relative to `root`, sorted; never a hidden
 * one (a Finder `.DS_Store` would change the fingerprint and reload every browser for nothing). On Windows the paths'
 * parts are split by `\`. */
export function filesIn(root: string, dir: string, keep: (file: string) => boolean = () => true): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .map((file) => join(dir, file))
    .filter((file) => !file.split(/[\\/]/).some((part) => part.startsWith('.')) && keep(file))
    .filter((file) => statSync(join(root, file)).isFile())
    .sort();
}

/** The TypeScript files under `dir` (relative to `root`), as paths relative to `root`, sorted. */
export function sourcesIn(root: string, dir: string): string[] {
  return filesIn(root, dir, (file) => file.endsWith('.ts'));
}

/** The fingerprint of the files (paths relative to `root`): their names and contents, in the order given. */
export function fingerprint(root: string, files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const file of files)
    hash
      .update(file)
      .update('\0')
      .update(readFileSync(join(root, file)))
      .update('\0');
  return hash.digest('hex').slice(0, 12);
}

/** The file the build writes the extension's fingerprint into, for its code to carry. */
export const BUILD_MODULE = join('extension', 'src', 'build.ts');
/** What the compile makes of it: the fingerprint the extension in `extension/dist` really carries. */
export const BUILT_MODULE = join('extension', 'dist', 'build.js');
/** The file the build writes once the compile is done, for the relay to read: never ahead of `extension/dist`. */
export const BUILD_FILE = join('extension', 'dist', 'build.json');

/** The extension's code in the folder: its manifest, sources, pages, the design kit, icons and how they compile. */
export function extensionBuild(root: string): string {
  const files = [
    'tsconfig.json',
    join('extension', 'manifest.json'),
    join('extension', 'tsconfig.json'),
    ...filesIn(root, join('extension', 'src')),
    ...filesIn(root, join('extension', 'page')),
    ...filesIn(root, join('extension', 'kit')),
    ...filesIn(root, join('extension', 'icons')),
  ];
  return fingerprint(
    root,
    files.filter((file) => file !== BUILD_MODULE),
  );
}

/** The relay's and the command's code in the folder. */
export function relayCode(root: string): string {
  return fingerprint(root, ['package.json', ...sourcesIn(root, 'src')]);
}

/** The fingerprint compiled into `extension/dist`, if it was built. */
export function builtBuild(root: string): string | undefined {
  try {
    return /BUILD = '([0-9a-f]+)'/.exec(readFileSync(join(root, BUILT_MODULE), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/** After a compile: tells the relay the fingerprint `extension/dist` carries, all at once (a reader never sees half). */
export function writeBuildFile(root: string): string | undefined {
  const build = builtBuild(root);
  if (build === undefined) return undefined;
  const next = join(root, 'extension', 'dist', `.${basename(BUILD_FILE)}.next`);
  writeFileSync(next, `${JSON.stringify({ build })}\n`);
  renameSync(next, join(root, BUILD_FILE));
  return build;
}

/** The fingerprint the relay reads: the one `extension/dist` carries, once its compile was done. */
export function folderBuild(root: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(root, BUILD_FILE), 'utf8')) as { build?: string }).build;
  } catch {
    return undefined; // not built yet: an older extension is still asked by its version
  }
}
