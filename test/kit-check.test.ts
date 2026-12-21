// The pages draw with the design kit alone (scripts/kit-check.ts): each way out of it is refused by name.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { kitProblems, pageProblems } from '../scripts/kit-check.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'tabrika-kit-'));
after(() => rmSync(root, { recursive: true, force: true }));
cpSync(join(repo, 'extension', 'kit'), join(root, 'extension', 'kit'), { recursive: true });
mkdirSync(join(root, 'extension', 'page'));
mkdirSync(join(root, 'broker', 'page'), { recursive: true });
const page = join(root, 'extension', 'page', 'a.html');
const good = '<link rel="stylesheet" href="../kit/classes.css"><button class="sp-btn sp-secondary">Stop</button>';

describe('the pages and the design kit', () => {
  it("holds this repository's own kit files and pages", () => assert.deepEqual(kitProblems(repo), []));

  it('holds the pages a hub serves to the same rules, with the kit where the hub serves it', () => {
    const served = join(root, 'broker', 'page', 'b.html');
    writeFileSync(served, good.replace('../kit/', '/kit/'));
    assert.deepEqual(kitProblems(root), []);
    writeFileSync(served, good.replace('sp-secondary', 'sp-nothing'));
    assert.deepEqual(kitProblems(root), [
      'broker/page/b.html: the kit has no class sp-nothing',
      'broker/page/b.html: a stylesheet of its own (../kit/classes.css)',
    ]);
    rmSync(served);
  });

  it('refuses a kit file changed by one byte, one more file, or one missing', () => {
    writeFileSync(page, good);
    assert.deepEqual(kitProblems(root), []);
    const file = join(root, 'extension', 'kit', 'classes.css');
    const css = readFileSync(file, 'utf8');
    writeFileSync(file, `${css} `);
    assert.deepEqual(kitProblems(root), ["extension/kit/classes.css: not the kit's file as it was copied"]);
    writeFileSync(file, css);
    writeFileSync(join(root, 'extension', 'kit', 'ours.css'), '.sp-ours{}');
    assert.deepEqual(kitProblems(root), ["extension/kit/ours.css: not the kit's file as it was copied"]);
    rmSync(join(root, 'extension', 'kit', 'ours.css'));
    rmSync(join(root, 'extension', 'kit', 'font.css'));
    assert.deepEqual(kitProblems(root), ["extension/kit/font.css: not the kit's file as it was copied"]);
  });

  it('refuses a class the kit lacks, a style, a stylesheet or a colour of our own, in a page or its script', () => {
    const classes = new Set(['sp-btn', 'sp-secondary']);
    for (const [file, source, said] of [
      ['a.html', '<b class="sp-btn sp-nothing"></b>', 'the kit has no class sp-nothing'],
      ['a.html', '<b class="mine"></b>', 'the kit has no class mine'],
      ['a.html', '<b style="top:0"></b>', 'a style of its own'],
      ['a.html', '<style>b{}</style>', 'a stylesheet of its own'],
      ['a.html', '<link rel="stylesheet" href="ours.css">', 'a stylesheet of its own (ours.css)'],
      ['a.ts', "row.className = 'sp-btn wide';", 'the kit has no class wide'],
      ['a.ts', "row.classList.add('open');", 'the kit has no class open'],
      ['a.ts', "const look = 'sp-other';", 'the kit has no class sp-other'],
      ['a.ts', 'row.style.top = top;', 'a style of its own'],
      ['a.ts', "row.setAttribute('style', x);", 'a style of its own'],
      ['a.ts', "const ink = '#4f3fd6';", 'a colour of its own'],
    ] as const) {
      assert.deepEqual(pageProblems(file, source, classes), [`${file}: ${said}`], source);
    }
    assert.deepEqual(pageProblems('a.html', good, classes), []);
    assert.deepEqual(pageProblems('a.ts', "// not a class: sp-other, #4f3fd6\nb.className = 'sp-btn';", classes), []);
  });
});
