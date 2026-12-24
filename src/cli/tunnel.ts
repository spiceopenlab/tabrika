// The agent's end of a remote pairing, on the agent's own computer. `tabrika pair <agent> --remote`
// makes the pairing through the meeting point: a link for the person, the first handshake with the link's key and, from
// 0.12.0, the key proof (src/relay/key-proof.ts) with the agent's own key (src/cli/keys.ts), the code the person types
// at first contact (or, with a relay older than 0.12.0, the number both ends show), then the wait for the person's
// answer. `tabrika tunnel <token file>` then serves the pairing on 127.0.0.1 to this user's programs, with a local token
// of its own: every request goes to the person's relay on a new connection with the pairing's key K, signed by the
// agent key the token file names, the local token left behind. It needs nothing else from ~/.tabrika or HOME.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, lstatSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants as osConstants } from 'node:os';
import type { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { remoteLinkText } from '../../extension/src/pairing.ts';
import { type System, systemOf } from '../platform/system.ts';
import { homeOf } from '../relay/config.ts';
import { ASK_FOR_MS, grantText, sitesText } from '../relay/grant.ts';
import {
  AGENT_ALPN,
  type AgentProof,
  agentProof,
  BrowserProofError,
  fingerprintOf,
  KEYS_ALPN,
  knownBothWays,
  OtherKeyError,
  sendLaterProof,
  spacedCode,
} from '../relay/key-proof.ts';
import { DEFAULT_FOR_MS, pairingProof } from '../relay/pairing.ts';
import type { RelayStatus } from '../relay/relay.ts';
import {
  agentConnection,
  checkNumber,
  HandshakeError,
  linkBrowserSeat,
  linkKey,
  type MeetingPoint,
  MeetingPointError,
  type MeetingPointSource,
  meetingPointFrom,
  pairingKey,
  randomId,
  randomSecret,
  seatHash,
  seatSecret,
} from '../relay/remote.ts';
import { type AgentKey, chosenKey, KeyError, keyOf, loadKey, rememberBrowser, trusts } from './keys.ts';
import {
  type AnyTokenFile,
  holdsPairing,
  isRemote,
  type PairOptions,
  type RemoteTokenFile,
  readTokenFile,
  runWith,
  tokenFileProblem,
  updateTokenFile,
  validLength,
  writeNewTokenFile,
} from './pair.ts';
import { checkFileOf, dropSteps, type RunSteps, STEPS_BEAT_MS, stepsOf, typedLine } from './pair-steps.ts';
import { othersWhoCanRead, writeSecretFile } from './windows.ts';

/** What a paired agent is told once its pairing has ended, by the person, by its time, or at the meeting point. */
export const PAIRING_ENDED =
  'tabrika: your pairing has ended. Run tabrika pair again and send the person the new link.';

/** A remote token file from before the first handshake: no key, so no tunnel. */
export const NOT_PAIRED_YET = 'tabrika: not paired yet: run tabrika pair --remote';

/** What `tabrika pair --remote --require-keys` says when the person's Tabrika picked no key proof (`tabrika-keys/1`) on
 * the link's first connection: one older than 0.12.0, or one that left the proof out. The link ends; nothing is paired. */
export const KEYS_REQUIRED =
  "tabrika: the browser's Tabrika is older than 0.12.0 and cannot prove its key; ask the person to update it, or pair without --require-keys";

/** What `tabrika pair --remote` says when the first handshake fails: the browser read the link otherwise than it was
 * printed (an edited link, or a Tabrika there older than 0.11.0, which reads no sites in it). */
export const LINK_CHANGED =
  'tabrika: the browser could not open this link as sent (changed, or a Tabrika older than 0.11.0 there); nothing is paired: send the link again as printed';

/** What the tunnel answers while the person's relay is not at the meeting point (asleep, or Tabrika stopped there). */
export const BROWSER_AWAY =
  "tabrika: the person's browser cannot be reached now (their computer may be asleep, or Tabrika stopped there). Try again later.";

/** A failure with the exit status the CLI gives it. */
export class TunnelError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// tabrika pair --remote

export interface RemotePairIo {
  meetingPoint: MeetingPoint;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** What the agent reads: the link, the code (or an older relay's number) and the outcome. */
  out: (line: string) => void;
  /** Why it failed. */
  err: (line: string) => void;
  /** Calls `stop` when the command is asked to stop, and gives back what stops listening (default: SIGTERM, SIGINT and
   * SIGHUP; tests pass their own). */
  signals?: (stop: (signal: NodeJS.Signals) => void) => () => void;
  /** Runs `work` every `ms` until what it gives back is called (default: a timer that keeps nothing alive; tests pass
   * their own). */
  every?: (ms: number, work: () => void) => () => void;
  /** Tabrika's folder, where the default agent key and its browsers' list are: $TABRIKA_HOME (homeOf) by default; tests
   * pass a folder of their own. */
  home?: string;
}

/** How long a stopping `tabrika pair --remote` waits for the meeting point to end its room. */
export const STOP_END_MS = 2000;
/** How long after a stop signal the process exits, whatever still runs. */
const STOP_EXIT_MS = 3000;
/** How long before the link's 10 minutes run out a room's end still means the person refused (or cancelled): past it,
 * the link's time ran out. */
const REFUSED_BEFORE_MS = 30_000;

/** The command was asked to stop: what still runs ends quietly. */
class Stopped extends Error {}

/** With --require-keys, the person's Tabrika picked no key proof on the link's first connection: trying again changes
 * nothing. */
class NoKeyProof extends Error {}

/** How long the link can be answered (the meeting point ends an unconfirmed room after 10 minutes). */
export const LINK_WAIT_MS = 10 * 60_000;
/** How long the agent waits for the person's answer: their Allow (with a relay older than 0.12.0, their confirm of the
 * number). */
export const CONFIRM_WAIT_MS = 12 * 60_000;
/** How often it tries again while the person's end is not there or the person has not answered. */
export const RETRY_MS = 2000;
/** Other failures in a row before it gives up (waits of 2, 4, 8 and 16 s between them). */
const TRIES = 5;

/** What `untilDone` gives besides a value: the room is gone, the time ran out, or the last error. */
type Outcome<T> = T | 'gone' | 'late' | Error;

/** Runs `work` until it gives a value (undefined: not yet). It tries again after RETRY_MS while the browser's end is
 * not there (503, 504, or the room closing sockets as both seats re-register), and with a longer wait after any other
 * failure, up to TRIES in a row. 'gone' once the meeting point no longer holds the room; 'late' past `giveUpAt`. */
async function untilDone<T>(
  io: RemotePairIo,
  giveUpAt: number,
  work: () => Promise<T | undefined>,
): Promise<Outcome<T>> {
  let failures = 0;
  for (;;) {
    if (io.now() > giveUpAt) return 'late';
    try {
      const value = await work();
      if (value !== undefined) return value;
      failures = 0;
      await io.sleep(RETRY_MS);
    } catch (error) {
      if (error instanceof Stopped) throw error;
      // a key that cannot sign, or a browser whose proof does not check: trying again changes nothing
      if (
        error instanceof KeyError ||
        error instanceof BrowserProofError ||
        error instanceof OtherKeyError ||
        error instanceof NoKeyProof
      )
        return error;
      const status = error instanceof MeetingPointError ? error.status : undefined;
      if (status === 404 || status === 4001) return 'gone';
      if (status === 503 || status === 504 || status === 4004) {
        failures = 0;
        await io.sleep(RETRY_MS);
        continue;
      }
      failures++;
      if (failures >= TRIES) return error instanceof Error ? error : new Error(String(error));
      await io.sleep(RETRY_MS * 2 ** (failures - 1));
    }
  }
}

/** Calls `stop` on SIGTERM, SIGINT or SIGHUP, and exits STOP_EXIT_MS later whatever still runs. */
function processSignals(stop: (signal: NodeJS.Signals) => void): () => void {
  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const handle = (signal: NodeJS.Signals) => {
    stop(signal);
    setTimeout(() => process.exit(), STOP_EXIT_MS).unref();
  };
  for (const signal of signals) process.on(signal, handle);
  return () => {
    for (const signal of signals) process.removeListener(signal, handle);
  };
}

function timerEvery(ms: number, work: () => void): () => void {
  const timer = setInterval(work, ms);
  timer.unref();
  return () => clearInterval(timer);
}

/** A remote pairing in the making: its room, the agent seat's secret now, and whether the command was asked to stop. */
interface Making {
  readonly id: string;
  seat: string;
  /** The room exists at the meeting point. */
  made: boolean;
  stopped: boolean;
  /** The `.check` file this run wrote, if any (`fileOf`): the only one it removes. */
  check?: WrittenFile;
  /** Where the pairing is, in `<token file>.steps` (pair-steps.ts): what `tabrika pair next` reads. */
  readonly steps: RunSteps;
}

/** A file as a run wrote it, told from one another run wrote at the same path since. */
interface WrittenFile {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mtimeNs: bigint;
}

/** The file at `path` as it is now, or undefined when there is none. */
function fileOf(path: string): WrittenFile | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? undefined : { dev: stat.dev, ino: stat.ino, mtimeNs: stat.mtimeNs };
}

/** `tabrika pair <agent> --remote`: the exit status, 0 once the person allowed the pairing (with a relay older than
 * 0.12.0, confirmed the number) and the token file holds the pairing's key. Asked to stop (SIGTERM, SIGINT, SIGHUP), it
 * ends its room, so the link no longer works, removes the token file and exits 128 plus the signal's number. While the
 * person types the code (or, with an older relay, compares the number), `<token file>.check` holds it; it is removed at
 * every exit. The token file goes only while it still names this run's pairing, and the `.check` only while it is the
 * file this run wrote: never a file a new run with the same --token-file wrote since, even once this run's token file
 * is gone. `<token file>.steps` says where the pairing is and stays after an end, with its reason. With --require-keys,
 * a relay that picks no key proof ends the link at its first connection: exit 3. */
export async function pairRemote(options: PairOptions, io: RemotePairIo): Promise<number> {
  const { tokenFile: path } = options;
  const forMs = options.forMs ?? (options.sites === undefined ? DEFAULT_FOR_MS : ASK_FOR_MS);
  if (!validLength(forMs)) return failed(io, 2, 'tabrika: a pairing lasts from 1 minute to 7 days');
  const problem = tokenFileProblem(path);
  if (problem !== undefined) return failed(io, 2, problem);
  // A number a run before left (one killed outright, with no time to remove it) is never read as this run's. Only one
  // with no token file beside it: a live run writes its `.check` after its token file and removes it first, so one
  // beside a token file may be a live run's, and that run's token file refuses this one anyway.
  if (fileOf(path) === undefined) {
    rmSync(checkFileOf(path), { force: true });
    dropSteps(path);
  }
  // A key file or signer the agent named is checked before anything is asked: one that cannot be used fails here, not
  // after the person opened the link. The default key is made, or read, on first use: when the relay asks the proof.
  const home = io.home ?? homeOf();
  let named: AgentKey | undefined;
  if (options.key !== undefined || options.keySigner !== undefined) {
    try {
      named = chosenKey(
        options.keySigner === undefined ? { key: options.key ?? '' } : { signer: options.keySigner },
        home,
      );
    } catch (error) {
      return failed(io, error instanceof KeyError ? error.code : 2, (error as Error).message);
    }
  }
  let made: AgentKey | undefined;
  const key = (): AgentKey => {
    made ??= named ?? loadKey(home);
    return made;
  };
  for (const note of options.notes ?? []) io.out(note);
  const id = randomId();
  const steps = stepsOf(path, id, io);
  const making: Making = { id, seat: randomSecret(), made: false, stopped: false, steps };
  let interrupt: (status: number) => void = () => {};
  const interrupted = new Promise<number>((resolve) => {
    interrupt = resolve;
  });
  /** Nothing of a stopped run is left: its files hold nothing that works. Only its own: a new `tabrika pair` with the
   * same --token-file may have written its own since. */
  const removeFiles = (): void => removeOwnFiles(path, making);
  const stop = (signal: NodeJS.Signals): void => {
    if (making.stopped) return;
    making.stopped = true;
    // at once, while the token file is still this run's: what still runs removes it
    const written = steps.to({
      step: 'ended',
      why: `it was stopped by ${signal}; the link no longer works and no pairing was made`,
    });
    void (async () => {
      if (making.made) await within(io.meetingPoint.end(making.id, making.seat), STOP_END_MS).catch(() => {});
      await written;
      removeFiles();
      io.err(`tabrika: stopped by ${signal}; the link no longer works and no pairing was made`);
      interrupt(128 + (osConstants.signals[signal] ?? 0));
    })();
  };
  // Once stopped, what still runs says nothing more and waits no more.
  const quiet: RemotePairIo = {
    meetingPoint: io.meetingPoint,
    home,
    now: io.now,
    sleep: async (ms) => {
      await io.sleep(ms);
      if (making.stopped) throw new Stopped();
    },
    out: (line) => {
      if (!making.stopped) io.out(line);
    },
    err: (line) => {
      if (!making.stopped) io.err(line);
    },
  };
  const unlisten = (io.signals ?? processSignals)(stop);
  const quietBeat = (io.every ?? timerEvery)(STEPS_BEAT_MS, () => steps.beat());
  // Once stopped, the stop's status is the answer, whatever the steps still give; a file a step still wrote goes too.
  const flow = makeRemotePairing(options, forMs, quiet, making, key).then(
    (status) => {
      if (!making.stopped) return status;
      removeFiles();
      return interrupted;
    },
    (error: unknown) => {
      if (!making.stopped) throw error;
      removeFiles();
      return interrupted;
    },
  );
  try {
    return await Promise.race([flow, interrupted]);
  } finally {
    unlisten();
    quietBeat();
    removeOwnCheck(path, making);
  }
}

/** Removes the `.check` a run wrote, while it is still that file: one a new run wrote at the same path stays. */
function removeOwnCheck(path: string, making: Making): void {
  const check = checkFileOf(path);
  const now = fileOf(check);
  const written = making.check;
  if (now === undefined || written === undefined) return;
  if (now.dev === written.dev && now.ino === written.ino && now.mtimeNs === written.mtimeNs) {
    rmSync(check, { force: true });
  }
}

/** Removes a run's `.check` (`removeOwnCheck`), then its token file while it still names the run's pairing. A new run
 * writes its token file only where none is (`tokenFileProblem`, and the file is made exclusively), so the file read
 * as this run's is still this run's when it is removed. */
function removeOwnFiles(path: string, making: Making): void {
  removeOwnCheck(path, making);
  if (holdsPairing(path, making.id)) rmSync(path, { force: true });
}

/** A promise, or a rejection after `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('it took too long')), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Writes the code (or number) for the agent to read while the person types it, and returns the file as written: the
 * file of a run before is replaced. */
function writeCheckFile(path: string, number: string): WrittenFile | undefined {
  rmSync(path, { force: true });
  writeSecretFile(path, `${number}\n`);
  return fileOf(path);
}

/** The steps of `tabrika pair --remote`, from the token file to the person's answer. */
async function makeRemotePairing(
  options: PairOptions,
  forMs: number,
  io: RemotePairIo,
  making: Making,
  keyFor: () => AgentKey,
): Promise<number> {
  const { agent, tokenFile: path } = options;
  const meetingPoint = io.meetingPoint;
  const { id, steps } = making;
  const code = randomSecret();
  // The sites ride in the link's fragment, sorted by host, and are bound into the first connection's key.
  const sites = options.sites === undefined ? undefined : sitesText(options.sites);
  let seat = making.seat;
  try {
    writeNewTokenFile(path, { v: 1, remote: meetingPoint.host, pairing: id, agentSeat: seat, agent });
  } catch (error) {
    return failed(io, 2, `tabrika: cannot write ${path}: ${(error as Error).message}; no pairing was made`);
  }
  /** Fails with its files removed, while they are this run's: they hold nothing that works. Its steps say why, written
   * first, while the token file still names this pairing. */
  const drop = async (status: number, message: string): Promise<number> => {
    await steps.to({ step: 'ended', why: message });
    removeOwnFiles(path, making);
    return failed(io, status, message);
  };
  /** Ends the room at the meeting point, then fails. */
  const abandon = async (status: number, message: string): Promise<number> => {
    await meetingPoint.end(id, seat).catch(() => {});
    return drop(status, message);
  };
  try {
    await meetingPoint.create(id, seatHash(seat), seatHash(linkBrowserSeat(code)));
    making.made = true;
  } catch (error) {
    return drop(4, `tabrika: ${(error as Error).message}; no pairing was made`);
  }
  if (making.stopped) {
    // stopped while the room was being made: the stop could not end it
    await meetingPoint.end(id, seat).catch(() => {});
    throw new Stopped();
  }
  const link = `${remoteLinkText({ id, code, agent, forMs }, meetingPoint.host)}${sites === undefined ? '' : `.${sites}`}`;
  await steps.to({ step: 'link', link });
  io.out(
    `Send this link to the person. They open it in the browser ${agent} may use and click Allow; the first time, they also type a code you get here. It works once, for 10 minutes:`,
  );
  io.out(link);

  // The first connection, with the link's key: it goes through once the person opened the link (with a relay older
  // than 0.12.0, once they clicked Allow), and runs the key proof when the relay picks it.
  const linkUntil = io.now() + LINK_WAIT_MS;
  const first = await untilDone(io, linkUntil, async () => {
    const socket = await agentConnection(
      meetingPoint,
      id,
      seat,
      'link',
      linkKey(code, agent, forMs, sites),
      AGENT_ALPN,
    );
    if (socket.alpnProtocol !== KEYS_ALPN) {
      // a relay older than 0.12.0 (or one that left the proof out): it pairs with the number and no key, unless the
      // agent asked for the proof
      if (options.requireKeys !== true) return { socket, proof: undefined };
      socket.destroy();
      throw new NoKeyProof();
    }
    try {
      const agentKey = keyFor();
      const trusted = (browser: string): boolean => options.skipKnownCode === true && trusts(agentKey.folder, browser);
      return { socket, proof: await agentProof(socket, agentKey, trusted) };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  });
  if (first === 'gone') {
    // The person's Tabrika ends the room at once on Refuse, and on Cancel after Allow.
    return io.now() < linkUntil - REFUSED_BEFORE_MS
      ? drop(3, 'tabrika: the person refused, or cancelled, in the browser; no pairing was made')
      : drop(3, 'tabrika: the link expired or the person refused it; no pairing was made');
  }
  if (first === 'late') {
    const older = sites === undefined ? '' : ' (a Tabrika older than 0.11.0 there ignores a link that names sites)';
    return abandon(3, `tabrika: nobody opened the link and clicked Allow in 10 minutes${older}; no pairing was made`);
  }
  if (first instanceof HandshakeError) return abandon(3, LINK_CHANGED);
  if (first instanceof KeyError) return abandon(first.code, first.message);
  if (first instanceof BrowserProofError) return abandon(3, first.message);
  if (first instanceof NoKeyProof) return abandon(3, KEYS_REQUIRED);
  if (first instanceof Error) {
    return abandon(4, `tabrika: the first connection failed: ${first.message}; no pairing was made`);
  }
  const { socket: firstSocket, proof } = first;
  const key = pairingKey(firstSocket);
  const number = checkNumber(firstSocket);
  // end, not destroy: the last frame may still be on its way to the relay
  firstSocket.on('error', () => {});
  firstSocket.end();
  // What the person types: the code, unless each side knows the other; with a relay older than 0.12.0, the number.
  const shown = proof === undefined ? number : knownBothWays(proof) ? undefined : spacedCode(proof.code);
  // The person's page asks for it from now: the agent can read it in a file as well as on stdout.
  if (making.stopped) throw new Stopped();
  if (shown !== undefined) {
    try {
      const written = writeCheckFile(checkFileOf(path), shown);
      if (written !== undefined) making.check = written;
    } catch (error) {
      return abandon(2, `tabrika: cannot write ${checkFileOf(path)}: ${(error as Error).message}; no pairing was made`);
    }
  }
  // The link was opened: its step holds it no more.
  if (shown === undefined) await steps.to({ step: 'link' });
  else if (proof === undefined) await steps.to({ step: 'code', code: shown, number: true });
  else await steps.to({ step: 'code', code: shown });

  // K first, then the seat's new secret at the meeting point, then in the file: a run that stops between two steps
  // leaves a file the tunnel finishes (it registers the seat again from K). The file records the key that paired it.
  const next = seatSecret(key, 'agent');
  const bound = proof === undefined ? undefined : fingerprintOf(proof.agentKey);
  try {
    await updateTokenFile(path, (file) => ({
      ...file,
      key: key.toString('base64url'),
      ...(bound === undefined ? {} : { keyRef: keyFor().ref, agentKey: bound }),
    }));
  } catch (error) {
    return abandon(2, `tabrika: cannot keep the pairing in ${path}: ${(error as Error).message}`);
  }
  const reseated = await untilDone(io, io.now() + LINK_WAIT_MS, async () => {
    try {
      await meetingPoint.reseat(id, seat, seatHash(next));
    } catch (error) {
      // 403: the old secret opens nothing any more, so both seats re-registered and the new one is right.
      if (!(error instanceof MeetingPointError && error.status === 403)) throw error;
    }
    return true;
  });
  if (reseated === 'gone') return drop(3, 'tabrika: the pairing ended before it was confirmed; no pairing was made');
  if (reseated !== true) {
    const why = reseated instanceof Error ? reseated.message : 'it took too long';
    return abandon(4, `tabrika: the meeting point did not take the pairing's new seat: ${why}`);
  }
  // The room knows the new secret now: an end from here on needs it.
  seat = next;
  making.seat = next;
  try {
    await updateTokenFile(path, (file) => ({ ...file, agentSeat: next }));
  } catch (error) {
    return abandon(2, `tabrika: cannot keep the pairing in ${path}: ${(error as Error).message}`);
  }
  if (proof === undefined) {
    io.out(NOT_BOUND);
    io.out(`The number is ${number}.`);
    io.out('Tell the person this number: they confirm it only if their screen shows the same one.');
  } else if (shown !== undefined) {
    io.out(`The code is ${shown}.`);
    io.out(`Tell the person this code: they type it in their browser before they can allow ${agent}.`);
  } else {
    io.out(`tabrika: the browser knows ${agent}'s key and ${agent} trusts it: the person clicks Allow, with no code.`);
  }

  // The person answers in the browser: until then the relay answers every request 403, unconfirmed, and each
  // connection of a pairing made with the key proof proves the key first.
  const confirmed = await untilDone(io, io.now() + CONFIRM_WAIT_MS, async () => {
    const socket = await agentConnection(
      meetingPoint,
      id,
      seat,
      'pairing',
      key,
      bound === undefined ? undefined : AGENT_ALPN,
    );
    if (bound !== undefined && socket.alpnProtocol === KEYS_ALPN) {
      try {
        await sendLaterProof(socket, keyFor(), bound);
      } catch (error) {
        socket.destroy();
        throw error;
      }
    }
    const answer = await requestOver(socket, `/status?agent=${agent}`);
    if (answer.status === 403 && answer.body.unconfirmed === true) return undefined;
    if (answer.status !== 200) {
      throw new Error(`the person's Tabrika answered ${answer.status}: ${String(answer.body.error ?? '')}`);
    }
    const status = answer.body as unknown as RelayStatus;
    return status;
  });
  if (confirmed === 'gone') {
    return drop(
      3,
      'tabrika: the person refused, or the pairing ended before they allowed it (a wrong code or number, or its time ran out); no pairing was made',
    );
  }
  if (confirmed === 'late') {
    return abandon(3, 'tabrika: the person did not answer the link in 12 minutes; no pairing was made');
  }
  if (confirmed instanceof KeyError) return abandon(confirmed.code, confirmed.message);
  if (confirmed instanceof OtherKeyError) return abandon(3, confirmed.message);
  if (confirmed instanceof Error) {
    return abandon(4, `tabrika: the pairing was not confirmed: ${confirmed.message}`);
  }
  const browser = confirmed.agent?.browser ?? undefined;
  const grant = confirmed.grant;
  if (grant !== undefined && Array.isArray(grant.sites) && typeof grant.until === 'string') {
    // What the person kept, and the end by the relay's clock, in this computer's zone.
    io.out(`tabrika: ${agent} is paired with ${browser ?? 'the browser'}.`);
    io.out(grantText(grant.sites, grant.until));
  } else {
    // The relay's own time: it runs from the person's Allow, which this end never saw.
    io.out(
      `tabrika: ${agent} is paired with ${browser ?? 'the browser'} for ${lengthText(forMs)} from the person's Allow.`,
    );
  }
  if (shown === undefined) {
    // each side knows the other: no word is missing
    await steps.to({ step: 'ready' });
    io.out(runWith(path));
    return 0;
  }
  await afterCode(path, proof, shown, keyFor, steps, io);
  return 0;
}

/** What `tabrika pair --remote` says of a pairing made with no key proof (a relay older than 0.12.0). */
export const NOT_BOUND = 'tabrika: this pairing is not bound to a key';

/** Once the Allow is recorded and a code (or a number) was shown: a browser key this agent has not met is kept
 * untrusted, and the agent is told to ask for the person's word and then run `tabrika pair typed`, which trusts it.
 * Nothing here says how to run commands with the pairing: that comes with the word. */
async function afterCode(
  path: string,
  proof: AgentProof | undefined,
  shown: string,
  keyFor: () => AgentKey,
  steps: RunSteps,
  io: RemotePairIo,
): Promise<void> {
  if (proof === undefined) {
    const kept = await steps.to({ step: 'paired' });
    io.out(
      `Use it only once the person says their page showed the same number${kept ? `, then run ${typedLine(path)}` : ''}: a link someone else took first pairs with them, not with the person.`,
    );
    return;
  }
  const { folder, ref } = keyFor();
  const browser = proof.browserFingerprint;
  const known = trusts(folder, browser);
  if (!known) {
    try {
      rememberBrowser(folder, proof.browserKey, new Date(io.now()));
    } catch (error) {
      io.err(`tabrika: could not keep the browser's key in ${folder}: ${(error as Error).message}`);
    }
  }
  const where = 'file' in ref && folder !== (io.home ?? homeOf()) ? ` --key '${ref.file}'` : '';
  // with no steps file, `pair typed` has nothing to go by: the older command trusts the browser
  const word = (await steps.to({ step: 'paired', browser }))
    ? typedLine(path)
    : `tabrika keys trust ${browser}${where}`;
  io.out(
    `${known ? 'Use' : 'tabrika: a browser this agent has not paired with: use'} it only once the person says they typed ${shown}, then run ${word}`,
  );
}

/** A pairing's length in words: "8 h", "90 min", "2 d". */
function lengthText(ms: number): string {
  if (ms % 86_400_000 === 0) return `${ms / 86_400_000} d`;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  return `${Math.round(ms / 60_000)} min`;
}

function failed(io: RemotePairIo, status: number, message: string): number {
  io.err(message);
  return status;
}

/** Largest answer `requestOver` reads. */
const ANSWER_BYTES = 1024 * 1024;

/** One GET over a connection to the person's relay, the connection closed after it: the status and the JSON body. */
export function requestOver(
  socket: Duplex,
  path: string,
  timeoutMs = 15_000,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const request = httpRequest(
      { createConnection: () => socket, method: 'GET', path, headers: { connection: 'close' } },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ANSWER_BYTES) fail(new Error("the person's Tabrika answered too much"));
          else chunks.push(chunk);
        });
        response.on('error', fail);
        response.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          let body: unknown;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            body = {};
          }
          const fields = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
          resolve({ status: response.statusCode ?? 0, body: fields });
        });
      },
    );
    const timer = setTimeout(() => fail(new Error("the person's Tabrika did not answer in time")), timeoutMs);
    request.on('error', fail);
    request.end();
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// tabrika tunnel <token file>

