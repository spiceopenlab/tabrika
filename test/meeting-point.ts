// The meeting point in memory, for tests of both ends of a remote pairing: broker/src/room.ts behind the routes the
// Worker gives it, each socket delivering a moment later as a network does.
import { type Kept, type Role, Room, type RoomSocket, tagsOf } from '../broker/src/room.ts';
import { type FrameSocket, type MeetingPoint, MeetingPointError } from '../src/relay/remote.ts';

/** True when a byte stream is whole TLS records and nothing else: type 20 to 23, version 3.x, then its length. */
export function tlsRecordsOnly(stream: Buffer): boolean {
  let at = 0;
  while (at < stream.length) {
    const type = stream[at];
    if (type === undefined || type < 20 || type > 23 || stream[at + 1] !== 3 || at + 5 > stream.length) return false;
    at += 5 + stream.readUInt16BE(at + 3);
  }
  return at === stream.length;
}

/** The meeting point in memory: broker/src/room.ts behind the routes the Worker gives it, with the bytes each socket
 * sent kept, to check it saw only TLS records. */
export class MemoryMeetingPoint implements MeetingPoint {
  readonly host: string;
  /** Everything it was sent but the bytes of `passed`: each call with what it was given, each text a socket sent, and
   * why each socket was closed. */
  readonly heard: string[] = [];
  /** The bytes each connection socket sent, in order. */
  readonly passed: Buffer[][] = [];
  /** A meeting point that tampers with what the agent sends: it sees each binary frame of an agent's connection, one
   * send at a time, and what it gives back passes instead (none drops it; a frame held back and given with the next
   * one reorders them). */
  tamper: ((frames: Buffer[]) => Buffer[]) | undefined;
  private readonly rooms = new Map<string, { room: Room; open: Set<RoomSocket> }>();

  constructor(host = 'meeting.test') {
    this.host = host;
  }

  private roomOf(id: string): { room: Room; open: Set<RoomSocket> } {
    let found = this.rooms.get(id);
    if (found === undefined) {
      const open = new Set<RoomSocket>();
      let kept: Kept | undefined;
      const room = new Room({
        load: async () => (kept === undefined ? undefined : structuredClone(kept)),
        save: async (next) => {
          kept = structuredClone(next);
        },
        drop: async () => {
          kept = undefined;
        },
        alarm: async () => {},
        sockets: (tag) => [...open].filter((socket) => tag === undefined || tagsOf(socket.role).includes(tag)),
      });
      found = { room, open };
      this.rooms.set(id, found);
    }
    return found;
  }

  openSockets(id: string): number {
    return this.rooms.get(id)?.open.size ?? 0;
  }

  async create(id: string, agentSeat: string, browserSeat: string): Promise<void> {
    this.heard.push(`create ${id} ${agentSeat} ${browserSeat}`);
    const answer = await this.roomOf(id).room.create({ agentSeat, browserSeat });
    if (answer.status !== 201) throw new MeetingPointError(answer.status, String(answer.body.error));
  }

  async reseat(id: string, secret: string, next: string): Promise<boolean> {
    this.heard.push(`reseat ${id} ${secret} ${next}`);
    const answer = await this.roomOf(id).room.reseat(secret, { next });
    if (answer.status !== 200) throw new MeetingPointError(answer.status, String(answer.body.error));
    return answer.body.seated === true;
  }

  async end(id: string, secret: string): Promise<void> {
    this.heard.push(`end ${id} ${secret}`);
    const answer = await this.roomOf(id).room.end(secret);
    if (answer.status !== 200) throw new MeetingPointError(answer.status, String(answer.body.error));
  }

  control(id: string, secret: string): Promise<FrameSocket> {
    this.heard.push(`control ${id} ${secret}`);
    return this.socket(id, (open) => this.roomOf(id).room.openControl(secret, open));
  }

  connection(id: string, connection: string, secret: string): Promise<FrameSocket> {
    this.heard.push(`connection ${id} ${connection} ${secret}`);
    return this.socket(id, (open) => this.roomOf(id).room.join(connection, secret, open));
  }

  /** One socket: the room's end and the client's, each delivering to the other a moment later, as a network does. */
  private async socket(
    id: string,
    admit: (open: (role: Role) => RoomSocket) => Promise<unknown>,
  ): Promise<FrameSocket> {
    const { room, open } = this.roomOf(id);
    let closed = false;
    const sent: Buffer[] = [];
    this.passed.push(sent);
    const client: FrameSocket = {
      send: (data, done) => {
        if (typeof data === 'string') this.heard.push(`text ${data}`);
        setImmediate(() => {
          if (closed) return done?.(new Error('closed'));
          const agent = server.role.kind === 'connection' && server.role.seat === 'agent';
          const frames =
            typeof data !== 'string' && agent && this.tamper !== undefined ? this.tamper([Buffer.from(data)]) : [data];
          for (const each of frames) {
            if (typeof each !== 'string') sent.push(Buffer.from(each));
            const frame = typeof each === 'string' ? each : (new Uint8Array(each).buffer as ArrayBuffer);
            void room.message(server, frame);
          }
          done?.();
        });
      },
      close: (code, reason) => {
        this.heard.push(`close ${code ?? ''} ${reason ?? ''}`);
        if (closed) return;
        closed = true;
        open.delete(server);
        setImmediate(() => {
          room.closed(server);
          client.onClose?.(1000, '');
        });
      },
    };
    let server!: RoomSocket;
    const answer = await admit((role) => {
      server = {
        role,
        send: (data) =>
          setImmediate(() => {
            if (closed) return;
            if (typeof data === 'string') client.onText?.(data);
            else client.onBytes?.(Buffer.from(data));
          }),
        close: (code, reason) => {
          if (closed) return;
          closed = true;
          open.delete(server);
          setImmediate(() => client.onClose?.(code, reason));
        },
      };
      open.add(server);
      return server;
    });
    if (answer !== server) {
      const { status, body } = answer as { status: number; body: { error?: string } };
      throw new MeetingPointError(status, String(body.error));
    }
    return client;
  }
}
