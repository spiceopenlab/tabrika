// The two pictures of the store's page (0.29.0): store/home.png and store/pair.png, 1280 by 800 px. Each is one of the
// extension's own pages, as its sources make it now, in a headless Chrome with a new temporary profile that is removed
// after: never a browser of anyone's. The extension itself does not run there. A stand-in for its background hands each
// page a state made here, in which every agent, site and address is made up; the page draws it as it draws a real one.
// Nothing is clicked. `node scripts/store-pictures.ts` writes both; look at them before a person sends them.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { ASK_MS } from '../extension/src/grant-rules.ts';
import { homeState } from '../extension/src/home.ts';
import type { PairPrompt } from '../extension/src/protocol.ts';
import { builtExtension } from '../test/built-extension.ts';
import { Chrome } from '../test/driver/rig.ts';
import { until } from '../test/helpers.ts';

const STORE = join(import.meta.dirname, '../store');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** When both pictures are taken, for the pages' own clock. */
const NOW = Date.parse('2027-01-12T09:00:00Z');
const at = (ms: number): string => new Date(NOW + ms).toISOString();
const read = (host: string) => ({ host, write: false });
const change = (host: string) => ({ host, write: true });

const [RESEARCH, INVOICES] = ['R'.repeat(22), 'I'.repeat(22)];
const HUB = { id: 'h1', name: 'Home', host: 'hub.example.com', on: true };
const BROWSER = 'Google Chrome (ana@example.com)';

const HOME = homeState(
  {
    link: 'up',
    pairings: [
      {
        ...{ id: RESEARCH, agent: 'research-bot', until: at(3 * HOUR), hub: HUB.id },
        sites: [read('docs.example.com'), change('crm.example.com')],
      },
      {
        id: INVOICES,
        agent: 'invoice-helper',
        until: at(50 * MINUTE),
        hub: HUB.id,
        sites: [change('invoices.example.com')],
      },
    ],
    grants: [
      { id: RESEARCH, agent: 'research-bot', writeAllowed: ['crm.example.com'], writeAsks: [] },
      {
        ...{ id: INVOICES, agent: 'invoice-helper', writeAllowed: [] },
        writeAsks: [{ site: 'invoices.example.com', at: NOW - 30_000 }],
      },
    ],
    standing: () => undefined,
    atWork: ['notes-writer'],
    local: { 'notes-writer': { all: false }, 'test-runner': { all: false } },
    // as a new install has it, and as the store's page says (0.32.0)
    every: true,
    ownTabs: true,
    saved: [{ fingerprint: 'f'.repeat(64), name: 'Price watcher', since: '2026-11-03T10:00:00Z', hub: HUB.id }],
    hubs: [HUB],
    devices: { list: [] },
    adding: undefined,
    ...{ older: false, unread: false, own: BROWSER, osCheck: undefined, osAsking: false },
  },
  { typed: '', version: '1.0.0', askMs: ASK_MS, now: NOW },
);

const PAIR: PairPrompt = {
  tabId: 1,
  link: 'L'.repeat(22),
  state: 'known',
  agent: 'research-bot',
  browser: BROWSER,
  host: HUB.host,
  sites: [read('docs.example.com'), change('crm.example.com')],
  askedForMs: 8 * HOUR,
  card: { calls: 'research-bot', name: 'Research helper', since: '2026-11-20T10:00:00Z' },
};

/** What stands for the extension's background in a page: its clock and its answer to the page's first question. */
const standIn = (kind: string, state: unknown): string => `(() => {
  const away = ${NOW} - Date.now();
  const Clock = Date;
  const now = () => Clock.now() + away;
  globalThis.Date = class extends Clock {
    constructor(...given) { super(...(given.length === 0 ? [now()] : given)); }
    static now() { return now(); }
  };
  const none = { addListener() {} };
  globalThis.chrome = {
    runtime: {
      sendMessage: async (message) => (message.kind === ${JSON.stringify(kind)} ? ${JSON.stringify(state)} : undefined),
      onMessage: none,
    },
    storage: { session: { onChanged: none } },
  };
})();`;

const TYPES: Readonly<Record<string, string>> = {
  ...{
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
  },
  ...{ '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' },
};

/** Serves the built extension's own files on this computer alone. */
async function serve(root: string): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    const [, file = ''] = /^\/((?:dist|page|kit|icons)\/[\w.-]+)$/.exec(request.url?.split('?')[0] ?? '') ?? [];
    const path = join(root, 'extension', file);
    const type = TYPES[extname(file)];
    if (file === '' || type === undefined || !existsSync(path)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': type }).end(readFileSync(path));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** Draws one page and gives the picture: 1280 by 800 px, of a page `width` wide, once it says `ready`. */
async function picture(
  { cdp }: Chrome,
  url: string,
  { stand, ready, width }: { stand: string; ready: string; width: number },
): Promise<Buffer> {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const run = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, String(sessionId));
  const scale = 1280 / width;
  await run('Emulation.setDeviceMetricsOverride', {
    ...{ width, height: Math.round(800 / scale), deviceScaleFactor: scale, mobile: false },
  });
  await run('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await run('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await run('Emulation.setLocaleOverride', { locale: 'en-GB' });
  await run('Page.enable');
  await run('Page.addScriptToEvaluateOnNewDocument', { source: stand });
  await run('Page.navigate', { url });
  await until(async () => {
    const said = await run('Runtime.evaluate', {
      // its Allow turns on a moment after the page first shows
      expression:
        `document.fonts.status === 'loaded' && document.body?.innerText.includes(${JSON.stringify(ready)}) && ` +
        "![...document.querySelectorAll('button:disabled, [aria-disabled=true]')].some((each) => each.checkVisibility())",
    });
    return (said.result as { value?: unknown }).value === true || undefined;
  }, `the page to say ${ready}`);
  await new Promise((done) => setTimeout(done, 500)); // its colour comes over a moment
  const { data } = await run('Page.captureScreenshot', { format: 'png' });
  await cdp.send('Target.closeTarget', { targetId });
  return Buffer.from(String(data), 'base64');
}

const root = builtExtension();
const { server, url } = await serve(root);
const chrome = await Chrome.start();
try {
  for (const [name, page, stand, ready, width] of [
    ['home.png', 'home.html', standIn('home', HOME), 'notes-writer', 800],
    ['pair.png', 'pair.html', standIn('pairPrompt', PAIR), 'crm.example.com', 1040],
  ] as const) {
    writeFileSync(join(STORE, name), await picture(chrome, `${url}/page/${page}`, { stand, ready, width }));
    console.log(join(STORE, name));
  }
} finally {
  await chrome.stop();
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
}
