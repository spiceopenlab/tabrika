// The hub: a Cloudflare Worker that agents on other computers, and the devices a person adds, meet that person's
// computer through. One Durable Object for each pairing, and one for each computer that adds devices (0.21.0).
// Routes, in the order they are tried:
//   GET  /pair/<id>                          a static page, the same for every id, with no script and no effect
//   GET  /add, /add.js, /kit/<file>          the page before the sign-in, its script and the kit's files (files.ts)
//   GET  /device, /device/<module>.js        the device's page, for a request that signed in by email (access.ts)
//   GET  /device/me                          that email
//   GET  /device/socket/<room>               the device's end of a connection, from the hub's own page alone
//   GET  /v1/hub                             whether devices can sign in here
//   POST /v1/pairings {"id","agentSeat","browserSeat"}  a room for a new pairing
//   GET  /v1/pairings/<id>/control           the browser relay's control WebSocket (browser seat)
//   GET  /v1/pairings/<id>/c/<connection>    one end of a connection (either seat)
//   POST /v1/pairings/<id>/seat {"next"}     a seat's next secret
//   POST /v1/pairings/<id>/end               ends the pairing
//   POST /v1/homes {"id","seat"}             a home room, for a computer about to add its first device
//   GET  /v1/homes/<id>/control              its relay's control WebSocket
//   GET  /v1/homes/<id>/c/<connection>       the relay's end of a device's connection
//   POST /v1/homes/<id>/end                  ends the room
// A seat proves itself with `Authorization: Seat <secret>`, never in the address (addresses are logged). A request that
// carries an Origin header (a web page) is refused everywhere under /v1/; any other address is 404; a body is read only
// up to 2 KiB; and each address may make 10 rooms and 300 other calls a minute (per Cloudflare location). The rooms'
// logic is room.ts and home.ts; their sockets hibernate, so an idle room costs nothing.
import { accessOf, signedIn, TeamKeys } from './access.ts';
import { deviceFile, isDevicePath, publicFile } from './files.ts';
import { Home, type HomeKept, type HomeRole, type HomeSocket, homeTags, type SignedDevice } from './home.ts';
import { type Answer, type Kept, type Role, Room, type RoomSocket, tagsOf } from './room.ts';
import type {
  DurableObjectNamespace,
  DurableObjectState,
  DurableObjectStub,
  Env,
  RateLimit,
  WorkerWebSocket,
} from './types.ts';

