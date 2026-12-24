// `set`: how the agent's pages see the screen, the person's place and the network: the view's size, a phone's or a
// tablet's screen and name, a colour scheme, a place, no network, headers for every request, and what signs a site in,
// in agent-browser 0.45's words (test/driver/golden/a-set.txt). What is set holds for the current tab and for each tab
// the agent opens after it; set in a tab of the person's own that the agent sees too, it holds there alone, and only
// while the agent is there. Headers go with every request of the tab's pages, to the sites they ask from too, as
// agent-browser's do; a frame of another site, in a process of its own, asks without them. A sign-in (`credentials`, or
// a header that signs in) goes to one site alone, which agent-browser sends to all of them (sign-in.ts).

import type { Message } from './attached-tab.ts';
import { Shared, sendAll } from './followed.ts';
import { done, Failure, refused } from './output.ts';
import { readApart } from './own-world.ts';
import { ROUTES, type Routes } from './routes.ts';
import { SignIn, signsIn } from './sign-in.ts';
import type { Command, Output, Session, Tab } from './types.ts';

/** A phone's or a tablet's screen, and the name its browser gives itself. */
interface Device {
  width: number;
  height: number;
  scale: number;
  userAgent: string;
}

const apple = (system: string, version: string): string =>
  `Mozilla/5.0 (${system} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} `;
const iPhone = (width: number, height: number, os: number): Device => ({
  width,
  height,
  scale: 3,
  userAgent: `${apple(`iPhone; CPU iPhone OS ${os}_0`, `${os}.0`)}Mobile/15E148 Safari/604.1`,
});
const iPad = (width: number, height: number): Device => ({
  width,
  height,
  scale: 2,
  userAgent: `${apple('iPad; CPU OS 18_0', '18.0')}Safari/604.1`,
});
const android = (width: number, height: number, scale: number, model: string, chrome = '130.0.0.0'): Device => ({
  width,
  height,
  scale,
  userAgent: `Mozilla/5.0 (Linux; Android ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`,
});

/** The devices agent-browser 0.45 lists, by the names it gives them. */
const DEVICES: Readonly<Record<string, Device>> = {
  'iPhone 15': iPhone(393, 852, 17),
  'iPhone 16': iPhone(393, 852, 18),
  'iPhone 16 Pro': iPhone(402, 874, 18),
  'iPhone 17': iPhone(402, 874, 19),
  iPad: iPad(820, 1180),
  'iPad Pro': iPad(1024, 1366),
  'Pixel 9': android(412, 923, 2.625, '15; Pixel 9'),
  'Galaxy S25': android(360, 800, 3, '15; SM-S931B'),
};

/** The older ones it still takes, and lists no more. */
const OLDER: Readonly<Record<string, Device>> = {
  'iPhone 12': iPhone(390, 844, 14),
  'iPhone 14': iPhone(390, 844, 16),
  'iPad Air': iPad(820, 1180),
  'Pixel 5': android(393, 851, 2.75, '11; Pixel 5', '90.0.4430.91'),
  'Pixel 7': android(412, 915, 2.625, '13; Pixel 7', '116.0.0.0'),
  'Galaxy S21': android(360, 800, 3, '11; SM-G991B', '90.0.4430.91'),
};

/** A device's name whatever its case and its spaces: `iphone16`. */
const plain = (name: string): string => name.replace(/ /g, '').toLowerCase();
const KNOWN = new Map(Object.entries({ ...DEVICES, ...OLDER }).map(([name, device]) => [plain(name), device]));

/** The message that takes the network from a page, or gives it back. */
export const OFFLINE = 'Network.emulateNetworkConditions';
const METRICS = 'Emulation.setDeviceMetricsOverride';
/** How long a size sent to a tab may take to show before it is sent again. */
const AGAIN_MS = 500;

/** What takes back each thing that can be: a place cannot, but by letting the tab go (leaving.ts). */
const BACK: Readonly<Record<string, Record<string, unknown>>> = {
  [METRICS]: { width: 0, height: 0, deviceScaleFactor: 0, mobile: false },
  'Emulation.setTouchEmulationEnabled': { enabled: false },
  'Emulation.setUserAgentOverride': { userAgent: '' },
  'Emulation.setEmulatedMedia': { media: '', features: [] },
  'Network.setExtraHTTPHeaders': { headers: {} },
  [OFFLINE]: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};

/** The size of the page a tab shows, as the browser has it and not as the page may say; undefined when it cannot tell. */
async function sizeOf(tab: Tab): Promise<readonly [number, number] | undefined> {
  const said = await readApart(tab, '[innerWidth, innerHeight]').catch(() => undefined);
  if (!Array.isArray(said)) return undefined;
  const [width, height] = said.map(Number);
  return width && height ? [width, height] : undefined;
}

