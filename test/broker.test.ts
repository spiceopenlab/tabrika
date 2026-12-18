import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
import type { DurableObjectState, Env, WorkerWebSocket } from '../broker/src/types.ts';
import worker, { addressKey, PairingRoom } from '../broker/src/worker.ts';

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

describe('the meeting point worker', () => {
  class FakeWebSocket implements WorkerWebSocket {
    readonly sent: (string | ArrayBuffer)[] = [];
    closed: number | undefined;
    attachment: unknown;
    readyState = 1;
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

  function env(limits: Partial<Pick<Env, 'CREATE_LIMIT' | 'CALL_LIMIT'>> = {}) {
    const rooms = new Map<string, { room: PairingRoom; ctx: DurableObjectState }>();
    const kept: Env = {
      ...limits,
      ROOMS: {
        idFromName: (name: string) => name,
        get: (id: unknown) => {
          const name = String(id);
          let found = rooms.get(name);
          if (found === undefined) {
            const data = new Map<string, unknown>();
            const sockets: { ws: WorkerWebSocket; tags: string[] }[] = [];
            const ctx: DurableObjectState = {
              storage: {
                get: async <T>(key: string) => data.get(key) as T | undefined,
                put: async <T>(key: string, value: T) => void data.set(key, structuredClone(value)),
                deleteAll: async () => data.clear(),
                setAlarm: async () => {},
                deleteAlarm: async () => {},
              },
              acceptWebSocket: (ws, tags = []) => void sockets.push({ ws, tags }),
              // Like the platform, it lists closing and closed sockets too.
              getWebSockets: (tag) => sockets.filter((s) => tag === undefined || s.tags.includes(tag)).map((s) => s.ws),
            };
            found = { room: new PairingRoom(ctx), ctx };
            rooms.set(name, found);
          }
          const { room } = found;
          return { fetch: (request: Request) => room.fetch(request) };
        },
      },
    };
    return { env: kept, rooms };
  }
  const at = (path: string, init: RequestInit = {}) => new Request(`https://tabrika.example.com${path}`, init); // any host: the Worker names none
  const seat = (secret: string) => ({ authorization: `Seat ${secret}` });
  const ID = 'R'.repeat(22);

  async function created() {
    const made = env();
    const body = JSON.stringify({ id: ID, agentSeat: await seatHash(AGENT), browserSeat: await seatHash(BROWSER) });
    assert.equal((await worker.fetch(at('/v1/pairings', { method: 'POST', body }), made.env)).status, 201);
    return { ...made, body };
  }

  it('serves the same static page for every link, with no script', async () => {
    const page = await worker.fetch(at(`/pair/${'I'.repeat(22)}`), env().env);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'none'/);
    assert.doesNotMatch(await page.text(), /<script/i);
  });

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
    const counts = new Map<string, number>();
    const limit = (max: number) => ({
      limit: async ({ key }: { key: string }) => {
        counts.set(`${max}:${key}`, (counts.get(`${max}:${key}`) ?? 0) + 1);
        return { success: (counts.get(`${max}:${key}`) ?? 0) <= max };
      },
    });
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
    const { env: rooms, rooms: objects } = await created();
    const found = objects.get(ID);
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
