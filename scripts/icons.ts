// Renders the extension's icons from extension/icons/tabrika.svg with ImageMagick: `pnpm icons`.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const folder = fileURLToPath(new URL('../extension/icons/', import.meta.url));
const svg = readFileSync(`${folder}tabrika.svg`, 'utf8');

// Each size is drawn from the SVG at the density that gives it exactly (ImageMagick reads an SVG at 96 dpi): sharper at
// 16 and 32 px than a large render shrunk.
const width = Number(/<svg[^>]*\swidth="(\d+)"/.exec(svg)?.[1]);
if (!(width > 0)) throw new Error('extension/icons/tabrika.svg needs a width in pixels on its <svg> element');

function render(size: number): void {
  const args = ['-background', 'none', '-density', String((96 * size) / width), 'svg:-', `${size}.png`];
  const result = spawnSync('magick', args, { cwd: folder, input: svg, encoding: 'utf8' });
  if (result.error) throw new Error(`ImageMagick is needed (brew install imagemagick): ${result.error.message}`);
  if (result.status !== 0) throw new Error(`magick failed for ${size} px: ${result.stderr}`);
}

for (const size of [16, 32, 48, 128]) render(size);
