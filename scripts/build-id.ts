// The extension's code fingerprint, around each compile (`pnpm run build`, `pnpm run setup`):
// - before it, `node scripts/build-id.ts` writes extension/src/build.ts, which the extension's code carries and sends
//   the relay (`pnpm check` runs only this step, so that the code typechecks);
// - after it, `node scripts/build-id.ts --built` writes extension/dist/build.json from what the compile made, which the
//   relay reads to tell an extension that runs other code to reload itself. It is never ahead of extension/dist: a
//   relay that read a fingerprint the compile had not made yet would ask for a reload that cannot bring it.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_MODULE, extensionBuild, writeBuildFile } from '../src/version/build.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (process.argv.includes('--built')) {
  if (writeBuildFile(root) === undefined) {
    console.error('build-id: extension/dist/build.js is missing: run the compile first');
    process.exit(1);
  }
} else {
  writeFileSync(
    join(root, BUILD_MODULE),
    `// Written by scripts/build-id.ts before each build: the fingerprint of this extension's code.\nexport const BUILD = '${extensionBuild(root)}';\n`,
  );
}
