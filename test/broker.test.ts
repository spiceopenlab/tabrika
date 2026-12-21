import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { type HomeRole, homeTags, ownerHash } from '../broker/src/home.ts';
import { PAGE_FILES, type PageFile } from '../broker/src/page.generated.ts';
import {
  type Answer,
  type Kept,
  LONGEST_MS,
  MAX_CONNECTIONS,
  type Role,
  Room,
  type RoomSocket,
  type RoomStore,
  seatHash,
  tagsOf,
  UNCONFIRMED_MS,
} from '../broker/src/room.ts';
import type { DurableObjectNamespace, DurableObjectState, Env, WorkerWebSocket } from '../broker/src/types.ts';
import worker, { addressKey, HomeRoom, PairingRoom } from '../broker/src/worker.ts';
import { meetingPointSwap, pairingLinkIn } from '../extension/src/pairing.ts';
import { AUDIENCE, FakeTeam, newKey } from './access-team.ts';

const AGENT = 'a'.repeat(43);
const BROWSER = 'b'.repeat(43);
const CONNECTION = 'C'.repeat(22);
const HOUR = 3_600_000;

class FakeSocket implements RoomSocket {
  readonly sent: (string | ArrayBuffer)[] = [];
  closedWith: [number, string] | undefined;
  readonly role: Role;
  private readonly open: Set<FakeSocket>;
  constructor(role: Role, open: Set<FakeSocket>) {
    this.role = role;
    this.open = open;
  }
  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }
  close(code: number, reason: string): void {
    this.closedWith ??= [code, reason];
    this.open.delete(this);
  }
  get texts(): unknown[] {
    return this.sent.filter((data): data is string => typeof data === 'string').map((text) => JSON.parse(text));
  }
}

interface MemoryStore extends RoomStore {
  kept: Kept | undefined;
  alarms: number[];
  open: Set<FakeSocket>;
}

function memoryStore(): MemoryStore {
  const store: MemoryStore = {
    kept: undefined,
    alarms: [],
    open: new Set(),
    async load() {
      return store.kept === undefined ? undefined : structuredClone(store.kept);
    },
    async save(kept) {
      store.kept = structuredClone(kept);
    },
    async drop() {
      store.kept = undefined;
    },
    async alarm(at) {
      store.alarms.push(at);
    },
    sockets(tag) {
      return [...store.open].filter((socket) => tag === undefined || tagsOf(socket.role).includes(tag));
    },
  };
  return store;
}

async function newRoom() {
  const clock = { now: Date.parse('2026-12-18T08:00:00Z') };
  const store = memoryStore();
  const room = new Room(store, () => clock.now);
  const created = await room.create({ agentSeat: await seatHash(AGENT), browserSeat: await seatHash(BROWSER) });
  assert.equal(created.status, 201);
  const open = (role: Role) => {
    const socket = new FakeSocket(role, store.open);
    store.open.add(socket);
    return socket;
  };
  /** The socket the room admitted, or the test fails with the room's answer. */
  const admitted = async (answer: Promise<Answer | RoomSocket>): Promise<FakeSocket> => {
    const result = await answer;
    assert.ok(result instanceof FakeSocket, JSON.stringify(result));
    return result;
  };
  const status = async (answer: Promise<Answer | RoomSocket>) => ((await answer) as Answer).status;
  /** Both seats re-registered, as after the first handshake. */
  const seat = async () => {
    const next = { agent: 'n'.repeat(43), browser: 'm'.repeat(43) };
    await room.reseat(AGENT, { next: await seatHash(next.agent) });
    await room.reseat(BROWSER, { next: await seatHash(next.browser) });
    return next;
  };
  return { room, store, clock, open, admitted, status, seat };
}