/** Where a token file's tunnel says how to reach it: `<token file>.tunnel.json`, the person's alone (mode 600 on
 * macOS, an access list on Windows). */
export const tunnelInfoPath = (tokenFile: string): string => `${tokenFile}.tunnel.json`;

/** What `.tunnel.json` holds: the tunnel's port on 127.0.0.1, its local token and its process. */
export interface TunnelInfo {
  v: 1;
  port: number;
  token: string;
  pid: number;
}

/** A token file's `.tunnel.json`, checked; undefined when there is none, another account may read it, or it is not
 * one. */
export function readTunnelInfo(tokenFile: string, system: System = systemOf()): TunnelInfo | undefined {
  const path = tunnelInfoPath(tokenFile);
  try {
    const { mode } = statSync(path);
    if (system === 'win32' ? othersWhoCanRead(path) !== undefined : (mode & 0o077) !== 0) return undefined;
    const info = JSON.parse(readFileSync(path, 'utf8')) as Partial<TunnelInfo>;
    const valid =
      info.v === 1 &&
      Number.isInteger(info.port) &&
      (info.port ?? 0) > 0 &&
      (info.port ?? 0) < 65_536 &&
      /^[A-Za-z0-9_-]{43}$/.test(info.token ?? '') &&
      Number.isInteger(info.pid) &&
      (info.pid ?? 0) > 0;
    return valid ? (info as TunnelInfo) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes `.tunnel.json` beside the token file: a temporary file, mode 600, renamed over it. */
/** Writes `.tunnel.json` whole, and only if no tunnel holds it: a link never replaces a file, so of two tunnels started
 * at once one serves the file and the other stops before any program uses it. One left by a tunnel that died is taken. */
function writeTunnelInfo(tokenFile: string, info: TunnelInfo): void {
  const path = tunnelInfoPath(tokenFile);
  const tmp = `${path}.${process.pid}.tmp`;
  const text = `${JSON.stringify(info)}\n`;
  // on Windows drafted in Tabrika's own folder and linked from there, never written beside the token file
  const windows = systemOf() === 'win32';
  try {
    if (!windows) {
      rmSync(tmp, { force: true });
      writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    }
    for (let attempt = 0; ; attempt++) {
      try {
        if (windows) writeSecretFile(path, text);
        else linkSync(tmp, path);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
      }
      const holder = readTunnelInfo(tokenFile);
      if (holder !== undefined && alive(holder.pid)) throw new TunnelError(0, ANOTHER_TUNNEL);
      rmSync(path, { force: true });
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Why a tunnel stops at once: another one serves its token file. */
const ANOTHER_TUNNEL = 'tabrika: another tunnel serves this token file';

/** Whether a process runs as this user. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: gone; EPERM: another user's, so not this user's tunnel
  }
}

/** The token file's tunnel when one runs and proves it holds the local token; 'ended' when it says the pairing ended. */
export async function liveTunnel(tokenFile: string, pairing: string): Promise<TunnelInfo | 'ended' | undefined> {
  const info = readTunnelInfo(tokenFile);
  if (info === undefined || !alive(info.pid)) return undefined;
  const nonce = randomBytes(16).toString('hex');
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/proof/${nonce}?pairing=${pairing}`, {
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 404) return 'ended';
    const { proof } = (await response.json().catch(() => ({}))) as { proof?: unknown };
    return response.ok && proof === pairingProof(info.token, nonce) ? info : undefined;
  } catch {
    return undefined;
  }
}

/** How long the CLI waits for a tunnel it started. */
export const START_WAIT_MS = 10_000;

/** A tunnel the CLI started: its exit status once it stops. */
export interface StartedTunnel {
  exited?: Promise<number | null>;
}

/** The token file's tunnel: the one running, else one `start` starts, once its `.tunnel.json` is there. */
export async function tunnelFor(
  tokenFile: string,
  pairing: string,
  start: () => StartedTunnel | undefined,
  waitMs = START_WAIT_MS,
): Promise<TunnelInfo> {
  const found = await liveTunnel(tokenFile, pairing);
  if (found === 'ended') throw new TunnelError(3, PAIRING_ENDED);
  if (found !== undefined) return found;
  let exit: number | null | undefined;
  void start()?.exited?.then((code) => {
    exit = code;
  });
  const giveUpAt = Date.now() + waitMs;
  while (Date.now() < giveUpAt) {
    await new Promise((done) => setTimeout(done, 50));
    const now = await liveTunnel(tokenFile, pairing);
    if (now === 'ended') throw new TunnelError(3, PAIRING_ENDED);
    if (now !== undefined) return now;
    // 0: another tunnel serves this file: keep looking for its .tunnel.json.
    if (exit !== undefined && exit !== 0) throw exitError(exit);
  }
  throw new TunnelError(4, `tabrika: the tunnel to the person's browser did not start in ${waitMs / 1000} s`);
}

function exitError(code: number | null): TunnelError {
  if (code === 3) return new TunnelError(3, PAIRING_ENDED);
  if (code === 2)
    return new TunnelError(2, 'tabrika: the tunnel refused the token file; run tabrika tunnel <file> to see why');
  return new TunnelError(
    4,
    `tabrika: the tunnel to the person's browser stopped (exit ${code}): the meeting point may be out of reach`,
  );
}

/** Why a tunnel stopped: nothing to do for a while, the pairing ended, another tunnel took the file, or closed. */
export type TunnelEnd = 'idle' | 'ended' | 'replaced' | 'closed';

export interface Tunnel {
  readonly port: number;
  /** Resolves once the tunnel stopped, with why. */
  readonly closed: Promise<TunnelEnd>;
  close(): Promise<void>;
}

export interface TunnelOptions {
  /** The meeting point: by default the one the token file names. */
  meetingPoint?: MeetingPointSource;
  /** How long it stays with no open connection and no request: 10 minutes. */
  idleMs?: number;
  /** Tabrika's folder, for a signer's browsers' list (default: $TABRIKA_HOME, homeOf). */
  home?: string;
}

/** How long a tunnel stays with nothing to do. */
export const IDLE_MS = 10 * 60_000;

/** Starts the tunnel of a remote token file: re-registers the agent's seat if a pairing stopped before it did, listens
 * on 127.0.0.1 (a port of its own), and writes `.tunnel.json`. */
export async function startTunnel(tokenFile: string, options: TunnelOptions = {}): Promise<Tunnel> {
  let file: AnyTokenFile;
  try {
    file = readTokenFile(tokenFile);
  } catch (error) {
    throw new TunnelError(2, (error as Error).message);
  }
  if (!isRemote(file)) {
    throw new TunnelError(2, `tabrika: ${tokenFile} pairs with this computer's own Tabrika: it needs no tunnel`);
  }
  if (file.key === undefined) throw new TunnelError(2, NOT_PAIRED_YET);
  // The agent key that paired it signs every connection: a token file copied without it connects nothing.
  let agentKey: AgentKey | undefined;
  if (file.keyRef !== undefined) {
    try {
      agentKey = keyOf(file.keyRef, options.home ?? homeOf());
    } catch (error) {
      throw new TunnelError(2, (error as Error).message);
    }
  }
  // The meeting point the pairing was made on: a host name (readTokenFile checks it), the person's own.
  const meetingPoint = meetingPointFrom(options.meetingPoint, file.remote);
  const key = Buffer.from(file.key, 'base64url');
  const seat = seatSecret(key, 'agent');
  // A pair that stopped between keeping K and keeping the seat's new secret: register it now.
  if (file.agentSeat !== seat) await reseatAgent(meetingPoint, tokenFile, file, seat);
  // no limit on a whole request's time: an upload of a large file may take minutes; the relay cuts one that stalls
  const server = createServer({ requestTimeout: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  try {
    return new RemoteTunnel({
      server,
      tokenFile,
      pairing: file.pairing,
      key,
      seat,
      meetingPoint,
      idleMs: options.idleMs ?? IDLE_MS,
      ...(agentKey === undefined || file.agentKey === undefined
        ? {}
        : { proof: { key: agentKey, ...('signer' in agentKey.ref ? { expected: file.agentKey } : {}) } }),
    });
  } catch (error) {
    server.close();
    if (error instanceof TunnelError) throw error;
    throw new TunnelError(2, `tabrika: cannot write ${tunnelInfoPath(tokenFile)}: ${(error as Error).message}`);
  }
}

async function reseatAgent(meetingPoint: MeetingPoint, tokenFile: string, file: RemoteTokenFile, seat: string) {
  try {
    await meetingPoint.reseat(file.pairing, file.agentSeat, seatHash(seat));
  } catch (error) {
    const status = error instanceof MeetingPointError ? error.status : 0;
    if (status === 404) throw new TunnelError(3, PAIRING_ENDED);
    // 403: the old secret opens nothing any more: both seats re-registered, and the new one is right.
    if (status !== 403) throw new TunnelError(4, `tabrika: ${(error as Error).message}`);
  }
  await updateTokenFile(tokenFile, (current) => ({ ...current, agentSeat: seat }));
}

const PROOF = /^\/proof\/([0-9a-f]{32,128})$/;
/** Headers that stay with their own connection, never forwarded; a request also loses its Authorization (the local
 * token), as the pairing is the relay's auth. */
const RESPONSE_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'trailer',
  'upgrade',
]);
const REQUEST_HOP = new Set([...RESPONSE_HOP, 'authorization', 'proxy-authorization', 'te']);
const UPGRADE_DROP = new Set(['authorization', 'proxy-authorization']);

/** Raw headers (name, value, name, value…) without the ones named. */
function headersWithout(raw: readonly string[], drop: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  for (let at = 0; at + 1 < raw.length; at += 2) {
    const name = raw[at] ?? '';
    if (!drop.has(name.toLowerCase())) kept.push(name, raw[at + 1] ?? '');
  }
  return kept;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

function answer(res: ServerResponse, status: number, body: Record<string, unknown>, close = false): void {
  res.writeHead(status, { 'content-type': 'application/json', ...(close ? { connection: 'close' } : {}) });
  res.end(JSON.stringify(body));
}

/** An HTTP answer written on a socket the server handed over (an upgrade), which then closes. */
function rawAnswer(socket: Duplex, status: number, error: string, done?: () => void): void {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\ncontent-type: application/json\r\n` +
      `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    done,
  );
}

interface TunnelParts {
  server: Server;
  tokenFile: string;
  pairing: string;
  key: Buffer;
  seat: string;
  meetingPoint: MeetingPoint;
  idleMs: number;
  /** The agent key every connection proves (0.12.0); `expected`, the fingerprint a signer's key must have, checked
   * before anything is sent (a key file's is the relay's to check). */
  proof?: { key: AgentKey; expected?: string };
}

class RemoteTunnel implements Tunnel {
  readonly port: number;
  readonly closed: Promise<TunnelEnd>;
  private readonly server: Server;
  private readonly serverClosed: Promise<void>;
  private readonly tokenFile: string;
  private readonly pairing: string;
  private readonly key: Buffer;
  private readonly seat: string;
  private readonly meetingPoint: MeetingPoint;
  private readonly idleMs: number;
  private readonly proof: { key: AgentKey; expected?: string } | undefined;
  /** The local token: this user's programs read it from `.tunnel.json`. */
  private readonly token: string;
  private readonly hosts: string[];
  private readonly timer: NodeJS.Timeout;
  /** Sockets open for forwarded exchanges: closed when the tunnel stops. */
  private readonly open = new Set<Duplex>();
  private active = 0;
  private lastActive = Date.now();
  private ended = false;
  private stopped = false;
  private finish: (end: TunnelEnd) => void = () => {};

  constructor(parts: TunnelParts) {
    this.server = parts.server;
    this.tokenFile = parts.tokenFile;
    this.pairing = parts.pairing;
    this.key = parts.key;
    this.seat = parts.seat;
    this.meetingPoint = parts.meetingPoint;
    this.idleMs = parts.idleMs;
    this.proof = parts.proof;
    this.port = (this.server.address() as AddressInfo).port;
    this.hosts = [`127.0.0.1:${this.port}`, `localhost:${this.port}`];
    this.token = randomSecret();
    this.closed = new Promise((resolve) => {
      this.finish = resolve;
    });
    this.serverClosed = new Promise((resolve) => this.server.once('close', () => resolve()));
    // Nothing a request does may throw out of here: an unhandled rejection would end the tunnel and every session on it.
    this.server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      this.request(req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else answer(res, 400, { error: 'tabrika: a request the tunnel could not read' });
      });
    });
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.upgrade(req, socket, head).catch(() => socket.destroy());
    });
    writeTunnelInfo(this.tokenFile, { v: 1, port: this.port, token: this.token, pid: process.pid });
    this.timer = setInterval(() => this.tick(), Math.min(30_000, Math.max(10, this.idleMs / 4)));
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.stop('closed');
    await this.serverClosed;
  }

  private stop(end: TunnelEnd): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    if (this.ownsInfo()) rmSync(tunnelInfoPath(this.tokenFile), { force: true });
    this.server.close();
    this.server.closeAllConnections();
    for (const socket of this.open) socket.destroy();
    this.open.clear();
    this.finish(end);
  }

  /** Whether `.tunnel.json` still names this tunnel (another one may have taken the file). */
  private ownsInfo(): boolean {
    const info = readTunnelInfo(this.tokenFile);
    return info?.pid === process.pid && info.port === this.port && info.token === this.token;
  }

  /** Whether the token file still names this pairing: one removed, or replaced by a new pairing, stops its tunnel. */
  private ownsFile(): boolean {
    try {
      const file = readTokenFile(this.tokenFile);
      return isRemote(file) && file.pairing === this.pairing;
    } catch {
      return false;
    }
  }

  private tick(): void {
    if (!this.ownsInfo() || !this.ownsFile()) this.stop('replaced');
    else if (this.active === 0 && Date.now() - this.lastActive >= this.idleMs) this.stop('idle');
  }

  private begin(): void {
    this.active++;
    this.lastActive = Date.now();
  }

  private done(): void {
    this.active--;
    this.lastActive = Date.now();
  }

  /** Only this user's programs: never a web page (it sends an Origin), never through another host name. */
  private refusal(req: IncomingMessage): { status: number; error: string } | undefined {
    if (req.headers.origin !== undefined || !this.hosts.includes(req.headers.host ?? '')) {
      return { status: 403, error: "tabrika: the tunnel serves this user's own programs only" };
    }
    if (!/^\/(?!\/)/.test(req.url ?? '') || !URL.canParse(req.url ?? '', 'http://tunnel')) {
      return { status: 400, error: 'tabrika: not a path' };
    }
    return undefined;
  }

  private authorized(req: IncomingMessage): boolean {
    const given = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    return timingSafeEqual(digest(given), digest(this.token));
  }

  /** A new connection to the person's relay, with K; one of a pairing bound to a key proves it first. */
  private async connect(): Promise<TLSSocket> {
    const proof = this.proof;
    const tls = await agentConnection(
      this.meetingPoint,
      this.pairing,
      this.seat,
      'pairing',
      this.key,
      proof === undefined ? undefined : AGENT_ALPN,
    );
    if (proof !== undefined && tls.alpnProtocol === KEYS_ALPN) {
      try {
        await sendLaterProof(tls, proof.key, proof.expected);
      } catch (error) {
        tls.destroy();
        throw error;
      }
    }
    return tls;
  }

  /** What a request gets when its connection could not be made; the pairing ends on a room the meeting point lost. */
  private failure(error: unknown): { status: number; error: string } {
    if (error instanceof KeyError || error instanceof OtherKeyError) return { status: 403, error: error.message };
    const status = error instanceof MeetingPointError ? error.status : 0;
    if (status === 404 || status === 4001) {
      this.ended = true;
      return { status: 410, error: PAIRING_ENDED };
    }
    if (status === 503) return { status: 503, error: BROWSER_AWAY };
    if (status === 504)
      return { status: 504, error: "tabrika: the person's browser did not answer in time. Try again." };
    return {
      status: 502,
      error: `tabrika: cannot reach the person's browser through ${this.meetingPoint.host}: ${(error as Error).message}`,
    };
  }

  private async request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.lastActive = Date.now();
    const refused = this.refusal(req);
    if (refused !== undefined) return answer(res, refused.status, { error: refused.error });
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://tunnel');
    const nonce = PROOF.exec(pathname)?.[1];
    if (nonce !== undefined) {
      // The CLI's check that the program on this port holds the local token, before it sends it: answered here. 404:
      // this pairing ended; 409: this tunnel is another pairing's (its file was replaced), so the CLI starts a new one.
      if (this.ended) return answer(res, 404, { error: PAIRING_ENDED });
      if (searchParams.get('pairing') !== this.pairing) return answer(res, 409, { error: 'tabrika: another pairing' });
      return answer(res, 200, { proof: pairingProof(this.token, nonce) });
    }
    if (!this.authorized(req)) return answer(res, 401, { error: 'tabrika: the tunnel needs its token' });
    if (this.ended) return answer(res, 410, { error: PAIRING_ENDED }, true);
    this.begin();
    let finished = false;
    res.once('close', () => {
      if (finished) return;
      finished = true;
      this.done();
    });
    let tls: TLSSocket;
    try {
      tls = await this.connect();
    } catch (error) {
      const failure = this.failure(error);
      if (this.ended) res.once('close', () => this.stop('ended'));
      return answer(res, failure.status, { error: failure.error }, this.ended);
    }
    if (finished || this.stopped) {
      tls.destroy();
      return;
    }
    this.open.add(tls);
    tls.once('close', () => this.open.delete(tls));
    res.once('close', () => tls.destroy());
    const upstream = httpRequest(
      {
        createConnection: () => tls,
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: [...headersWithout(req.rawHeaders, REQUEST_HOP), 'connection', 'close'],
      },
      (response) => {
        res.writeHead(
          response.statusCode ?? 502,
          response.statusMessage,
          headersWithout(response.rawHeaders, RESPONSE_HOP),
        );
        response.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      if (!res.headersSent) {
        answer(res, 502, { error: `tabrika: the connection to the person's browser broke: ${error.message}` });
      } else res.destroy();
    });
    req.pipe(upstream);
  }

  /** An upgrade (the CDP WebSocket): its request line, headers (the local token left out) and first bytes go to a new
   * connection, and then bytes pass both ways untouched. */
  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.lastActive = Date.now();
    socket.pause();
    socket.on('error', () => socket.destroy());
    const refused =
      this.refusal(req) ??
      (this.authorized(req) ? undefined : { status: 401, error: 'tabrika: the tunnel needs its token' });
    if (refused !== undefined) return rawAnswer(socket, refused.status, refused.error);
    if (this.ended) return rawAnswer(socket, 410, PAIRING_ENDED);
    this.begin();
    let tls: TLSSocket;
    try {
      tls = await this.connect();
    } catch (error) {
      this.done();
      const failure = this.failure(error);
      return rawAnswer(socket, failure.status, failure.error, () => {
        if (this.ended) this.stop('ended');
      });
    }
    if (socket.destroyed || this.stopped) {
      tls.destroy();
      this.done();
      return;
    }
    this.open.add(tls);
    this.open.add(socket);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      tls.destroy();
      socket.destroy();
      this.open.delete(tls);
      this.open.delete(socket);
      this.done();
    };
    for (const end of [tls, socket]) {
      end.on('close', close);
      end.on('error', close);
    }
    const kept = headersWithout(req.rawHeaders, UPGRADE_DROP);
    const lines = [`${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1`];
    for (let at = 0; at + 1 < kept.length; at += 2) lines.push(`${kept[at]}: ${kept[at + 1]}`);
    tls.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) tls.write(head);
    tls.pipe(socket);
    socket.pipe(tls);
  }
}

/** `tabrika tunnel <token file>`: serves the pairing until it ends (3) or has nothing to do for 10 minutes (0). */
export async function tunnelCommand(args: readonly string[], options: TunnelOptions = {}): Promise<number> {
  const [tokenFile] = args;
  if (tokenFile === undefined || args.length !== 1) {
    console.error('usage: tabrika tunnel <token file>');
    return 2;
  }
  let tunnel: Tunnel;
  try {
    const file = readTokenFile(tokenFile);
    if (isRemote(file)) {
      const live = await liveTunnel(tokenFile, file.pairing);
      if (live === 'ended') throw new TunnelError(3, PAIRING_ENDED);
      if (live !== undefined) return 0; // one tunnel per file: that one serves it
    }
    tunnel = await startTunnel(tokenFile, options);
  } catch (error) {
    console.error((error as Error).message);
    return error instanceof TunnelError ? error.code : 2;
  }
  const stop = () => void tunnel.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const end = await tunnel.closed;
  return end === 'ended' ? 3 : 0;
}