const ID = /^[A-Za-z0-9_-]{22}$/;
const MAX_BODY = 2048;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tabrika pairing link</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
</head><body><h1>Open this link where Tabrika is installed</h1><p>This is a Tabrika pairing link. It lets an agent use the
browser profile where you open it, once you click Allow there. Open it in Chrome, Brave or Edge with Tabrika 0.8.0 or
later. Nothing happens until you click Allow, and this page does nothing.</p></body></html>
`;

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'",
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

const json = ({ status, body }: Answer, more: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...more },
  });

const ROOM_ROUTE = /^\/v1\/pairings\/([A-Za-z0-9_-]{22})(\/(?:control|seat|end|c\/[A-Za-z0-9_-]{22}))$/;
const HOME_ROUTE = /^\/v1\/homes\/([A-Za-z0-9_-]{22})(\/(?:control|end|c\/[A-Za-z0-9_-]{22}))$/;
const DEVICE_SOCKET = /^\/device\/socket\/([A-Za-z0-9_-]{22})$/;
/** Where the Worker says who a device's request is from, to the room alone. No request from outside reaches a room with
 * it: the Worker makes that one anew, and no route of its own leads to the room's `/device`. */
const SIGNED_DEVICE = 'x-tabrika-device';
const TOO_LARGE: Answer = { status: 413, body: { error: 'a body is 2 KiB at most' } };
const NOT_FOUND: Answer = { status: 404, body: { error: 'not found' } };

/** A request's body as text, read only up to MAX_BODY bytes; undefined past that. */
async function readText(request: Request): Promise<string | undefined> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (!(length <= MAX_BODY)) return undefined;
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The address a limit counts: an IPv4 address, or an IPv6 address's /64 (one host may hold a whole /64). */
export function addressKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const front = head === '' ? [] : head.split(':');
  const back = tail === '' ? [] : tail.split(':');
  const groups = ip.includes('::') ? [...front, ...Array(8 - front.length - back.length).fill('0'), ...back] : front;
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** False once this address went past the binding's limit; true without the binding. */
async function allowed(limit: RateLimit | undefined, request: Request): Promise<boolean> {
  if (limit === undefined) return true;
  const { success } = await limit.limit({ key: addressKey(request.headers.get('cf-connecting-ip') ?? 'unknown') });
  return success;
}

const SLOW_DOWN: Answer = { status: 429, body: { error: 'too many requests from this address: wait a minute' } };

/** What a request without a valid sign-in gets, and all of it. A person reads it when their hub's sign-in page did not
 * come first. */
const SIGN_IN = 'Sign in to this hub first. If no page asked for your email, ask who runs this hub for its address.\n';
const NOT_READY = 'This hub is not ready for devices: whoever runs it has not set up the sign-in by email.\n';

/** No other site may read or embed what a device gets. */
const SEALED = { 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin' };

const plain = (status: number, text: string): Response =>
  new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...SEALED },
  });

let teamKeys: TeamKeys | undefined;
/** The team's keys, kept for the requests this copy of the Worker answers. */
function keysOf(team: string): TeamKeys {
  if (teamKeys?.team !== team) {
    teamKeys = new TeamKeys(
      team,
      (url, init) => fetch(url, init),
      () => Date.now(),
    );
  }
  return teamKeys;
}

/** Everything under /device: the sign-in first, then who asks, then what. */
async function device(request: Request, env: Env, { host, pathname }: URL): Promise<Response> {
  const access = accessOf(env);
  if (typeof access === 'string') return plain(503, NOT_READY);
  const person = await signedIn(request.headers, access, keysOf(access.team), Date.now());
  if ('why' in person) return plain(401, SIGN_IN);
  const origin = request.headers.get('origin');
  const room = DEVICE_SOCKET.exec(pathname)?.[1];
  // A browser sends the page's own origin with every WebSocket, and none with the page's own reads.
  if (origin === null ? room !== undefined : origin !== `https://${host}`) return plain(403, 'Not from this page.\n');
  if (request.method !== 'GET') return json(NOT_FOUND);
  if (pathname === '/device/me') return json({ status: 200, body: { email: person.email } }, SEALED);
  if (room === undefined) return deviceFile(pathname) ?? json(NOT_FOUND);
  if (!isUpgrade(request)) return json(UPGRADE);
  if (!(await allowed(env.CALL_LIMIT, request))) return json(SLOW_DOWN);
  const signed: SignedDevice = { room, ...person };
  const headers = { upgrade: 'websocket', [SIGNED_DEVICE]: encodeURIComponent(JSON.stringify(signed)) };
  return roomOf(env.HOMES, room).fetch(new Request('https://room/device', { headers }));
}

/** What `GET /v1/hub` says of devices: `no-email` with no sign-in set, `no-keys` when its team's keys cannot be read. */
async function devicesHere(env: Env): Promise<'ready' | 'no-email' | 'no-keys'> {
  const access = accessOf(env);
  if (access === 'none') return 'no-email';
  return access !== 'wrong' && (await keysOf(access.team).ready()) ? 'ready' : 'no-keys';
}

/** A new room of either kind: its id is in the body, which the room reads. */
async function makeRoom(rooms: DurableObjectNamespace, request: Request, env: Env): Promise<Response> {
  if (!(await allowed(env.CREATE_LIMIT, request))) return json(SLOW_DOWN);
  const text = await readText(request);
  if (text === undefined) return json(TOO_LARGE);
  const body = parse(text);
  const id = (body as { id?: unknown } | undefined)?.id;
  if (typeof id !== 'string' || !ID.test(id)) {
    return json({ status: 400, body: { error: 'id: 22 base64url characters' } });
  }
  return roomOf(rooms, id).fetch(new Request('https://room/create', { method: 'POST', body: text }));
}