const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe('the meeting point room', () => {
  it('refuses a socket without its seat secret', async () => {
    const { room, open, status, store } = await newRoom();
    assert.equal(await status(room.openControl(undefined, open)), 403);
    assert.equal(await status(room.openControl(AGENT, open)), 403, 'the agent cannot take the browser seat');
    assert.equal(await status(room.join(CONNECTION, 'x'.repeat(43), open)), 403);
    assert.equal(await status(room.join('short', AGENT, open)), 400);
    assert.equal(store.open.size, 0, 'nothing was opened');
  });

  it('refuses an agent connection while the browser is not connected', async () => {
    const { room, open, status } = await newRoom();
    assert.equal(await status(room.join(CONNECTION, AGENT, open)), 503);
  });

  it('announces a new connection on the control socket and joins only its two sockets', async () => {
    const { room, open, admitted, status } = await newRoom();
    const control = await admitted(room.openControl(BROWSER, open));
    const agent = await admitted(room.join(CONNECTION, AGENT, open));
    assert.deepEqual(control.texts, [{ open: CONNECTION }]);
    const browser = await admitted(room.join(CONNECTION, BROWSER, open));
    assert.deepEqual(agent.texts, [{ joined: true }], 'the agent starts TLS once the browser is there');
    await room.message(agent, bytes('client hello'));
    await room.message(browser, bytes('server hello'));
    await room.message(agent, 'a text frame is not passed on');
    assert.equal(browser.sent.length, 1);
    assert.equal(agent.sent.length, 2);
    assert.equal(await status(room.join(CONNECTION, BROWSER, open)), 409, 'a third socket on one connection id');
    assert.equal(await status(room.join(CONNECTION, AGENT, open)), 409);
    assert.equal(await status(room.join('D'.repeat(22), BROWSER, open)), 409, 'no agent waits on that id');
    const other = await admitted(room.join('E'.repeat(22), AGENT, open));
    await room.message(other, bytes('nobody joined yet'));
    assert.equal(other.closedWith?.[0], 4003);
    assert.equal(browser.sent.length, 1, 'bytes never cross to another connection');
    room.closed(agent);
    assert.ok(browser.closedWith, 'a connection cut by one end ends');
    assert.equal(control.closedWith, undefined);
  });

  it('lets a reconnecting relay take its place with its secret, and tells it of connections still waiting', async () => {
    const { room, open, admitted } = await newRoom();
    const first = await admitted(room.openControl(BROWSER, open));
    await admitted(room.join(CONNECTION, AGENT, open));
    const second = await admitted(room.openControl(BROWSER, open));
    assert.equal(first.closedWith?.[0], 4000);
    assert.deepEqual(second.texts, [{ open: CONNECTION }]);
    await admitted(room.join('E'.repeat(22), AGENT, open));
    assert.deepEqual(second.texts, [{ open: CONNECTION }, { open: 'E'.repeat(22) }]);
    assert.equal(first.sent.length, 1, 'the replaced socket hears nothing new');
  });

  it('keeps the link secrets until both seats re-registered, then only the new ones', async () => {
    const { room } = await newRoom();
    const [nextAgent, nextBrowser] = ['n'.repeat(43), 'm'.repeat(43)];
    assert.deepEqual((await room.reseat(AGENT, { next: await seatHash(nextAgent) })).body, { seated: false });
    assert.equal(await room.seatOf(AGENT), 'agent', 'the old one still works');
    assert.equal(await room.seatOf(nextAgent), 'agent');
    assert.equal(await room.seatOf(nextBrowser), undefined);
    assert.equal((await room.reseat(BROWSER, { next: await seatHash(nextAgent) })).status, 400, 'one secret for two');
    assert.deepEqual((await room.reseat(BROWSER, { next: await seatHash(nextBrowser) })).body, { seated: true });
    assert.equal(await room.seatOf(AGENT), undefined);
    assert.equal(await room.seatOf(BROWSER), undefined);
    assert.equal(await room.seatOf(nextAgent), 'agent');
    assert.equal(await room.seatOf(nextBrowser), 'browser');
    const again = await room.reseat(nextAgent, { next: await seatHash(nextAgent) });
    assert.deepEqual(again.body, { seated: true }, 'a retry after a crash is answered again');
    assert.equal((await room.reseat(nextAgent, { next: await seatHash('o'.repeat(43)) })).status, 409);
    assert.equal((await room.reseat('z'.repeat(43), { next: await seatHash('y'.repeat(43)) })).status, 403);
  });

  it('ends an unconfirmed room after 10 minutes, and a confirmed one at its time', async () => {
    const { room, store, clock, open, admitted } = await newRoom();
    assert.deepEqual(store.alarms, [clock.now + UNCONFIRMED_MS]);
    const control = await admitted(room.openControl(BROWSER, open));
    clock.now += UNCONFIRMED_MS;
    await room.alarm();
    assert.equal(store.kept, undefined);
    assert.equal(control.closedWith?.[0], 4001);
    assert.equal(await room.seatOf(AGENT), undefined);

    const confirmed = await newRoom();
    const next = await confirmed.seat();
    const relay = await confirmed.admitted(confirmed.room.openControl(next.browser, confirmed.open));
    const until = confirmed.clock.now + 8 * HOUR;
    await confirmed.room.message(relay, JSON.stringify({ confirm: until }));
    assert.deepEqual(relay.texts, [{ confirmed: until }]);
    confirmed.clock.now += UNCONFIRMED_MS;
    await confirmed.room.alarm();
    assert.notEqual(confirmed.store.kept, undefined, 'confirmed: it lives on');
    assert.equal(confirmed.store.alarms.at(-1), until);
    confirmed.clock.now = until;
    await confirmed.room.alarm();
    assert.equal(confirmed.store.kept, undefined);
    assert.equal(relay.closedWith?.[0], 4001);
  });

  it('takes a confirmation only from the control socket, once both seats re-registered, and never past 7 days', async () => {
    const { room, store, clock, open, admitted, seat } = await newRoom();
    const early = await admitted(room.openControl(BROWSER, open));
    await room.message(early, JSON.stringify({ confirm: clock.now + HOUR }));
    assert.equal(store.kept?.until, undefined, 'the link secrets still work: no confirmation yet');
    assert.match(String((early.texts[0] as { unconfirmed?: string }).unconfirmed), /re-register/);
    const next = await seat();
    assert.equal(early.closedWith?.[0], 4004, 'a socket opened with a link secret is closed at seating');
    await room.message(early, JSON.stringify({ confirm: clock.now + HOUR }));
    assert.equal(store.kept?.until, undefined, 'and it confirms nothing, even if its close is slow');
    const control = await admitted(room.openControl(next.browser, open));
    const agent = await admitted(room.join(CONNECTION, next.agent, open));
    await room.message(agent, JSON.stringify({ confirm: clock.now + HOUR }));
    assert.equal(store.kept?.until, undefined, 'an agent socket confirms nothing');
    await room.message(control, JSON.stringify({ confirm: clock.now - 1 }));
    await room.message(control, 'not json');
    assert.equal(store.kept?.until, undefined);
    await room.message(control, JSON.stringify({ confirm: clock.now + HOUR }));
    assert.equal(store.kept?.until, clock.now + HOUR, 'a control socket opened with the new secret confirms');
    const longest = (store.kept?.created ?? 0) + LONGEST_MS;
    await room.message(control, JSON.stringify({ confirm: longest + 5 * 60_000 }));
    assert.equal(store.kept?.until, longest, 'past the longest life, it is cut to it');
  });

  it('closes every socket when both seats re-register, so the link secrets keep no open door', async () => {
    const { room, open, admitted, seat } = await newRoom();
    const control = await admitted(room.openControl(BROWSER, open));
    const agent = await admitted(room.join(CONNECTION, AGENT, open));
    const browser = await admitted(room.join(CONNECTION, BROWSER, open));
    const next = await seat();
    for (const socket of [control, agent, browser]) assert.equal(socket.closedWith?.[0], 4004);
    const again = await admitted(room.openControl(next.browser, open));
    assert.deepEqual(again.role, { kind: 'control', seated: true });
  });

  it('ends the room for either seat or the control socket, and closes every socket', async () => {
    const { room, store, open, admitted, status } = await newRoom();
    const control = await admitted(room.openControl(BROWSER, open));
    const agent = await admitted(room.join(CONNECTION, AGENT, open));
    assert.equal((await room.end('q'.repeat(43))).status, 403);
    assert.equal((await room.end(AGENT)).status, 200);
    assert.equal(store.kept, undefined);
    assert.equal(control.closedWith?.[0], 4001);
    assert.equal(agent.closedWith?.[0], 4001);
    assert.equal(await status(room.openControl(BROWSER, open)), 404);

    const other = await newRoom();
    const relay = await other.admitted(other.room.openControl(BROWSER, other.open));
    await other.room.message(relay, JSON.stringify({ end: true }));
    assert.equal(other.store.kept, undefined);
  });

  it('limits the connections open at once', async () => {
    const { room, open, admitted, status } = await newRoom();
    await admitted(room.openControl(BROWSER, open));
    for (let at = 0; at < MAX_CONNECTIONS; at++) {
      await admitted(room.join(`${String(at).padStart(2, '0')}${'x'.repeat(20)}`, AGENT, open));
    }
    assert.equal(await status(room.join('Z'.repeat(22), AGENT, open)), 429);
  });

  it('refuses a second room for an id, and two seats with one secret', async () => {
    const { room } = await newRoom();
    const hash = await seatHash(AGENT);
    assert.equal((await room.create({ agentSeat: hash, browserSeat: await seatHash(BROWSER) })).status, 409);
    const fresh = new Room(memoryStore());
    assert.equal((await fresh.create({ agentSeat: hash, browserSeat: hash })).status, 400);
    assert.equal((await fresh.create({ agentSeat: 'short', browserSeat: hash })).status, 400);
  });
});

