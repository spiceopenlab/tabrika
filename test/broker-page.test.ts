// What a hub serves a device (broker/src/page.generated.ts), which scripts/broker-page.ts makes: it is what the sources
// give, on every computer; it loads nothing the hub does not serve; and the public pages' two scripts keep a link's
// secret out of the address, run here as they are served.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { LINK_KEPT } from '../broker/page/kept.ts';
import { KEPT } from '../broker/page/talk.ts';
import { PAGE_FILES } from '../broker/src/page.generated.ts';
import type { Env } from '../broker/src/types.ts';
import worker from '../broker/src/worker.ts';
import { inviteLink } from '../extension/src/device-knock.ts';
import { GENERATED, isFresh, PageError, pageFiles, pageModule } from '../scripts/broker-page.ts';
import { kitClasses, pageProblems } from '../scripts/kit-check.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'tabrika-page-'));
after(() => rmSync(root, { recursive: true, force: true }));

const PARTS = ['broker/page', 'extension/kit', 'extension/page', 'extension/src', 'src/relay'];
const write = (file: string, text: string): void => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const read = (file: string): string => readFileSync(join(root, file), 'utf8');

const served = Object.entries(PAGE_FILES);
const scripts = served.filter(([at]) => at.endsWith('.js'));
const pages = served.filter(([, { type }]) => type.startsWith('text/html'));
const importsOf = (script: string): string[] =>
  [...script.matchAll(/^\s*(?:(?:import|export)\b[^'"`;]*?\bfrom\s*|import\s*)['"]([^'"\n]+)['"]/gm)].map(
    ([, from = '']) => from,
  );

describe('what a hub serves a device', () => {
  it('is what the sources make now', () => {
    assert.ok(isFresh(repo), `run \`node scripts/broker-page.ts\`: ${GENERATED} is stale`);
    assert.deepEqual(pageFiles(repo), PAGE_FILES);
    assert.deepEqual(Object.keys(PAGE_FILES), Object.keys(PAGE_FILES).sort());
  });

  it('is the same from a checkout with the other line endings', () => {
    for (const part of PARTS) cpSync(join(repo, part), join(root, part), { recursive: true });
    for (const part of PARTS) {
      for (const file of readdirSync(join(root, part))) {
        if (/\.(ts|html|css)$/.test(file)) write(`${part}/${file}`, read(`${part}/${file}`).replace(/\r?\n/g, '\r\n'));
      }
    }
    const made = pageModule(pageFiles(root));
    assert.equal(made, readFileSync(join(repo, GENERATED), 'utf8'));
    assert.doesNotMatch(made, /\\r|\r/);
  });

  it('is refused in one plain line once a source changed', () => {
    for (const part of PARTS) cpSync(join(repo, part), join(root, part), { recursive: true });
    cpSync(join(repo, 'scripts', 'broker-page.ts'), join(root, 'scripts', 'broker-page.ts'));
    const run = (...flags: string[]) =>
      spawnSync(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', join(root, 'scripts', 'broker-page.ts'), ...flags],
        { encoding: 'utf8', timeout: 30_000 },
      );
    mkdirSync(join(root, 'broker', 'src'), { recursive: true });
    assert.equal(run('--check').status, 1, 'no file at all');
    assert.deepEqual([run().status, run('--check').status], [0, 0]);
    write('broker/page/words.ts', `${read('broker/page/words.ts')}\n`);
    const stale = run('--check');
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /^broker-page: broker\/src\/page\.generated\.ts is not what .* run `node .*`\n$/);
  });

  it('holds scripts that import only what the hub serves them, and nothing of Node', () => {
    for (const at of ['/add.js', '/here.js']) {
      assert.deepEqual(importsOf(PAGE_FILES[at]?.body ?? assert.fail(at)), [], 'a public script stands alone');
    }
    let imports = 0;
    for (const [at, { body }] of scripts) {
      for (const from of importsOf(body)) {
        imports += 1;
        assert.match(from, /^\.\/[a-z-]+\.js$/, `${at} imports ${from}`);
        assert.ok(Object.hasOwn(PAGE_FILES, `/device/${from.slice(2)}`), `${at} imports ${from}`);
      }
      assert.doesNotMatch(body, /['"]node:|\brequire\(|\bimport\(/, at);
    }
    assert.ok(imports >= 8, `${imports} imports read`);
  });

  it('holds scripts that load as modules', async () => {
    const folder = join(root, 'served');
    mkdirSync(folder);
    writeFileSync(join(folder, 'package.json'), '{"type":"module"}');
    for (const [at, { body }] of scripts) writeFileSync(join(folder, at.split('/').at(-1) ?? ''), body);
    const load = (file: string) => import(pathToFileURL(join(folder, file)).href) as Promise<Record<string, unknown>>;
    assert.equal(typeof (await load('talk.js')).Talk, 'function');
    assert.equal(typeof (await load('words.js')).viewOf, 'function');
    for (const [at] of scripts) {
      // the pages' first scripts draw as they load: here they are only read
      const checked = spawnSync(process.execPath, ['--check', join(folder, at.split('/').at(-1) ?? '')], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(checked.status, 0, `${at}: ${checked.stderr}`);
    }
  });

  it('names no other host, and holds no script or style in a page', () => {
    for (const [at, { body: text, base64 }] of served) {
      if (base64) continue;
      // a module of the extension says in a comment which local address it reads
      const body = at.endsWith('.js') ? text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, '') : text;
      assert.doesNotMatch(body, /\b(?:https?|wss?):\/\/(?!\$\{)/i, at);
      assert.doesNotMatch(body, /["'`(]\/\/\w/, at);
      if (at.endsWith('.css')) assert.doesNotMatch(body, /@import|url\((?!\.\/inter\.woff2\))/i, at);
    }
    assert.deepEqual(
      pages.map(([at]) => at),
      ['/add', '/device', '/here', '/pair'],
    );
    for (const [at, { body }] of pages) {
      const tags = [...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
      assert.equal(tags.length, at === '/pair' ? 0 : 1, at);
      for (const [tag, text] of tags) assert.deepEqual([text, /\bsrc="\//.test(tag)], ['', true], at);
      assert.doesNotMatch(
        body,
        /<style\b|\sstyle=|\son[a-z]+=|javascript:|<base\b|<iframe\b|<form\b[^>]*\baction=/i,
        at,
      );
    }
  });

  it("draws with the kit's classes alone", () => {
    const css = served.filter(([at]) => at.endsWith('.css')).map(([, { body }]) => body);
    const classes = kitClasses(css.join('\n'));
    assert.ok(classes.has('sp-btn'));
    for (const [at, { body }] of [...pages, ...scripts]) {
      assert.deepEqual(pageProblems(at.endsWith('.js') ? at : `${at}.html`, body, classes, '/kit/'), []);
    }
    const font = PAGE_FILES['/kit/inter.woff2'];
    assert.equal(font?.base64, true);
    assert.deepEqual(
      Buffer.from(font?.body ?? '', 'base64'),
      readFileSync(join(repo, 'extension', 'kit', 'inter.woff2')),
    );
  });

  it('leaves the page of a pairing link with no script', async () => {
    const answer = await worker.fetch(new Request(`https://hub.example.com/pair/${'A'.repeat(22)}`), {} as Env);
    assert.equal(answer.status, 200);
    assert.match(answer.headers.get('content-security-policy') ?? '', /script-src 'none'/);
    assert.doesNotMatch(await answer.text(), /<script/i);
  });
});

describe('what the page may not be made of', () => {
  it('refuses each import a hub cannot serve, one of Node first', () => {
    const device = 'broker/page/device.ts';
    const refuses = (file: string, text: string, said: RegExp): void => {
      for (const part of PARTS) cpSync(join(repo, part), join(root, part), { recursive: true });
      write(file, `${text}\n${read(file)}`);
      assert.throws(
        () => pageFiles(root),
        (error) => error instanceof PageError && said.test(error.message),
        text,
      );
    };
    refuses(device, "import { join } from 'node:path';", /imports node:path: a browser has no such module/);
    refuses('src/relay/noise.ts', "import { hash } from 'node:crypto';", /noise\.ts imports node:crypto/);
    refuses(device, "import 'node:fs';", /imports node:fs/);
    refuses(device, "export { z } from 'zod';", /imports zod: a hub serves only/);
    refuses(device, "import x from 'https://example.com/x.ts';", /a hub serves only/);
    refuses(device, "import { x } from './words.js';", /a hub serves only/);
    refuses(device, "import { x } from './nowhere.ts';", /there is no such file/);
    refuses(device, "import { x } from '../../../../x.ts';", /there is no such file/);
    refuses(device, "const x = await import('./words.ts');", /as it runs/);
    for (const file of ['broker/page/add.ts', 'broker/page/here.ts']) {
      refuses(file, "import { utf8 } from '../../extension/src/bytes.ts';", /it is public/);
    }
    write('broker/page/noise.ts', 'export const x = 1;');
    refuses(device, "import { x } from './noise.ts';", /rename one/);
    rmSync(join(root, 'broker', 'page', 'noise.ts'));
    refuses('broker/page/add.html', '<script src="/other.js"></script>', /loads \/other\.js, which the hub/);
  });
});

// ---- the public pages' scripts, run as they are served --------------------------------------------------------------

const HOST = 'tabrika.example.com';
const SAFARI = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1';
const IN_APP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const invite = {
  host: HOST,
  room: 'A'.repeat(22),
  key: 'B'.repeat(42).concat('A'),
  secret: new Uint8Array(16).fill(7),
};
const linkOf = (name?: string): string => new URL(inviteLink(invite, name)).hash;

interface Opened {
  kept: Map<string, string>;
  /** What was done, in its order. */
  done: string[];
  text(id: string): string;
  seen(id: string): boolean;
  click(isTrusted: boolean): void;
  hash(hash: string): void;
}

/** Opens a public page with this hash, in a browser that says it is `agent`. */
async function open(
  hash: string,
  {
    agent = SAFARI,
    hub = 'ready',
    keeps = true,
    kept = new Map<string, string>(),
    script = '/add.js',
    pathname = '/add',
    search = '',
  } = {},
): Promise<Opened> {
  const done: string[] = [];
  const heard = new Map<string, (event: unknown) => void>();
  const parts = new Map<string, { textContent: string; hidden: boolean; className: string }>();
  const byId = (id: string) => {
    const part = parts.get(id) ?? {
      textContent: '',
      hidden: false,
      className: '',
      addEventListener: (kind: string, on: (event: unknown) => void) => heard.set(`${id} ${kind}`, on),
    };
    parts.set(id, part);
    return part;
  };
  const goes = (to: string) => done.push(`goes to ${to}`);
  const location = { host: HOST, hash, pathname, search, assign: goes, replace: goes };
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (!keeps) throw new Error('SecurityError');
      done.push('kept');
      kept.set(key, value);
    },
    removeItem: (key: string) => kept.delete(key),
  };
  const world = createContext({
    document: { getElementById: byId },
    location,
    history: {
      replaceState: (_state: unknown, _title: string, to: string) => {
        done.push(`address ${to}`);
        location.hash = '';
      },
    },
    sessionStorage: storage,
    navigator: { userAgent: agent },
    fetch: async (at: string) => {
      done.push(`asks ${at}`);
      return hub === '' ? Promise.reject(new Error('offline')) : Response.json({ v: 1, devices: hub });
    },
    addEventListener: (kind: string, on: (event: unknown) => void) => heard.set(kind, on),
    atob,
    AbortSignal,
    TextDecoder,
    Uint8Array,
  });
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((go) => setImmediate(go));
  };
  runInContext(PAGE_FILES[script]?.body ?? assert.fail(script), world);
  await settle();
  return {
    kept,
    done,
    text: (id) => byId(id).textContent,
    seen: (id) => !byId(id).hidden,
    click: (isTrusted) => heard.get('go click')?.({ isTrusted }),
    hash: (next) => {
      location.hash = next;
      heard.get('hashchange')?.({});
    },
  };
}

describe('the page before the sign-in', () => {
  it('takes the part of the link into the tab, clears the address, and goes on at the click alone', async () => {
    const page = await open(linkOf('Work'));
    assert.deepEqual([...page.kept], [[KEPT, linkOf('Work').slice(1)]]);
    assert.deepEqual(page.done, ['address /add', 'kept', 'asks /v1/hub'], 'the part is sent nowhere');
    assert.equal(page.text('title'), 'Sign in to Work first');
    assert.ok(page.seen('sign-in'));
    page.click(false);
    assert.equal(page.done.length, 3, 'a click of a script does nothing');
    page.click(true);
    assert.equal(page.done.at(-1), 'goes to /device');
  });

  it('names the hub by its host when the link says no name, or none a person can read', async () => {
    for (const name of [undefined, 'a\nb', '‮work']) {
      assert.equal((await open(linkOf(name))).text('title'), `Sign in to ${HOST} first`);
    }
    assert.equal((await open(linkOf('x'.repeat(90)))).text('title'), `Sign in to ${'x'.repeat(40)} first`);
  });

  it('is the same page when it is loaded again, and takes a newer link opened in its tab', async () => {
    const first = await open(linkOf('Work'));
    const again = await open('', { kept: first.kept });
    assert.equal(again.text('title'), 'Sign in to Work first');
    again.hash(linkOf('Home'));
    assert.equal(again.kept.get(KEPT), linkOf('Home').slice(1));
    assert.equal(again.text('title'), 'Sign in to Home first');
  });

  it('says to scan the code again with no part, or one that is not whole, and keeps none', async () => {
    for (const hash of [
      '',
      '#',
      '#hello',
      `${linkOf()}.x.y`,
      linkOf().slice(0, -1),
      `${linkOf()}.${'x'.repeat(300)}`,
    ]) {
      const page = await open(hash);
      assert.equal(page.text('title'), 'Scan the code again', hash);
      assert.equal(page.seen('sign-in'), false, hash);
      assert.equal(page.kept.size, 0, hash);
    }
    const other = await open('#hello', { kept: new Map([[KEPT, linkOf().slice(1)]]) });
    assert.equal(other.kept.size, 0);
  });

  it('says to open Safari or Chrome inside another app, and where nothing is kept', async () => {
    for (const agent of [IN_APP, 'Mozilla/5.0 (Linux; Android 14; wv) Chrome/140 Mobile Safari/537.36']) {
      const inside = await open(linkOf('Work'), { agent });
      assert.ok(inside.seen('notice') && inside.seen('sign-in'));
      assert.match(`${inside.text('notice-head')} ${inside.text('notice-text')}`, /Safari or Chrome.*scan the code/);
    }
    assert.equal((await open(linkOf('Work'))).seen('notice'), false);
    const blind = await open(linkOf('Work'), { keeps: false });
    assert.match(blind.text('title'), /Safari or Chrome/);
    assert.equal(blind.seen('sign-in'), false);
    assert.equal(blind.done[0], 'address /add', 'the address is cleared all the same');
  });

  it('says that a hub cannot sign anybody in yet, before it sends them to', async () => {
    for (const [hub, title] of [
      ['no-email', 'This hub is not ready for devices'],
      ['no-keys', 'This hub cannot check your email now'],
    ] as const) {
      const page = await open(linkOf('Work'), { hub });
      assert.equal(page.text('title'), title);
      assert.equal(page.seen('sign-in'), false);
    }
    assert.equal((await open(linkOf('Work'), { hub: '' })).text('title'), 'Sign in to Work first');
  });
});

describe("the page an agent's link goes on to", () => {
  const ID = 'k'.repeat(21).concat('A');
  const part = (sites = '.w:crm.example.com,r:docs.example.com'): string =>
    `${'C'.repeat(42).concat('A')}.research-bot.3600${sites}`;
  const here = (hash: string, more: Parameters<typeof open>[1] = {}): Promise<Opened> =>
    open(hash, { script: '/here.js', pathname: `/pair/${ID}`, search: '?here=1', ...more });

  it('takes the link into the tab, clears the address before anything is asked, and goes on', async () => {
    const page = await here(`#${part()}`);
    assert.deepEqual([...page.kept], [[LINK_KEPT, `${ID}#${part()}`]]);
    assert.deepEqual(page.done, [`address /pair/${ID}?here=1`, 'kept', 'asks /v1/hub', 'goes to /device']);
  });

  it('goes on with the link its tab already took, when it is loaded again', async () => {
    const { kept } = await here(`#${part()}`);
    const again = await here('', { kept });
    assert.equal(again.done.at(-1), 'goes to /device');
    assert.equal(kept.get(LINK_KEPT), `${ID}#${part()}`);
  });

  it('keeps no part that is not whole, nor another link the tab held', async () => {
    const other = `${'z'.repeat(21).concat('A')}#${part()}`;
    for (const [hash, kept] of [
      ['', new Map([[LINK_KEPT, other]])],
      ['#', new Map<string, string>()],
      ['#hello', new Map([[LINK_KEPT, `${ID}#${part()}`]])],
      [`#${part('.<b>')}`, new Map<string, string>()],
      [`#${part(`.r:${'x'.repeat(2_200)}`)}`, new Map<string, string>()],
    ] as const) {
      const page = await here(hash, { kept });
      assert.equal(page.text('title'), 'Open the link again from your chat', hash.slice(0, 80));
      assert.equal(kept.size, 0);
      assert.ok(!page.done.some((each) => each.startsWith('goes')));
    }
    const nowhere = await here(`#${part()}`, { pathname: '/pair/short' });
    assert.equal(nowhere.kept.size, 0);
  });

  it('stops where the answer could not come from: another app, a tab that keeps nothing, a hub not set up', async () => {
    const inside = await here(`#${part()}`, { agent: IN_APP });
    assert.match(inside.text('title'), /Safari or Chrome/);
    assert.ok(inside.seen('go') && !inside.done.includes('goes to /device'));
    inside.click(false);
    assert.ok(!inside.done.includes('goes to /device'), 'a click of a script does nothing');
    inside.click(true);
    assert.equal(inside.done.at(-1), 'goes to /device');

    const blind = await here(`#${part()}`, { keeps: false });
    assert.match(blind.text('lead'), /keeps nothing/);
    assert.equal(blind.done[0], `address /pair/${ID}?here=1`, 'the address is cleared all the same');

    for (const [hub, title] of [
      ['no-email', 'This hub is not ready for devices'],
      ['no-keys', 'This hub cannot check your email now'],
    ] as const) {
      const page = await here(`#${part()}`, { hub });
      assert.equal(page.text('title'), title);
      assert.equal(page.seen('go'), false);
    }
    assert.equal((await here(`#${part()}`, { hub: '' })).done.at(-1), 'goes to /device');
  });
});