/** A call to a room there is, or not: the room says which. */
async function callRoom(room: DurableObjectStub, rest: string, request: Request): Promise<Response> {
  if (request.method === 'POST') {
    const text = await readText(request);
    if (text === undefined) return json(TOO_LARGE);
    const headers = new Headers();
    const authorization = request.headers.get('authorization');
    if (authorization !== null) headers.set('authorization', authorization);
    return room.fetch(new Request(`https://room${rest}`, { method: 'POST', headers, body: text }));
  }
  // A WebSocket upgrade goes to the room whole, as Cloudflare's examples pass it; a GET has no body to cap.
  return room.fetch(new Request(`https://room${rest}`, request));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const isGet = request.method === 'GET';
    if (isGet && /^\/pair\/[A-Za-z0-9_-]{22}$/.test(pathname)) return new Response(PAGE, { headers: PAGE_HEADERS });
    const file = isGet ? publicFile(pathname) : undefined;
    if (file !== undefined) return file;
    if (isDevicePath(pathname)) return device(request, env, url);
    if (!pathname.startsWith('/v1/')) return json(NOT_FOUND);
    if (request.headers.has('origin')) return json({ status: 403, body: { error: 'not from a web page' } });
    if (request.method === 'POST' && pathname === '/v1/pairings') return makeRoom(env.ROOMS, request, env);
    if (request.method === 'POST' && pathname === '/v1/homes') return makeRoom(env.HOMES, request, env);
    const [, pairing, pairingRest] = ROOM_ROUTE.exec(pathname) ?? [];
    const [, home, homeRest] = HOME_ROUTE.exec(pathname) ?? [];
    const isHub = isGet && pathname === '/v1/hub';
    if (!isHub && pairingRest === undefined && homeRest === undefined) return json(NOT_FOUND);
    if (!(await allowed(env.CALL_LIMIT, request))) return json(SLOW_DOWN);
    if (pairing !== undefined && pairingRest !== undefined) {
      return callRoom(roomOf(env.ROOMS, pairing), pairingRest, request);
    }
    if (home !== undefined && homeRest !== undefined) return callRoom(roomOf(env.HOMES, home), homeRest, request);
    return json({ status: 200, body: { v: 1, devices: await devicesHere(env) } });
  },
};

const roomOf = (rooms: DurableObjectNamespace, id: string): DurableObjectStub => rooms.get(rooms.idFromName(id));

/** A room's own address of one end of a connection. */
const CONNECTION = /^\/c\/([^/]+)$/;
const UPGRADE: Answer = { status: 426, body: { error: 'a WebSocket upgrade' } };
const isUpgrade = (request: Request): boolean => request.headers.get('upgrade')?.toLowerCase() === 'websocket';

/** The secret a request proves its seat with, if it gives one. */
const secretOf = (request: Request): string | undefined =>
  /^Seat (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];

/** Sending or closing on a socket that is already closing does nothing. */
const sending = (ws: WorkerWebSocket): Pick<RoomSocket, 'send' | 'close'> => ({
  send: (data) => {
    try {
      ws.send(data);
    } catch {}
  },
  close: (code, reason) => {
    try {
      ws.close(code, reason);
    } catch {}
  },
});

/** A socket closing or closed is still listed for a while: a room sees only open ones. */
const openSockets = (ctx: DurableObjectState, tag: string | undefined): WorkerWebSocket[] =>
  (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag)).filter(
    (ws) => ws.readyState !== 2 && ws.readyState !== 3,
  );

/** A pair of sockets: the room keeps one, with its role on it, and the other goes back in the answer. */
function accept(
  ctx: DurableObjectState,
  role: unknown,
  tags: string[],
): { client: WorkerWebSocket; kept: WorkerWebSocket } {
  const pair = new WebSocketPair();
  pair[1].serializeAttachment(role);
  ctx.acceptWebSocket(pair[1], tags);
  return { client: pair[0], kept: pair[1] };
}

const upgraded = (client: WorkerWebSocket | undefined): Response =>
  new Response(null, { status: 101, webSocket: client } as ResponseInit);

/** Deletes a room's storage and its alarm. */
async function dropAll({ storage }: DurableObjectState): Promise<void> {
  await storage.deleteAlarm();
  await storage.deleteAll();
}

/** The room's view of a hibernatable socket: its role rides on the socket, so it survives hibernation. */
const roomSocket = (ws: WorkerWebSocket): RoomSocket => ({ role: ws.deserializeAttachment() as Role, ...sending(ws) });