/** A socket of the platform. `other` is its other side, in a pair the Worker made: what the room sent it is in the
 * room's own side. */
class FakeWebSocket implements WorkerWebSocket {
  readonly sent: (string | ArrayBuffer)[] = [];
  closed: number | undefined;
  attachment: unknown;
  readyState = 1;
  other: FakeWebSocket | undefined;
  send(data: string | ArrayBuffer): void {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
  }
  close(code?: number): void {
    if (this.readyState !== 1) throw new Error('not open');
    this.closed = code ?? 1005;
    this.readyState = 2;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

/** What Cloudflare's runtime has and Node lacks: a pair of sockets, the platform's own answer to a text, and an answer
 * that hands a socket over. */
class FakePair {
  readonly 0 = new FakeWebSocket();
  readonly 1 = new FakeWebSocket();
  constructor() {
    this[0].other = this[1];
  }
}
class FakeAutoResponse {
  readonly request: string;
  readonly response: string;
  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}
const NodeResponse = globalThis.Response;
class WorkerResponse extends NodeResponse {
  readonly webSocket: FakeWebSocket | undefined;
  constructor(
    body?: ConstructorParameters<typeof Response>[0],
    init: ResponseInit & { webSocket?: FakeWebSocket } = {},
  ) {
    const { webSocket, ...plain } = init;
    super(body, plain.status === 101 ? { ...plain, status: 200 } : plain);
    if (plain.status === 101) Object.defineProperty(this, 'status', { value: 101 });
    this.webSocket = webSocket;
  }
}

/** The platform under one Durable Object. */
function platform() {
  const data = new Map<string, unknown>();
  const sockets: { ws: WorkerWebSocket; tags: string[] }[] = [];
  const state: { alarm: number | undefined; auto: unknown; answered: Map<WorkerWebSocket, Date> } = {
    alarm: undefined,
    auto: undefined,
    answered: new Map(),
  };
  const ctx: DurableObjectState = {
    storage: {
      get: async <T>(key: string) => data.get(key) as T | undefined,
      put: async <T>(key: string, value: T) => void data.set(key, structuredClone(value)),
      deleteAll: async () => data.clear(),
      setAlarm: async (at) => {
        state.alarm = at;
      },
      deleteAlarm: async () => {
        state.alarm = undefined;
      },
    },
    acceptWebSocket: (ws, tags = []) => void sockets.push({ ws, tags }),
    // Like the platform, it lists closing and closed sockets too.
    getWebSockets: (tag) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)).map((s) => s.ws),
    setWebSocketAutoResponse: (pair) => {
      state.auto = { ...pair };
    },
    getWebSocketAutoResponseTimestamp: (ws) => state.answered.get(ws) ?? null,
  };
  return { ctx, data, state };
}

/** The Durable Objects of one class, by name. */
function objects<T extends { fetch(request: Request): Promise<Response> }>(make: (ctx: DurableObjectState) => T) {
  const rooms = new Map<string, { room: T } & ReturnType<typeof platform>>();
  const names: DurableObjectNamespace = {
    idFromName: (name) => name,
    get: (id) => {
      const name = String(id);
      let found = rooms.get(name);
      if (found === undefined) {
        const under = platform();
        found = { room: make(under.ctx), ...under };
        rooms.set(name, found);
      }
      const { room } = found;
      return { fetch: (request: Request) => room.fetch(request) };
    },
  };
  return { rooms, names };
}

function env(settings: Omit<Env, 'ROOMS' | 'HOMES'> = {}) {
  const pairings = objects((ctx) => new PairingRoom(ctx));
  const homes = objects((ctx) => new HomeRoom(ctx));
  const kept: Env = { ...settings, ROOMS: pairings.names, HOMES: homes.names };
  return { env: kept, rooms: pairings.rooms, homes: homes.rooms };
}

before(() => {
  Object.assign(globalThis, {
    WebSocketPair: FakePair,
    WebSocketRequestResponsePair: FakeAutoResponse,
    Response: WorkerResponse,
  });
});
after(() => {
  globalThis.Response = NodeResponse;
});

/** A binding that lets each address make so many calls. */
function limit(max: number) {
  const counts = new Map<string, number>();
  return {
    limit: async ({ key }: { key: string }) => {
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return { success: (counts.get(key) ?? 0) <= max };
    },
  };
}

const HOST = 'tabrika.example.com'; // any host: the Worker names none
const at = (path: string, init: RequestInit = {}, host = HOST) => new Request(`https://${host}${path}`, init);
const seat = (secret: string) => ({ authorization: `Seat ${secret}` });

