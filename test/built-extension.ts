// A built extension for the tests, without the compile that CI runs apart: a copy of the extension's folder whose
// sources Node itself took the types out of, one `dist` file each, stamped with the build id its sources give.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extensionBuild, writeBuildFile } from '../src/version/build.ts';

const REPOSITORY = join(import.meta.dirname, '..');
/** The folders whose scripts the compile puts side by side in `extension/dist`. */
const SOURCES = ['src', 'page'] as const;

/** Makes `extension/dist` in this root from the sources that are there now. */
export function build(root: string): void {
  const dist = join(root, 'extension/dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(root, 'extension/src/build.ts'), `export const BUILD = '${extensionBuild(root)}';\n`);
  for (const folder of SOURCES) {
    for (const file of readdirSync(join(root, 'extension', folder))) {
      if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
      const script = stripTypeScriptTypes(readFileSync(join(root, 'extension', folder, file), 'utf8'));
      writeFileSync(join(dist, file.replace(/\.ts$/, '.js')), script.replace(/(\bfrom '\.[^']*)\.ts'/g, "$1.js'"));
    }
  }
  writeBuildFile(root);
}

/** A folder of its own that holds the extension built, and the store's files. The caller removes it. */
export function builtExtension(): string {
  const root = mkdtempSync(join(tmpdir(), 'tabrika-built-'));
  for (const each of ['tsconfig.json', 'package.json', 'store'])
    cpSync(join(REPOSITORY, each), join(root, each), { recursive: true });
  cpSync(join(REPOSITORY, 'extension'), join(root, 'extension'), {
    recursive: true,
    filter: (from) => from !== join(REPOSITORY, 'extension/dist'),
  });
  build(root);
  return root;
}