/** One room, as a Durable Object. */
export class PairingRoom {
  private readonly ctx: DurableObjectState;
  private readonly room: Room;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    this.room = new Room({
      load: () => ctx.storage.get<Kept>('room'),
      save: (kept) => ctx.storage.put('room', kept),
      drop: () => dropAll(ctx),
      alarm: (at) => ctx.storage.setAlarm(at),
      sockets: (tag) => openSockets(ctx, tag).map(roomSocket),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const secret = secretOf(request);
    if (request.method === 'POST' && pathname === '/create') {
      return json(await this.room.create(parse(await request.text())));
    }
    if (request.method === 'POST' && pathname === '/seat') {
      return json(await this.room.reseat(secret, parse(await request.text())));
    }
    if (request.method === 'POST' && pathname === '/end') return json(await this.room.end(secret));
    const connection = CONNECTION.exec(pathname)?.[1];
    if (request.method !== 'GET' || (pathname !== '/control' && connection === undefined)) return json(NOT_FOUND);
    if (!isUpgrade(request)) return json(UPGRADE);
    let client: WorkerWebSocket | undefined;
    const open = (role: Role): RoomSocket => {
      const pair = accept(this.ctx, role, tagsOf(role));
      client = pair.client;
      return roomSocket(pair.kept);
    };
    const admitted =
      connection === undefined
        ? await this.room.openControl(secret, open)
        : await this.room.join(connection, secret, open);
    return 'status' in admitted ? json(admitted) : upgraded(client);
  }

  async webSocketMessage(ws: WorkerWebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.room.message(roomSocket(ws), message);
  }

  /** The platform answers the close frame itself (compatibility date from 2026-04-07): the room closes the other end. */
  async webSocketClose(ws: WorkerWebSocket): Promise<void> {
    this.room.closed(roomSocket(ws));
  }

  async webSocketError(ws: WorkerWebSocket): Promise<void> {
    this.room.closed(roomSocket(ws));
  }

  async alarm(): Promise<void> {
    await this.room.alarm();
  }
}

/** A device whose sign-in the Worker checked, as `device` above wrote it. */
function signedDevice(request: Request): SignedDevice | undefined {
  const said = parse(decodeURIComponent(request.headers.get(SIGNED_DEVICE) ?? '')) as Partial<SignedDevice> | undefined;
  const { room, email, until } = said ?? {};
  if (typeof room !== 'string' || typeof email !== 'string' || typeof until !== 'number') return undefined;
  return { room, email, until };
}

/** One home room, as a Durable Object (0.21.0). */
export class HomeRoom {
  private readonly ctx: DurableObjectState;
  private readonly home: Home;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    // The relay's ping, answered with no wake: when the last one came tells a computer that sleeps from one that works.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.home = new Home({
      load: () => ctx.storage.get<HomeKept>('home'),
      save: (kept) => ctx.storage.put('home', kept),
      drop: () => dropAll(ctx),
      alarm: (at) => ctx.storage.setAlarm(at),
      sockets: (tag) => openSockets(ctx, tag).map((ws) => this.socketOf(ws)),
    });
  }

  private socketOf(ws: WorkerWebSocket): HomeSocket {
    const { ctx } = this;
    return {
      role: ws.deserializeAttachment() as HomeRole,
      get answered() {
        return ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime();
      },
      ...sending(ws),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const secret = secretOf(request);
    if (request.method === 'POST' && pathname === '/create') {
      return json(await this.home.create(parse(await request.text())));
    }
    if (request.method === 'POST' && pathname === '/end') return json(await this.home.end(secret));
    const connection = CONNECTION.exec(pathname)?.[1];
    const signed = pathname === '/device' ? signedDevice(request) : undefined;
    if (request.method !== 'GET' || (pathname !== '/control' && connection === undefined && signed === undefined)) {
      return json(NOT_FOUND);
    }
    if (!isUpgrade(request)) return json(UPGRADE);
    let client: WorkerWebSocket | undefined;
    const open = (role: HomeRole): HomeSocket => {
      const pair = accept(this.ctx, role, homeTags(role));
      client = pair.client;
      return this.socketOf(pair.kept);
    };
    const admitted =
      signed !== undefined
        ? await this.home.join(signed, open)
        : connection !== undefined
          ? await this.home.answer(connection, secret, open)
          : await this.home.openControl(secret, open);
    return 'status' in admitted ? json(admitted) : upgraded(client);
  }

  async webSocketMessage(ws: WorkerWebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.home.message(this.socketOf(ws), message);
  }

  /** Cloudflare asks an object whose sockets hibernate to answer a close frame itself, whatever its settings
   * (developers.cloudflare.com/workers/runtime-apis/websockets); done already, it does nothing. After an error it takes
   * the socket out of the room's open ones. */
  async webSocketClose(ws: WorkerWebSocket): Promise<void> {
    const role = ws.deserializeAttachment() as HomeRole | null;
    try {
      ws.close();
    } catch {}
    await this.home.closed(role);
  }

  async webSocketError(ws: WorkerWebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    await this.home.alarm();
  }
}
