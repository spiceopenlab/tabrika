// What the CLI and an agent's driver host share: where the host says how to reach it (`<agent>.driver.json` in the
// `agents` folder of Tabrika's home), what that file holds, the proof the host gives that it holds its token, and the
// connection a host was started for. The file is the person's alone: mode 600, or an access list of the person and
// SYSTEM on Windows (src/cli/windows.ts); one that another account may read is never trusted.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { System } from '../platform/system.ts';

/** What `<agent>.driver.json` holds. */
export interface DriverInfo {
  v: 1;
  /** The host's port on 127.0.0.1. */
  port: number;
  /** The token every call to the host carries, 32 random bytes in base64url. */
  token: string;
  pid: number;
  /** The Tabrika version the host runs. */
  version: string;
  /** Which connection the host keeps (`connectionOf`): a host for another one is replaced. */
  connection: string;
}

export const agentsFolder = (home: string): string => join(home, 'agents');
export const infoPath = (home: string, agent: string): string => join(agentsFolder(home), `${agent}.driver.json`);
export const tabsPath = (home: string, agent: string): string => join(agentsFolder(home), `${agent}.driver-tabs.json`);

/** The connection a host keeps: the relay's address with its query (the browser, the tabs, the pace), and the token
 * it connects with, hashed. A host for another browser, or for an old pairing's token, is not this agent's now. */
export function connectionOf(url: string, headers: Readonly<Record<string, string>>): string {
  return createHash('sha256')
    .update(`${url}\n${JSON.stringify(headers)}`)
    .digest('hex');
}

/** The host's answer to a nonce: proof that it holds its token, without sending it. It signs a label of its own and
 * the nonce, so no other HMAC of the token can be taken from it. */
export function driverProof(token: string, nonce: string): string {
  return createHmac('sha256', token).update(`tabrika driver proof: ${nonce}`).digest('hex');
}

/** Whether another account may read a file: on Windows, by its access list (src/cli/windows.ts). */
export type OthersRead = (path: string) => boolean;

/** The host's file, checked; undefined when there is none, another account may read it, or it is not one. */
export function readInfo(
  home: string,
  agent: string,
  system: System,
  othersRead: OthersRead = () => false,
): DriverInfo | undefined {
  const path = infoPath(home, agent);
  try {
    const { mode } = statSync(path);
    if (system === 'win32' ? othersRead(path) : (mode & 0o077) !== 0) return undefined;
    const info = JSON.parse(readFileSync(path, 'utf8')) as Partial<DriverInfo>;
    const valid =
      info.v === 1 &&
      Number.isInteger(info.port) &&
      (info.port ?? 0) > 0 &&
      (info.port ?? 0) < 65_536 &&
      /^[A-Za-z0-9_-]{43}$/.test(info.token ?? '') &&
      Number.isInteger(info.pid) &&
      (info.pid ?? 0) > 0 &&
      typeof info.version === 'string' &&
      /^[0-9a-f]{64}$/.test(info.connection ?? '');
    return valid ? (info as DriverInfo) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a process of this user runs. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: gone; EPERM: another user's, so no host of this user's
  }
}

/** Whether the host on a port proves it holds the token. */
export async function proves(info: Pick<DriverInfo, 'port' | 'token'>, nonce: string): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/proof/${nonce}`, {
      signal: AbortSignal.timeout(2000),
    });
    const { proof } = (await response.json().catch(() => ({}))) as { proof?: unknown };
    return response.ok && proof === driverProof(info.token, nonce);
  } catch {
    return false;
  }
}