describe('the meeting point worker', () => {
  const ID = 'R'.repeat(22);

  async function created() {
    const made = env();
    const body = JSON.stringify({ id: ID, agentSeat: await seatHash(AGENT), browserSeat: await seatHash(BROWSER) });
    assert.equal((await worker.fetch(at('/v1/pairings', { method: 'POST', body }), made.env)).status, 201);
    return { ...made, body };
  }

  it('makes a room, refuses web pages, and passes seat requests to the room', async () => {
    const { env: rooms, body } = await created();
    const fromPage = await worker.fetch(
      at('/v1/pairings', { method: 'POST', body, headers: { origin: 'https://evil.example' } }),
      rooms,
    );
    assert.equal(fromPage.status, 403);
    assert.equal((await worker.fetch(at('/v1/pairings', { method: 'POST', body }), rooms)).status, 409);
    const next = JSON.stringify({ next: await seatHash('n'.repeat(43)) });
    const reseated = await worker.fetch(
      at(`/v1/pairings/${ID}/seat`, { method: 'POST', body: next, headers: seat(AGENT) }),
      rooms,
    );
    assert.deepEqual(await reseated.json(), { seated: false });
    assert.equal((await worker.fetch(at(`/v1/pairings/${ID}/control`, { headers: seat(BROWSER) }), rooms)).status, 426);
    const noSeat = { headers: { ...seat('x'.repeat(43)), upgrade: 'websocket' } };
    assert.equal((await worker.fetch(at(`/v1/pairings/${ID}/control`, noSeat), rooms)).status, 403);
    assert.equal(
      (await worker.fetch(at(`/v1/pairings/${ID}/end`, { method: 'POST', headers: seat('x'.repeat(43)) }), rooms))
        .status,
      403,
    );
    assert.equal(
      (await worker.fetch(at(`/v1/pairings/${ID}/end`, { method: 'POST', headers: seat(BROWSER) }), rooms)).status,
      200,
    );
    assert.equal((await worker.fetch(at('/v1/pairings', { method: 'POST', body: '{"id":"bad"}' }), rooms)).status, 400);
    assert.equal((await worker.fetch(at('/v1/other'), rooms)).status, 404);
    const create = { method: 'POST', body: '{}', headers: seat(BROWSER) };
    assert.equal((await worker.fetch(at(`/v1/pairings/${ID}/create`, create), rooms)).status, 404, 'only known routes');
  });

  it('reads a body only up to 2 KiB', async () => {
    const { env: rooms } = await created();
    const big = JSON.stringify({ id: ID, pad: 'x'.repeat(4096) });
    const stated = { method: 'POST', body: big, headers: { 'content-length': String(big.length) } };
    assert.equal((await worker.fetch(at('/v1/pairings', stated), rooms)).status, 413);
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < 4; at++) controller.enqueue(new Uint8Array(1024).fill(32));
        controller.close();
      },
    });
    const unstated = { method: 'POST', body: streamed, duplex: 'half', headers: seat(BROWSER) } as RequestInit;
    assert.equal((await worker.fetch(at(`/v1/pairings/${ID}/seat`, unstated), rooms)).status, 413);
  });

  it('counts an IPv6 address by its /64', () => {
    assert.equal(addressKey('192.0.2.7'), '192.0.2.7');
    assert.equal(addressKey('2001:db8:0:12:abcd::1'), '2001:db8:0:12::/64');
    assert.equal(addressKey('2001:DB8:0000:0012:ffff:1:2:3'), '2001:db8:0:12::/64');
    assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(addressKey('::1'), '0:0:0:0::/64');
  });

  it('slows down an address past its limits', async () => {
    const { env: rooms } = env({ CREATE_LIMIT: limit(1), CALL_LIMIT: limit(2) });
    const from = (ip: string, init: RequestInit = {}) => ({
      ...init,
      headers: { 'cf-connecting-ip': ip, ...init.headers },
    });
    const [agentSeat, browserSeat] = [await seatHash(AGENT), await seatHash(BROWSER)];
    const body = (id: string) => JSON.stringify({ id, agentSeat, browserSeat });
    const post = (id: string, ip: string) =>
      worker.fetch(at('/v1/pairings', from(ip, { method: 'POST', body: body(id) })), rooms);
    assert.equal((await post('S'.repeat(22), '192.0.2.1')).status, 201);
    assert.equal((await post('T'.repeat(22), '192.0.2.1')).status, 429);
    assert.equal((await post('U'.repeat(22), '192.0.2.2')).status, 201, 'another address is not slowed');
    const end = () =>
      worker.fetch(at(`/v1/pairings/${'S'.repeat(22)}/end`, from('192.0.2.1', { method: 'POST' })), rooms);
    assert.equal((await end()).status, 403);
    assert.equal((await end()).status, 403);
    assert.equal((await end()).status, 429);
  });

  it('keeps each socket role on the socket, so a woken room passes bytes and closes the other end', async () => {
    const { env: rooms, rooms: made } = await created();
    const found = made.get(ID);
    assert.ok(found);
    const { room, ctx } = found;
    const accept = (role: Role) => {
      const ws = new FakeWebSocket();
      ws.serializeAttachment(role);
      ctx.acceptWebSocket(ws, tagsOf(role));
      return ws;
    };
    const control = accept({ kind: 'control', seated: false });
    const agent = accept({ kind: 'connection', id: CONNECTION, seat: 'agent' });
    const browser = accept({ kind: 'connection', id: CONNECTION, seat: 'browser' });
    const woken = new PairingRoom(ctx);
    await woken.webSocketMessage(agent, bytes('client hello'));
    assert.equal(browser.sent.length, 1);
    browser.readyState = 3;
    await woken.webSocketClose(browser);
    assert.equal(agent.closed, 1000, 'the other end closes too');
    assert.equal(control.closed, undefined);
    const second = 'D'.repeat(22);
    const agent2 = accept({ kind: 'connection', id: second, seat: 'agent' });
    const browser2 = accept({ kind: 'connection', id: second, seat: 'browser' });
    browser2.close(1000);
    await woken.webSocketMessage(agent2, bytes('to a closing end'));
    assert.equal(browser2.sent.length, 0, 'a closing socket is not an open end');
    assert.equal(agent2.closed, 4003);
    await room.webSocketMessage(control, JSON.stringify({ end: true }));
    assert.equal(control.closed, 4001);
    const end = await worker.fetch(at(`/v1/pairings/${ID}/end`, { method: 'POST', headers: seat(BROWSER) }), rooms);
    assert.equal(end.status, 404, 'the room is gone');
  });
});

