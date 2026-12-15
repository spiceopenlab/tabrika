// Renders the extension's icons from extension/icons/tabrika.svg with ImageMagick: `pnpm icons`. At 16 px the pepper's
// shine is left out: at that size it would only be a smudge.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('../extension/icons/', import.meta.url));
const svg = readFileSync(`${folder}tabrika.svg`, 'utf8');

function render(size: number, source: string): void {
  const args = ['-background', 'none', '-density', '1536', 'svg:-', '-resize', `${size}x${size}`, `${size}.png`];
  const result = spawnSync('magick', args, { cwd: folder, input: source, encoding: 'utf8' });
  if (result.error) throw new Error(`ImageMagick is needed (brew install imagemagick): ${result.error.message}`);
  if (result.status !== 0) throw new Error(`magick failed for ${size} px: ${result.stderr}`);
}

render(
  16,
  svg
    .split('\n')
    .filter((line) => !line.includes('id="shine"'))
    .join('\n'),
);
for (const size of [32, 48, 128]) render(size, svg);
