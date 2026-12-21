// `tabrika meeting-point`: the person's own meeting points, which Tabrika's pages call hubs. Tabrika names none of its
// own: whoever wants remote pairing deploys broker/ on their own Cloudflare account (the README's button) and saves its
// address here, on the computer whose browser agents will use. The address is checked before it is saved. From 0.20.0
// several may be saved, each with a name (src/relay/hubs.ts).
import type { Hub } from '../../extension/src/protocol.ts';
import { meetingPointHost } from '../relay/config.ts';
import {
  addHub,
  BUSY_WHY,
  damagedLists,
  FULL_WHY,
  GONE_WHY,
  HUB_NAME_MAX,
  HUBS_MAX,
  HubError,
  hubName,
  hubProblem,
  loadHubs,
  removeHub,
} from '../relay/hubs.ts';
import type { MeetingPoint } from '../relay/remote.ts';

export const MEETING_POINT_USAGE = 'usage: tabrika meeting-point [<host> [--name <name>] | --off [<host>]]';
export const NO_MEETING_POINT = 'No meeting point: remote links are ignored.';

export interface MeetingPointIo {
  /** Tabrika's folder on this computer (~/.tabrika). */
  home: string;
  /** The meeting point at a host. */
  meetingPointAt: (host: string) => MeetingPoint;
  /** Tells the relay, if it runs, so every browser hears the change now: false when no relay answered, `old` when it is
   * one of before 0.20.0, which takes the change once it restarts. */
  tell: () => Promise<boolean | 'old'>;
  out: (line: string) => void;
  err: (line: string) => void;
}

export async function meetingPointCommand(args: readonly string[], io: MeetingPointIo): Promise<number> {
  const asked = parse(args);
  if (asked === undefined) return failed(io, 2, MEETING_POINT_USAGE);
  const host = asked.host === undefined || asked.host.startsWith('-') ? undefined : meetingPointHost(asked.host);
  if (asked.host !== undefined && host === undefined) {
    return failed(
      io,
      2,
      `tabrika: ${asked.host} is not a host name: write it like tabrika.example.com, with no https:// and no path`,
    );
  }
  const name = asked.name === undefined ? undefined : hubName(asked.name);
  if (asked.name !== undefined && name === undefined) {
    return failed(io, 2, `tabrika: a meeting point's name has 1 to ${HUB_NAME_MAX} characters`);
  }
  try {
    if (asked.off) return await off(io, host);
    return host === undefined ? list(io) : await save(io, host, name);
  } catch (error) {
    // the list could not be written, or another program holds it: nothing was changed
    return failed(io, 1, `tabrika: your meeting points were not changed: ${(error as Error).message}`);
  }
}

/** What the arguments ask, or undefined when they are not the usage's. */
function parse(args: readonly string[]): { off: boolean; host?: string; name?: string } | undefined {
  const asked: { off: boolean; host?: string; name?: string } = { off: false };
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    if (arg === '--off' && !asked.off) asked.off = true;
    else if (arg === '--name' && asked.name === undefined) {
      const name = args[++at];
      if (name === undefined) return undefined;
      asked.name = name;
    } else if (arg !== '--off' && arg !== '--name' && asked.host === undefined) asked.host = arg;
    else return undefined;
  }
  return asked.name !== undefined && (asked.off || asked.host === undefined) ? undefined : asked;
}

/** Shows what is saved, and a damaged list still kept aside. */
function list(io: MeetingPointIo): number {
  const kept = damagedLists(io.home);
  const hubs = loadHubs(io.home, said(io));
  if (hubs === undefined) return 1;
  for (const path of kept) io.err(`tabrika: a damaged list of meeting points is kept as ${path}; delete it when done`);
  show(io, hubs);
  return 0;
}

/** Saves a meeting point that answers, or gives the one saved there its new name. */
async function save(io: MeetingPointIo, host: string, name: string | undefined): Promise<number> {
  // a new name for one saved already asks nothing of its server
  const known = name !== undefined && (loadHubs(io.home, said(io)) ?? []).some((hub) => hub.host === host);
  const problem = known ? undefined : await hubProblem(io.meetingPointAt(host));
  if (problem !== undefined) {
    return failed(io, 4, `${host} does not answer as a Tabrika meeting point: ${problem.message}`);
  }
  let saved: { hub: Hub; added: boolean };
  try {
    saved = addHub(io.home, host, name, said(io));
  } catch (error) {
    if (!(error instanceof HubError) || error.message === BUSY_WHY) throw error;
    const full = `tabrika: ${HUBS_MAX} meeting points are saved already: remove one first, with --off <host>`;
    return failed(io, 2, error.message === FULL_WHY ? full : `tabrika: ${error.message}`);
  }
  await told(io);
  const { hub, added } = saved;
  const others = (loadHubs(io.home, said(io)) ?? []).some(({ id }) => id !== hub.id);
  if (!others) io.out(`Remote pairings meet at ${host}.`);
  else if (!added || hub.everyProfile) io.out(`Remote pairings meet at ${host} (${hub.name}).`);
  else {
    io.out(
      `Remote pairings can also meet at ${host} (${hub.name}). It is off in each browser until you switch it on there: click the Tabrika icon.`,
    );
  }
  return 0;
}

/** Removes one meeting point: the one named, or the only one saved. The server itself stays. */
async function off(io: MeetingPointIo, host: string | undefined): Promise<number> {
  const hubs = loadHubs(io.home, said(io));
  if (hubs === undefined) return 1;
  if (host === undefined && hubs.length > 1) {
    io.err(`tabrika: ${hubs.length} meeting points are saved: name the one to remove, with --off <host>`);
    show(io, hubs, io.err);
    return 2;
  }
  const hub = host === undefined ? hubs[0] : hubs.find((each) => each.host === host);
  if (hub === undefined && host !== undefined) {
    io.err(`tabrika: ${host} is not a saved meeting point`);
    if (hubs.length > 0) show(io, hubs, io.err);
    return 2;
  }
  if (hub !== undefined) {
    try {
      removeHub(io.home, hub.id, said(io));
    } catch (error) {
      // removed a moment ago, on Tabrika's page: as asked
      if (!(error instanceof HubError) || error.message !== GONE_WHY) throw error;
    }
  }
  const now = await told(io);
  const left = loadHubs(io.home, said(io)) ?? [];
  if (hub !== undefined && left.length > 0) {
    const ends = now ? ': the pairings made through it end, and their tabs close' : '';
    io.out(`Removed ${hub.host} (${hub.name})${ends}.`);
  }
  show(io, left);
  return 0;
}

/** The meeting points saved: with one or none, the sentence of before 0.20.0; from two on, a line each. */
function show(io: MeetingPointIo, hubs: readonly Hub[], out = io.out): void {
  if (hubs.length > 1) for (const { name, host } of hubs) out(`${name}\t${host}`);
  else out(hubs[0] === undefined ? NO_MEETING_POINT : `Remote pairings meet at ${hubs[0].host}.`);
}

const said =
  (io: MeetingPointIo) =>
  (line: string): void =>
    io.err(`tabrika: ${line}`);

/** Whether the relay took the change now; else it says when it will. */
async function told(io: MeetingPointIo): Promise<boolean> {
  const heard = await io.tell();
  if (heard === false) io.out('(Tabrika is not running: it takes the change when it starts.)');
  if (heard === 'old')
    io.out('(An older Tabrika is running: it takes the change once it restarts. Run: tabrika update)');
  return heard === true;
}

function failed(io: MeetingPointIo, status: number, message: string): number {
  io.err(message);
  return status;
}