describe('a pairing link’s address on a hub', () => {
  const LINK = `/pair/${'I'.repeat(22)}`;
  const HERE = `${LINK}?here=1`;
  /** Stand-ins for the page writer's files: these tests are of what the hub does with them, whatever they say. */
  const HTML = 'text/html; charset=utf-8';
  const FILES: Record<string, PageFile> = {
    '/pair': { type: HTML, body: 'the link’s page' },
    '/here': { type: HTML, body: 'the page its button opens' },
    '/here.js': { type: 'text/javascript; charset=utf-8', body: 'its script' },
  };
  const all = PAGE_FILES as Record<string, PageFile>;
  const own = { ...PAGE_FILES };
  const put = (files: Record<string, PageFile>): void => {
    for (const path of Object.keys(all)) delete all[path];
    Object.assign(all, files);
  };
  before(() => put({ ...own, ...FILES }));
  after(() => put(own));

  /** Each setting of the sign-in by email: the pages at a link's address are the same with all of them. */
  const SETTINGS = [{}, { ACCESS_TEAM: 'team.cloudflareaccess.com', ACCESS_AUD: AUDIENCE }];
  const ask = (path: string, init: RequestInit = {}, settings = {}) => worker.fetch(at(path, init), env(settings).env);
  const shown = async (path: string, init: RequestInit = {}) => {
    const answer = await ask(path, init);
    return answer.status === 200 ? answer.text() : answer.status;
  };

  it('is one page for every link, with a button that opens the other at the same address', async () => {
    for (const id of ['I'.repeat(22), '-'.repeat(22), `${'a_B-9'.repeat(4)}zZ`]) {
      for (const settings of SETTINGS) {
        for (const [query, page] of [
          ['', '/pair'],
          ['?here=1', '/here'],
        ] as const) {
          const answer = await ask(`/pair/${id}${query}`, {}, settings);
          assert.equal(answer.status, 200, `${id}${query}`);
          assert.equal(await answer.text(), FILES[page]?.body, `${id}${query}`);
        }
      }
    }
    assert.equal(await shown('/here.js'), 'its script');
  });

  it('gives each of the two its own rules: no script on the first, a form that stays here', async () => {
    const rules = {
      'content-type': HTML,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
    };
    const policies = {
      [LINK]:
        "default-src 'none'; script-src 'none'; style-src 'self'; font-src 'self'; connect-src 'none'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      [`${LINK}?x=1`]:
        "default-src 'none'; script-src 'none'; style-src 'self'; font-src 'self'; connect-src 'none'; " +
        "base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      [HERE]:
        "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    };
    for (const [path, policy] of Object.entries(policies)) {
      const answer = await ask(path);
      assert.equal(answer.headers.get('content-security-policy'), policy, path);
      for (const [name, value] of Object.entries(rules))
        assert.equal(answer.headers.get(name), value, `${path} ${name}`);
      for (const name of ['access-control-allow-origin', 'set-cookie', 'location', 'link', 'refresh']) {
        assert.equal(answer.headers.get(name), null, `${path} ${name}`);
      }
    }
    const script = await ask('/here.js');
    assert.equal(script.headers.get('content-type'), FILES['/here.js']?.type);
    for (const name of ['cache-control', 'referrer-policy', 'x-content-type-options', 'cross-origin-resource-policy']) {
      assert.equal(script.headers.get(name), rules[name as keyof typeof rules], name);
    }
  });

  it('runs a script at one query alone, which a browser with Tabrika takes for the link itself', async () => {
    const host = HOST;
    const part = `${'c'.repeat(43)}.my-agent.3600.w:crm.example.com`;
    const taken = (query: string) => {
      const url = `https://${host}${LINK}${query}#${part}`;
      const link = pairingLinkIn({ url, port: 9340, agentTab: false, attached: false, hubs: [host] });
      const swap = meetingPointSwap({ tabId: 1, frameId: 0, url }, [host]);
      assert.equal(link === undefined, swap === undefined, `the two swaps differ at ${query}`);
      return link !== undefined;
    };
    assert.deepEqual([await shown(HERE), taken('?here=1')], [FILES['/here']?.body, true]);
    assert.equal(await shown(`${LINK}?`), FILES['/pair']?.body, 'an empty query is none');
    for (const query of [
      '',
      '?here',
      '?here=',
      '?here=2',
      '?here=11',
      '?here=01',
      '?here=1&',
      '?&here=1',
      '?here=1&x',
      '?here=1&here=1',
      '?here=2&here=1',
      '?here=1&here=2',
      '?x=1&here=1',
      '?here=1?',
      '?here=1%20',
      '?here=%31',
      '?%68ere=1',
      '?Here=1',
      '?HERE=1',
      '?x=1',
    ]) {
      assert.equal(await shown(`${LINK}${query}`), FILES['/pair']?.body, query);
      assert.equal(taken(query), query === '', query);
    }
  });

  it('answers 404 for another id, another method and the two pages’ own names', async () => {
    for (const path of [
      '/pair',
      '/here',
      '/pair/',
      '/here/',
      `/pair/${'I'.repeat(21)}`,
      `/pair/${'I'.repeat(23)}`,
      `/pair/${'I'.repeat(21)}.`,
      `/pair/${'I'.repeat(21)}=`,
      `/pair/${'I'.repeat(21)}%49`,
      `/pair/${'I'.repeat(21)}é`,
      `${LINK}/`,
      `${LINK}/x`,
      `/${LINK}`,
      `/Pair/${'I'.repeat(22)}`,
      `/here/${'I'.repeat(22)}`,
      '/pair/__proto__',
      '/pair.html',
      '/here.ts',
    ]) {
      for (const query of ['', '?here=1']) assert.equal(await shown(`${path}${query}`), 404, `${path}${query}`);
    }
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const path of [LINK, HERE, '/here.js'])
        assert.equal(await shown(path, { method }), 404, `${method} ${path}`);
    }
  });
});

