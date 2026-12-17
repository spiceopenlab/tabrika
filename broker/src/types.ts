// The few Cloudflare Workers runtime types the meeting point uses, declared here so that it needs no dependency.
// They follow developers.cloudflare.com/durable-objects/best-practices/websockets (the Hibernation API) and
// /durable-objects/api/state.

/** The room's end of a WebSocket that the Durable Object accepted to hibernate. */
export interface WorkerWebSocket {
  /** 0 connecting, 1 open, 2 closing, 3 closed. */
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectState {
  storage: DurableObjectStorage;
  acceptWebSocket(ws: WorkerWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WorkerWebSocket[];
}

export interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStub;
}

/** A rate limiting binding (developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit): approximate, per
 * Cloudflare location. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  ROOMS: DurableObjectNamespace;
  /** Rooms made per address. */
  CREATE_LIMIT?: RateLimit;
  /** Every other call per address. */
  CALL_LIMIT?: RateLimit;
}

declare global {
  /** Workers' pair of connected WebSockets: one goes back in the 101 response, the room keeps the other. */
  const WebSocketPair: { new (): { 0: WorkerWebSocket; 1: WorkerWebSocket } };
}
