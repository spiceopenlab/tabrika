// `tabrika meeting-point`: the address of the person's own meeting point. Tabrika names none of its own:
// whoever wants remote pairing deploys broker/ on their own Cloudflare account (the README's button) and saves its
// address here, on the computer whose browser agents will use. The address is checked before it is saved.
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { meetingPointHost, meetingPointPath, savedMeetingPoint } from '../relay/config.ts';
import { linkBrowserSeat, type MeetingPoint, randomId, randomSecret, seatHash } from '../relay/remote.ts';

export const MEETING_POINT_USAGE = 'usage: tabrika meeting-point [<host> | --off]';
export const NO_MEETING_POINT = 'No meeting point: remote links are ignored.';

export interface MeetingPointIo {
  /** Tabrika's folder on this computer (~/.tabrika). */
  home: string;
  /** The meeting point at a host. */
  meetingPointAt: (host: string) => MeetingPoint;
  /** Tells the relay, if it runs, so every browser hears the change now; false when no relay answered. */
  tell: () => Promise<boolean>;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Why the host does not answer as a meeting point, or undefined when it does: it makes a room and ends it, the first
 * steps of every remote pairing. The room holds two hashes of random secrets and is gone at once. */
export async function meetingPointProblem(meetingPoint: MeetingPoint): Promise<string | undefined> {
  const id = randomId();
  const agentSeat = randomSecret();
  try {
    await meetingPoint.create(id, seatHash(agentSeat), seatHash(linkBrowserSeat(randomSecret())));
  } catch (error) {
    return (error as Error).message;
  }
  try {
    await meetingPoint.end(id, agentSeat);
  } catch (error) {
    return `it made a room but did not end it: ${(error as Error).message}`;
  }
  return undefined;
}

export async function meetingPointCommand(args: readonly string[], io: MeetingPointIo): Promise<number> {
  const [arg, extra] = args;
  if (extra !== undefined) return failed(io, 2, MEETING_POINT_USAGE);
  const path = meetingPointPath(io.home);
  if (arg === undefined) {
    const saved = savedMeetingPoint(io.home);
    io.out(saved === undefined ? NO_MEETING_POINT : `Remote pairings meet at ${saved}.`);
    return 0;
  }
  if (arg === '--off') {
    rmSync(path, { force: true });
    await told(io);
    io.out(NO_MEETING_POINT);
    return 0;
  }
  const host = arg.startsWith('-') ? undefined : meetingPointHost(arg);
  if (host === undefined) {
    return failed(
      io,
      2,
      `tabrika: ${arg} is not a host name: write it like tabrika.example.com, with no https:// and no path`,
    );
  }
  const problem = await meetingPointProblem(io.meetingPointAt(host));
  if (problem !== undefined) return failed(io, 4, `${host} does not answer as a Tabrika meeting point: ${problem}`);
  // a new private file renamed over the old one: the relay never reads it half written
  const fresh = `${path}.${process.pid}.tmp`;
  writeFileSync(fresh, `${host}\n`, { mode: 0o600, flag: 'w' });
  renameSync(fresh, path);
  await told(io);
  io.out(`Remote pairings meet at ${host}.`);
  return 0;
}

async function told(io: MeetingPointIo): Promise<void> {
  if (!(await io.tell())) io.out('(Tabrika is not running: it takes the change when it starts.)');
}

function failed(io: MeetingPointIo, status: number, message: string): number {
  io.err(message);
  return status;
}
