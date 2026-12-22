// Chrome DevTools Protocol messages between the relay and agents.
import type { RawData } from 'ws';
import type { Target } from '../../extension/src/protocol.ts';

export type Params = Record<string, unknown>;

export interface CdpRequest {
  id: number;
  method: string;
  params: Params;
  sessionId?: string;
}

export interface CdpErrorBody {
  code: number;
  message: string;
}

export type CdpMessage =
  | { id: number; sessionId?: string; result: unknown }
  | { id: number; sessionId?: string; error: CdpErrorBody }
  | { method: string; sessionId?: string; params: unknown };

/** An error the agent gets as a CDP error, with its code. */
export class CdpError extends Error {
  readonly code: number;

  constructor(message: string, code = -32000) {
    super(message);
    this.code = code;
  }
}

export const SESSION_NOT_FOUND = -32001;
export const INVALID_PARAMS = -32602;

/** The request in a message from an agent, or undefined if the message is not one. */
export function parseRequest(data: RawData): CdpRequest | undefined {
  let message: unknown;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return undefined;
  }
  if (typeof message !== 'object' || message === null) return undefined;
  const { id, method, params = {}, sessionId } = message as Record<string, unknown>;
  if (typeof id !== 'number' || typeof method !== 'string') return undefined;
  if (typeof params !== 'object' || params === null || (sessionId !== undefined && typeof sessionId !== 'string')) {
    return undefined;
  }
  const request = { id, method, params: params as Params };
  return sessionId === undefined ? request : { ...request, sessionId };
}

/** The browser's own error in what was thrown, when that is what it is: chrome.debugger gives it as JSON in the error's
 * message. A debugger that was lost, an extension that left and one that gave no answer in time are said in plain words. */
export function browserError(error: unknown): CdpErrorBody | undefined {
  try {
    const parsed: unknown = JSON.parse(messageOf(error));
    if (typeof parsed === 'object' && parsed !== null && 'message' in parsed && typeof parsed.message === 'string') {
      return {
        code: 'code' in parsed && typeof parsed.code === 'number' ? parsed.code : -32000,
        message: parsed.message,
      };
    }
  } catch {
    // not JSON: a plain message
  }
  return undefined;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The CDP error for anything thrown. */
export function toCdpError(error: unknown): CdpErrorBody {
  if (error instanceof CdpError) return { code: error.code, message: error.message };
  return browserError(error) ?? { code: -32000, message: messageOf(error) };
}

export function stringParam(params: Params, name: string): string {
  const value = params[name];
  if (typeof value !== 'string') throw new CdpError(`Invalid parameters: ${name} must be a string`, INVALID_PARAMS);
  return value;
}

/** The CDP TargetInfo of a tab. */
export function targetInfo(target: Target, attached: boolean) {
  return {
    targetId: target.targetId,
    type: 'page',
    title: target.title,
    url: target.url,
    attached,
    canAccessOpener: false,
  };
}

/** The CDP TargetInfo of the browser itself. */
export const BROWSER_TARGET = {
  targetId: 'browser',
  type: 'browser',
  title: '',
  url: '',
  attached: true,
  canAccessOpener: false,
};
