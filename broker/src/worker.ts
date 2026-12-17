// The meeting point of remote pairings (ws#14736 part 2): a Cloudflare Worker with one Durable Object per pairing.
// Routes:
//   GET  /pair/<id>                          a static page, the same for every id, with no script and no effect
//   POST /v1/pairings {"id","agentSeat","browserSeat"}  a room for a new pairing
//   GET  /v1/pairings/<id>/control           the browser relay's control WebSocket (browser seat)
//   GET  /v1/pairings/<id>/c/<connection>    one end of a connection (either seat)
//   POST /v1/pairings/<id>/seat {"next"}     a seat's next secret
//   POST /v1/pairings/<id>/end               ends the pairing
// A seat proves itself with `Authorization: Seat <secret>`, never in the address (addresses are logged). A request that
// carries an Origin header (a web page) is refused everywhere but the static page; any other address is 404; a body is
// read only up to 2 KiB; and each address may make 10 rooms and 300 other calls a minute (per Cloudflare location). The
// room's logic is room.ts; its sockets hibernate, so an idle pairing costs nothing.
import { type Answer, type Kept, type Role, Room, type RoomSocket, tagsOf } from './room.ts';
import type { DurableObjectState, Env, RateLimit, WorkerWebSocket } from './types.ts';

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

const json = ({ status, body }: Answer): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const ROOM_ROUTE = /^\/v1\/pairings\/([A-Za-z0-9_-]{22})(\/(?:control|seat|end|c\/[A-Za-z0-9_-]{22}))$/;
const TOO_LARGE: Answer = { status: 413, body: { error: 'a body is 2 KiB at most' } };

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && /^\/pair\/[A-Za-z0-9_-]{22}$/.test(url.pathname)) {
      return new Response(PAGE, { headers: PAGE_HEADERS });
    }
    if (request.headers.has('origin')) return json({ status: 403, body: { error: 'not from a web page' } });
    if (request.method === 'POST' && url.pathname === '/v1/pairings') {
      if (!(await allowed(env.CREATE_LIMIT, request))) return json(SLOW_DOWN);
      const text = await readText(request);
      if (text === undefined) return json(TOO_LARGE);
      const body = parse(text);
      const id = (body as { id?: unknown } | undefined)?.id;
      if (typeof id !== 'string' || !ID.test(id)) {
        return json({ status: 400, body: { error: 'id: 22 base64url characters' } });
      }
      return room(env, id).fetch(new Request('https://room/create', { method: 'POST', body: text }));
    }
    const [, id, rest] = ROOM_ROUTE.exec(url.pathname) ?? [];
    if (id === undefined || rest === undefined) return json({ status: 404, body: { error: 'not found' } });
    if (!(await allowed(env.CALL_LIMIT, request))) return json(SLOW_DOWN);
    if (request.method === 'POST') {
      const text = await readText(request);
      if (text === undefined) return json(TOO_LARGE);
      const headers = new Headers();
      const authorization = request.headers.get('authorization');
      if (authorization !== null) headers.set('authorization', authorization);
      return room(env, id).fetch(new Request(`https://room${rest}`, { method: 'POST', headers, body: text }));
    }
    // A WebSocket upgrade goes to the room whole, as Cloudflare's examples pass it; a GET has no body to cap.
    return room(env, id).fetch(new Request(`https://room${rest}`, request));
  },
};

function room(env: Env, id: string) {
  return env.ROOMS.get(env.ROOMS.idFromName(id));
}

/** The room's view of a hibernatable socket: its role rides on the socket, so it survives hibernation. A send or close
 * on a socket that is already closing is dropped. */
function roomSocket(ws: WorkerWebSocket): RoomSocket {
  return {
    role: ws.deserializeAttachment() as Role,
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
  };
}

/** One room, as a Durable Object. */
export class PairingRoom {
  private readonly ctx: DurableObjectState;
  private readonly room: Room;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    this.room = new Room({
      load: () => ctx.storage.get<Kept>('room'),
      save: (kept) => ctx.storage.put('room', kept),
      drop: async () => {
        await ctx.storage.deleteAlarm();
        await ctx.storage.deleteAll();
      },
      alarm: (at) => ctx.storage.setAlarm(at),
      // A socket closing or closed is still listed for a while: the room sees only open ones.
      sockets: (tag) =>
        (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag))
          .filter((ws) => ws.readyState !== 2 && ws.readyState !== 3)
          .map(roomSocket),
    });
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const secret = /^Seat (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
    if (request.method === 'POST' && pathname === '/create') {
      return json(await this.room.create(parse(await request.text())));
    }
    if (request.method === 'POST' && pathname === '/seat') {
      return json(await this.room.reseat(secret, parse(await request.text())));
    }
    if (request.method === 'POST' && pathname === '/end') return json(await this.room.end(secret));
    const connection = /^\/c\/([^/]+)$/.exec(pathname)?.[1];
    if (request.method !== 'GET' || (pathname !== '/control' && connection === undefined)) {
      return json({ status: 404, body: { error: 'not found' } });
    }
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return json({ status: 426, body: { error: 'a WebSocket upgrade' } });
    }
    let client: WorkerWebSocket | undefined;
    const open = (role: Role): RoomSocket => {
      const pair = new WebSocketPair();
      client = pair[0];
      const server = pair[1];
      server.serializeAttachment(role);
      this.ctx.acceptWebSocket(server, tagsOf(role));
      return roomSocket(server);
    };
    const admitted =
      connection === undefined
        ? await this.room.openControl(secret, open)
        : await this.room.join(connection, secret, open);
    if ('status' in admitted) return json(admitted);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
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