describe('the hub’s addresses for devices', () => {
  const ROOM = 'H'.repeat(22);
  const SECRET = 's'.repeat(43);
  const SOCKET = `/device/socket/${ROOM}`;
  const EMAIL = 'ana@example.com';
  const [KEY, OTHER_KEY] = [newKey('key-1'), newKey('key-2')];
  let teams = 0;

  /** A hub whose owner set the sign-in, each time with a team of its own: the Worker keeps a team's keys. */
  function hub(settings: Omit<Env, 'ROOMS' | 'HOMES'> = {}, host = HOST) {
    teams += 1;
    const team = new FakeTeam(`team-${teams}`, [KEY]);
    mock.method(globalThis, 'fetch', team.fetch);
    const made = env({ ACCESS_TEAM: team.domain, ACCESS_AUD: AUDIENCE, ...settings });
    const ask = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
      worker.fetch(at(path, { ...init, headers }, host), made.env);
    const signed = (more: Record<string, unknown> = {}) => ({
      'cf-access-jwt-assertion': team.token(team.claims(Date.now(), more)),
    });
    /** What a page of the hub opens a socket with. */
    const upgrade = { upgrade: 'websocket', origin: `https://${host}` };
    const create = async (seatOf = SECRET) =>
      ask('/v1/homes', {}, { method: 'POST', body: JSON.stringify({ id: ROOM, seat: await seatHash(seatOf) }) });
    /** The room's own side of a socket it opened. */
    const socket = async (answer: Promise<Response>): Promise<FakeWebSocket> => {
      const given = await answer;
      const kept = given instanceof WorkerResponse ? given.webSocket?.other : undefined;
      assert.ok(kept, `${given.status} ${given.status === 101 ? '' : await given.text()}`);
      return kept;
    };
    const control = () => socket(ask(`/v1/homes/${ROOM}/control`, { upgrade: 'websocket', ...seat(SECRET) }));
    const join = (more: Record<string, unknown> = {}) => socket(ask(SOCKET, { ...upgrade, ...signed(more) }));
    return { ...made, team, ask, signed, upgrade, create, socket, control, join };
  }
  const texts = (ws: FakeWebSocket) => ws.sent.map((data) => JSON.parse(String(data)) as Record<string, unknown>);

  it('says whether devices can sign in, and no more', async () => {
    const says = async (made: ReturnType<typeof hub>) => {
      const answer = await made.ask('/v1/hub');
      assert.equal(answer.status, 200);
      return answer.json();
    };
    assert.deepEqual(await says(hub()), { v: 1, devices: 'ready' });
    assert.deepEqual(await says(hub({ ACCESS_AUD: '' })), { v: 1, devices: 'no-email' });
    assert.deepEqual(await says(hub({ ACCESS_TEAM: '' })), { v: 1, devices: 'no-email' });
    assert.deepEqual(await says(hub({ HUB_BUILD: 'hub-1' })), { v: 1, devices: 'ready', build: 'hub-1' });
    const wrong = hub({ ACCESS_TEAM: 'https://team.cloudflareaccess.com' });
    assert.deepEqual(await says(wrong), { v: 1, devices: 'no-keys' });
    assert.equal(wrong.team.asked.length, 0, 'nothing is asked of an address that is not a team’s');
    const silent = hub();
    silent.team.answers = () => Promise.reject(new Error('silent'));
    assert.deepEqual(await says(silent), { v: 1, devices: 'no-keys' });
    assert.equal((await hub().ask('/v1/hub', { origin: `https://${HOST}` })).status, 403);
    assert.equal((await hub().ask('/v1/hub', {}, { method: 'POST' })).status, 404);
    const slow = hub({ CALL_LIMIT: limit(1) });
    assert.equal((await slow.ask('/v1/hub')).status, 200);
    assert.equal((await slow.ask('/v1/hub')).status, 429);
  });

  it('serves the public files to anyone, and each of the others to a signed-in request alone', async () => {
    const { ask, signed } = hub();
    const own = (path: string) => path === '/device' || path.startsWith('/device/');
    assert.ok(Object.keys(PAGE_FILES).some(own));
    // a pairing link's own address shows these two, and their names are no address
    const ofLink = ['/pair', '/here'];
    const open = ['/add', '/add.js', '/here.js', '/push.js', '/app.webmanifest', '/icons/180.png'];
    assert.ok([...open, ...ofLink].every((path) => Object.hasOwn(PAGE_FILES, path)));
    for (const [path, { type, body, base64 }] of Object.entries(PAGE_FILES)) {
      if (ofLink.includes(path)) continue;
      const plain = await ask(path);
      assert.equal(plain.status, own(path) ? 401 : 200, path);
      const given = own(path) ? await ask(path, signed()) : plain;
      assert.equal(given.status, 200, path);
      assert.equal(given.headers.get('content-type'), type);
      const bytesOf = Buffer.from(body, base64 === true ? 'base64' : 'utf8');
      assert.ok(Buffer.from(await given.arrayBuffer()).equals(bytesOf), path);
      // the device's page alone has an icon, a manifest and a worker; that worker asks nothing of any server (0.24.0)
      const more = own(path)
        ? "img-src 'self'; manifest-src 'self'; worker-src 'self'; "
        : path === '/push.js'
          ? "img-src 'self'; "
          : '';
      assert.equal(
        given.headers.get('content-security-policy'),
        `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src ${path === '/push.js' ? "'none'" : "'self'"}; ` +
          `${more}base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        path,
      );
      for (const [name, value] of Object.entries({
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cross-origin-opener-policy': 'same-origin',
        'permissions-policy': 'publickey-credentials-create=(self), publickey-credentials-get=(self)',
        'cache-control':
          path.startsWith('/kit/') || path.startsWith('/icons/') || path === '/app.webmanifest'
            ? 'public, max-age=3600'
            : 'no-store',
      })) {
        assert.equal(given.headers.get(name), value, `${path} ${name}`);
      }
      assert.equal(given.headers.get('access-control-allow-origin'), null, path);
    }
  });

  it('answers a phone’s browser with no sign-in at the files it asks for by itself, on a hub with none set too', async () => {
    const files = {
      '/push.js': 'text/javascript; charset=utf-8',
      '/app.webmanifest': 'application/manifest+json',
      '/icons/180.png': 'image/png',
      '/icons/192.png': 'image/png',
      '/icons/512.png': 'image/png',
    };
    for (const { ask, team } of [hub(), hub({ ACCESS_TEAM: '', ACCESS_AUD: '' })]) {
      for (const [path, type] of Object.entries(files)) {
        const answer = await ask(path);
        assert.deepEqual([answer.status, answer.headers.get('content-type')], [200, type], path);
        for (const name of ['set-cookie', 'location', 'service-worker-allowed', 'access-control-allow-origin'])
          assert.equal(answer.headers.get(name), null, `${path} ${name}`);
        for (const method of ['HEAD', 'POST', 'PUT', 'DELETE'])
          assert.equal((await ask(path, {}, { method })).status, 404, `${method} ${path}`);
      }
      assert.equal(team.asked.length, 0, 'nobody is asked who they are');
    }
    // the page's own modules, those of the notifications among them, stay behind the sign-in
    const { ask } = hub();
    for (const name of ['notices', 'notices-part', 'notices-words', 'notices-browser']) {
      assert.ok(Object.hasOwn(PAGE_FILES, `/device/${name}.js`), name);
      assert.equal((await ask(`/device/${name}.js`)).status, 401, name);
      assert.equal((await ask(`/${name}.js`)).status, 404, name);
    }
  });

  it('refuses every other sign-in, at the page, its email and its socket, and says only to sign in', async () => {
    const made = hub();
    const { team, homes, ask, upgrade } = made;
    await made.create();
    const claims = (more: Record<string, unknown> = {}) => team.claims(Date.now(), more);
    const good = team.token(claims());
    const jwt = (token: string) => ({ 'cf-access-jwt-assertion': token });
    const over = jwt(team.token(claims({ exp: Math.floor(Date.now() / 1000) - 1 })));
    const refused: Record<string, Record<string, string>> = {
      'no token': {},
      'another application': jwt(team.token(claims({ aud: ['f'.repeat(64)] }))),
      'past its end': over,
      'another key': jwt(team.token(claims(), { key: OTHER_KEY })),
      'another key under a known name': jwt(team.token(claims(), { key: { ...OTHER_KEY, kid: KEY.kid } })),
      'not RS256': jwt(team.confused(claims())),
      'no signature': jwt(team.unsigned(claims())),
      'only a header with an email': { 'cf-access-authenticated-user-email': EMAIL },
      'a header that does not hold beside a good cookie': { ...over, cookie: `CF_Authorization=${good}` },
    };
    for (const [what, headers] of Object.entries(refused)) {
      for (const path of ['/device', '/device/me', '/device/device.js', '/device/nothing.js', SOCKET]) {
        const answer = await ask(path, { ...(path === SOCKET ? upgrade : {}), ...headers });
        assert.equal(answer.status, 401, `${what} at ${path}`);
        assert.match(await answer.text(), /^Sign in to this hub first/);
      }
    }
    assert.deepEqual(homes.get(ROOM)?.ctx.getWebSockets(), [], 'no socket was opened');
    assert.equal((await ask('/device', { cookie: `CF_Authorization=${good}` })).status, 200);
  });

  it('gives a signed-in device its email from its token alone', async () => {
    const { ask, signed, upgrade, create, control, socket } = hub();
    const forged = {
      'cf-access-authenticated-user-email': 'mallory@example.com',
      'x-tabrika-device': encodeURIComponent(JSON.stringify({ room: ROOM, email: 'mallory@example.com', until: 9e15 })),
    };
    const me = await ask('/device/me', { ...signed({ email: ' Ana@Example.com' }), ...forged });
    assert.deepEqual(await me.json(), { email: EMAIL });
    assert.equal(me.headers.get('cache-control'), 'no-store');
    await create();
    const relay = await control();
    await socket(ask(SOCKET, { ...upgrade, ...signed(), ...forged }));
    assert.equal(texts(relay)[0]?.email, EMAIL);
    for (const path of ['device', `socket/${ROOM}`]) {
      const answer = await ask(`/v1/homes/${ROOM}/${path}`, { upgrade: 'websocket', ...seat(SECRET), ...forged });
      assert.equal(answer.status, 404, 'no address of the relay leads to a device’s end');
    }
    assert.equal(texts(relay).length, 1);
  });

  it('opens a device’s socket for the hub’s own page alone', async () => {
    const made = hub();
    const { ask, signed } = made;
    await made.create();
    await made.control();
    for (const origin of [
      `https://${HOST}.evil.example`,
      `http://${HOST}`,
      `https://${HOST}:8443`,
      `https://evil.${HOST}`,
      'https://tabrika-pair.someone.workers.dev',
      'null',
      '',
    ]) {
      const headers = { upgrade: 'websocket', origin, ...signed() };
      assert.equal((await ask(SOCKET, headers)).status, 403, JSON.stringify(origin));
      assert.equal((await ask('/device/me', { origin, ...signed() })).status, 403, JSON.stringify(origin));
    }
    assert.equal((await ask(SOCKET, { upgrade: 'websocket', ...signed() })).status, 403, 'no page at all');
    assert.equal((await ask(SOCKET, { origin: `https://${HOST}`, ...signed() })).status, 426);
    assert.equal((await made.join()).closed, undefined);
    const slow = hub({ CALL_LIMIT: limit(0) });
    assert.equal((await slow.ask(SOCKET, { ...slow.upgrade, ...slow.signed() })).status, 429);
  });

  it('opens a room for the email its first device came with, however it is written, and for no other', async () => {
    const { create, control, join, homes } = hub();
    await create();
    const relay = await control();
    const room = homes.get(ROOM)?.room;
    await room?.webSocketMessage(relay, JSON.stringify({ own: await ownerHash(ROOM, EMAIL) }));
    assert.equal((await join({ email: 'Ana@Example.com' })).closed, undefined);
    assert.equal((await join({ email: 'ben@example.com' })).closed, 4403);
    assert.deepEqual(
      texts(relay).map(({ email }) => email),
      [EMAIL],
    );
  });

  it('opens nothing on the Worker’s second address without a sign-in', async () => {
    const host = 'tabrika-pair.someone.workers.dev';
    const { ask, signed, create, control, join, homes, upgrade } = hub({}, host);
    await create();
    await control();
    assert.equal((await ask('/device')).status, 401);
    assert.equal((await ask('/device/me')).status, 401);
    assert.equal((await ask(SOCKET, upgrade)).status, 401);
    const elsewhere = await ask(SOCKET, { ...upgrade, origin: `https://${HOST}`, ...signed() });
    assert.equal(elsewhere.status, 403, 'nor for the page of the first one');
    assert.equal(homes.get(ROOM)?.ctx.getWebSockets('device').length, 0);
    assert.equal((await join()).closed, undefined);
  });

  it('serves no device page on a hub with no sign-in set, and works as before', async () => {
    const { ask, signed, team, upgrade } = hub({ ACCESS_TEAM: '', ACCESS_AUD: '' });
    for (const path of ['/device', '/device/me', '/device/device.js', SOCKET]) {
      const answer = await ask(path, { ...upgrade, ...signed() });
      assert.equal(answer.status, 503, path);
      assert.match(await answer.text(), /not ready for devices/);
    }
    assert.equal(team.asked.length, 0);
    assert.equal((await ask('/add')).status, 200);
    for (const made of [hub({ ACCESS_TEAM: '', ACCESS_AUD: '' }), hub()]) {
      assert.equal((await made.ask(`/pair/${'I'.repeat(22)}`)).status, 200);
      const body = JSON.stringify({ id: ROOM, agentSeat: await seatHash(AGENT), browserSeat: await seatHash(BROWSER) });
      assert.equal((await made.ask('/v1/pairings', {}, { method: 'POST', body })).status, 201);
    }
  });

  it('answers 404 at any other address', async () => {
    const { ask, signed } = hub();
    for (const path of [
      '/',
      '/add/',
      '/add.html',
      '/kit/',
      '/kit/missing.css',
      '/icons/',
      '/icons/64.png',
      '/icons/192.png/',
      '/push',
      `/push/${ROOM}/`,
      '/push.ts',
      '/manifest.json',
      '/devices',
      '/Device',
      '//device',
      '/page.generated.ts',
      '/constructor',
      '/v1',
      '/v1/homes/short/control',
      `/v1/homes/${ROOM}`,
      `/v1/homes/${ROOM}/create`,
      `/v1/homes/${ROOM}/seat`,
    ]) {
      assert.equal((await ask(path)).status, 404, path);
      assert.equal((await ask(path, signed())).status, 404, path);
      const fromPage = await ask(path, { origin: `https://${HOST}` });
      assert.equal(fromPage.status, path.startsWith('/v1/') ? 403 : 404, path);
    }
    for (const path of ['/device/', '/device/device.html', '/device/socket/short', '/device/socket/', '/device/add']) {
      assert.equal((await ask(path)).status, 401, path);
      assert.equal((await ask(path, signed())).status, 404, path);
    }
    assert.equal((await ask('/add', {}, { method: 'POST', body: '' })).status, 404);
    assert.equal((await ask('/device', signed(), { method: 'POST', body: '' })).status, 404);
  });

  it('gives a room to its relay’s seat alone, and none to a web page', async () => {
    const { ask, create, homes } = hub({ CREATE_LIMIT: limit(3), CALL_LIMIT: limit(6) });
    const body = JSON.stringify({ id: ROOM, seat: await seatHash(SECRET) });
    const fromPage = await ask('/v1/homes', { origin: `https://${HOST}` }, { method: 'POST', body });
    assert.equal(fromPage.status, 403);
    assert.equal((await ask('/v1/homes', {}, { method: 'POST', body: '{"id":"short"}' })).status, 400);
    assert.equal(homes.size, 0);
    assert.equal((await create()).status, 201);
    assert.equal((await create('t'.repeat(43))).status, 409, 'an id that has a room');
    assert.equal((await create()).status, 429, 'it counts what it refused too');
    const call = (path: string, headers: Record<string, string>, init: RequestInit = {}) =>
      ask(`/v1/homes/${ROOM}/${path}`, headers, init);
    const upgrade = { upgrade: 'websocket' };
    assert.equal((await call('control', { ...upgrade, ...seat('x'.repeat(43)) })).status, 403);
    assert.equal((await call('control', seat(SECRET))).status, 426);
    assert.equal((await call('control', { ...upgrade, ...seat(SECRET), origin: `https://${HOST}` })).status, 403);
    assert.equal((await call(`c/${CONNECTION}`, { ...upgrade, ...seat(SECRET) })).status, 409);
    assert.equal((await call('end', seat('x'.repeat(43)), { method: 'POST' })).status, 403);
    assert.equal((await call('end', seat(SECRET), { method: 'POST' })).status, 200);
    assert.equal((await call('control', { ...upgrade, ...seat(SECRET) })).status, 404);
    assert.equal((await call('control', { ...upgrade, ...seat(SECRET) })).status, 429);
  });

  it('passes a device’s frames through a room the platform put to sleep between them', async () => {
    const { ask, create, control, join, socket, homes } = hub();
    await create();
    const relay = await control();
    const device = await join();
    const id = String(texts(relay)[0]?.open);
    const end = await socket(ask(`/v1/homes/${ROOM}/c/${id}`, { upgrade: 'websocket', ...seat(SECRET) }));
    const found = homes.get(ROOM);
    assert.ok(found);
    const { ctx, state, data } = found;
    assert.deepEqual(state.auto, { request: 'ping', response: 'pong' }, 'the platform answers a ping by itself');
    assert.ok(!JSON.stringify([...data.values(), device.attachment]).includes('@'), 'no email is kept');
    const woken = new HomeRoom(ctx);
    await woken.webSocketMessage(device, bytes('message one'));
    await woken.webSocketMessage(end, bytes('message two'));
    assert.deepEqual([end.sent.length, device.sent.length], [1, 2]);
    device.readyState = 3;
    await woken.webSocketClose(device);
    assert.equal(end.closed, 1000);
    const second = await join();
    await woken.webSocketError(relay);
    assert.equal(second.closed, 4503, 'its computer is gone');
    assert.equal((await join()).closed, 4503);
    state.alarm = undefined;
    await woken.webSocketMessage(relay, JSON.stringify({ end: true }));
    assert.deepEqual([data.size, state.alarm], [0, undefined]);
  });

  it('reads when a computer last pinged from the platform', async () => {
    const { create, control, join, homes } = hub();
    await create();
    const relay = await control();
    const found = homes.get(ROOM);
    assert.ok(found);
    relay.serializeAttachment({ kind: 'control', opened: Date.now() - 3_600_000 } satisfies HomeRole);
    found.state.answered.set(relay, new Date());
    assert.equal((await join()).closed, undefined);
    found.state.answered.set(relay, new Date(Date.now() - 120_000));
    assert.equal((await join()).closed, 4503);
    assert.equal(relay.closed, 4408);
    assert.deepEqual(homeTags(relay.attachment as HomeRole), ['control']);
  });
});