/** What was set, one message for each thing: a later one of the same kind takes its place. */
export class Look {
  private readonly messages = new Shared(() => new Map<string, Message>());
  /** The size each tab of the person's had before it was given another. */
  private readonly sizes = new WeakMap<Tab, readonly [number, number]>();

  /** What a tab is sent as the driver starts to follow it, in the order the things were first set. */
  list(tab: Tab): Message[] {
    return [...this.messages.of(tab).values()];
  }

  /** Sends what is new to the current tab, and keeps it for the tabs to come once that tab took it. */
  async set(session: Session, ...messages: Message[]): Promise<void> {
    const tab = await session.tabs.current();
    for (const [method, params] of messages) {
      // the browser would keep the view of a tab of the person's at the size it is given here, even once it is let go:
      // there the page alone is told
      const resized = method === METRICS && tab.own === false;
      if (resized && !this.sizes.has(tab)) {
        const own = await sizeOf(tab);
        if (own !== undefined) this.sizes.set(tab, own);
      }
      const message: Message = [method, resized ? { ...params, dontSetVisibleSize: true } : params];
      // the browser changes nothing of the network of a page whose network the driver does not follow
      if (method.startsWith('Network.')) await tab.watch?.();
      // and the network is each process's own: a frame of another site, and a worker, are told too
      if (method === OFFLINE) await sendAll(tab, () => message);
      else await tab.send(...message);
      this.messages.of(tab).set(method, message);
    }
  }

  /** What takes back what was set in a tab; `child`: in a frame or a worker with a session of its own. */
  back(tab: Tab, child = false): Message[] {
    return this.list(tab).flatMap(([method]): Message[] => {
      const params = BACK[method];
      return params === undefined || (child && method !== OFFLINE) ? [] : [[method, params]];
    });
  }

  /** Sees a tab of the person's to its own size again, once `back` was sent: a picture taken of a page that was given
   * another size can leave the browser's view of the tab at that one, in pixels, and a slow browser does so, or takes
   * the size back, a while after it was asked. So the size is looked at until it is the tab's own, for `ms` at the most.
   * Nothing for a tab that is not the person's. */
  async restored(tab: Tab, given: Message | undefined, send: (message: Message) => void, ms = 5000): Promise<void> {
    const own = this.sizes.get(tab);
    this.sizes.delete(tab);
    if (own === undefined || given === undefined) return;
    const { width, height, deviceScaleFactor } = given[1] as Record<string, number>;
    const scale = deviceScaleFactor || 1;
    const until = Date.now() + ms;
    let next = 0;
    while (tab.dialog === undefined) {
      const now = await sizeOf(tab);
      if (now?.[0] === own[0] && now[1] === own[1]) return;
      const left = now?.[0] === Math.round((width ?? 0) * scale) && now[1] === Math.round((height ?? 0) * scale);
      if (left && Date.now() >= next) {
        send([METRICS, { width: own[0], height: own[1], deviceScaleFactor: 0, mobile: false }]);
        send([METRICS, { ...BACK[METRICS], dontSetVisibleSize: true }]);
        next = Date.now() + AGAIN_MS;
      }
      if (Date.now() >= until) return;
      await new Promise((look) => setTimeout(look, 50));
    }
  }

  /** The size a tab was given. */
  size(tab: Tab): Message | undefined {
    return this.messages.of(tab).get(METRICS);
  }

  /** Whether something of a kind was set. */
  has(tab: Tab, method: string): boolean {
    return this.messages.of(tab).has(method);
  }
}

/** What was set in this host's session. */
export const LOOK = new Look();

const metrics = (width: number, height: number, scale: number, mobile: boolean): Message => [
  METRICS,
  { width, height, deviceScaleFactor: scale, mobile },
];
const touch = (enabled: boolean): Message => [
  'Emulation.setTouchEmulationEnabled',
  { enabled, ...(enabled ? { maxTouchPoints: 5 } : {}) },
];

const well = (data: Record<string, unknown>): Output => ({ ...done(), data });
const missing = (what: string, usage: string): Output =>
  refused(`Missing arguments for: set ${what}`, `Usage: agent-browser set ${what} ${usage}`);
const notNumber = (what: string, part: string, given: string, usage: string): Output =>
  refused(`set ${what} ${part} expects a finite number, got '${given}'`, `Usage: agent-browser set ${what} ${usage}`);

const finite = (word: string): number | undefined => {
  const value = word.trim() === '' ? Number.NaN : Number(word);
  return Number.isFinite(value) ? value : undefined;
};

type Setting = (words: readonly string[], session: Session, look: Look, routes: Routes) => Promise<Output>;

const viewport: Setting = async (words, session, look) => {
  const usage = '<width> <height> [scale]';
  const [width, height, given = '1'] = words;
  if (width === undefined || height === undefined || !/^-?\d+$/.test(width) || !/^-?\d+$/.test(height)) {
    return missing('viewport', usage);
  }
  const scale = finite(given);
  if (scale === undefined) return notNumber('viewport', 'scale', given, usage);
  // a screen that was a phone's is one no more; the name its browser gave itself stays, as agent-browser leaves it
  const touched = look.has(await session.tabs.current(), 'Emulation.setTouchEmulationEnabled');
  const wasTouched = touched ? [touch(false)] : [];
  await look.set(session, metrics(Number(width), Number(height), scale, false), ...wasTouched);
  return well({ width: Number(width), height: Number(height), deviceScaleFactor: scale, mobile: false });
};

const device: Setting = async ([name], session, look) => {
  if (name === undefined) return missing('device', '<name>');
  const found = KNOWN.get(plain(name));
  if (found === undefined) throw new Failure(`Unknown device: ${name}. Supported: ${Object.keys(DEVICES).join(', ')}`);
  const { width, height, scale, userAgent } = found;
  await look.set(session, metrics(width, height, scale, true), touch(true), [
    'Emulation.setUserAgentOverride',
    { userAgent },
  ]);
  return well({ device: name, width, height, deviceScaleFactor: scale, mobile: true });
};

const place: Setting = async (words, session, look) => {
  const usage = '<latitude> <longitude>';
  const [latitude, longitude] = words;
  if (latitude === undefined || longitude === undefined) return missing('geo', usage);
  const [lat, lng] = [finite(latitude), finite(longitude)];
  if (lat === undefined) return notNumber('geo', 'latitude', latitude, usage);
  if (lng === undefined) return notNumber('geo', 'longitude', longitude, usage);
  await look.set(session, ['Emulation.setGeolocationOverride', { latitude: lat, longitude: lng, accuracy: 1 }]);
  return well({ latitude: lat, longitude: lng });
};

const offline: Setting = async ([word = 'on'], session, look) => {
  const cut = !['off', 'false'].includes(word.toLowerCase());
  await look.set(session, [OFFLINE, { offline: cut, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }]);
  return well({ offline: cut });
};

const headers: Setting = async ([text], session, look, routes) => {
  if (text === undefined) return missing('headers', '<json>');
  let given: unknown;
  try {
    given = JSON.parse(text);
  } catch {
    given = undefined;
  }
  // a list is refused too, which agent-browser takes for no headers; a number is its text, which it makes an empty one
  if (typeof given !== 'object' || given === null || Array.isArray(given)) {
    return missing('headers', '<json> (must be valid JSON object)');
  }
  const all = Object.entries(given).map(([name, value]): [string, string] => [name, String(value)]);
  const signs = all.filter(([name]) => signsIn(name));
  // they take the place of the sign-in set before, by either command, as they do in agent-browser
  await routes.signIn(await session.tabs.current(), signs.length === 0 ? undefined : new SignIn(signs));
  const others = Object.fromEntries(all.filter(([name]) => !signsIn(name)));
  await look.set(session, ['Network.setExtraHTTPHeaders', { headers: others }]);
  return well({ set: true });
};

const credentials: Setting = async ([username, password], session, _look, routes) => {
  if (username === undefined || password === undefined) return missing('credentials', '<username> <password>');
  await routes.signIn(await session.tabs.current(), SignIn.named(username, password));
  return well({ set: true });
};

const media: Setting = async (words, session, look) => {
  const scheme = words.find((word) => word === 'dark' || word === 'light') ?? 'no-preference';
  const still = words.includes('reduced-motion');
  await look.set(session, [
    'Emulation.setEmulatedMedia',
    {
      features: [
        { name: 'prefers-color-scheme', value: scheme },
        { name: 'prefers-reduced-motion', value: still ? 'reduce' : 'no-preference' },
      ],
    },
  ]);
  return well({ set: true });
};

/** The settings, by the names agent-browser lists them under. */
const SETTINGS: Readonly<Record<string, Setting>> = {
  viewport,
  device,
  geo: place,
  geolocation: place,
  offline,
  headers,
  credentials,
  auth: credentials,
  media,
};

/** `set <setting> [args…]`. */
export const setCommand = (look: Look = LOOK, routes: Routes = ROUTES): Command => ({
  async run(call, session) {
    const [name, ...words] = call.words;
    if (name === undefined) {
      return refused(
        'Missing arguments for: set',
        'Usage: agent-browser set <viewport|device|geo|offline|headers|credentials|media> [args...]',
      );
    }
    const setting = Object.hasOwn(SETTINGS, name) ? SETTINGS[name] : undefined;
    if (setting === undefined) {
      return refused(`Unknown subcommand: ${name}`, `Valid options: ${Object.keys(SETTINGS).join(', ')}`);
    }
    return setting(words, session, look, routes);
  },
});
