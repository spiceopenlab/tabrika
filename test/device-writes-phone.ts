// The person's phone and their browser, with an agent the phone allowed, for the tests of its first changes on a site
// (device-writes-relay.test.ts, device-writes-check.test.ts): a real relay, a browser whose part is device-writes-side.ts,
// what the phone is told and says, and what the agent hears. The clock is the test's.
import assert from 'node:assert/strict';
import { afterEach, beforeEach } from 'node:test';
import { type DeviceWrite, writeChallenge } from '../extension/src/device-allow.ts';
import type { TalkWrite } from '../src/relay/device-talk.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import type { RelayOptions } from '../src/relay/relay.ts';
import { A, Rig } from './device-rig.ts';
import { BrowserPart, homeKept, Link, Phone, pairings, settles } from './device-side.ts';
import { CRM } from './device-writes-side.ts';
import type { Wrong } from './fake-passkey.ts';
import type { FakeExtension } from './helpers.ts';
import { MemoryMeetingPoint } from './meeting-point.ts';

export type Open = Extract<TalkWrite, { state: 'open' }>;
export type Heard = { method: string; params: Record<string, unknown> };

export let rig: Rig;
export let meeting: MemoryMeetingPoint;
export let p1: FakeExtension;
export let work: BrowserPart;
export let phone: Phone;

export const begin = async (options: RelayOptions = {}): Promise<void> => {
  meeting = new MemoryMeetingPoint(A);
  rig = await Rig.start({ meetingPoint: meeting, ...options });
  p1 = await rig.profile('p1', '0.23.0');
  work = new BrowserPart(rig, p1, 'Work laptop');
  phone = await Phone.added(rig, work);
};
/** Before and after each test of a file. */
export const eachTest = (): void => {
  beforeEach(() => begin());
  afterEach(() => rig.stop());
};
/** The browser is there again, with an extension of this version. */
export const cameBack = async (version = '0.23.0'): Promise<void> => {
  p1 = await work.back('p1', version);
};

/** An agent this device allowed in this browser, which works; the device stays in. */
export async function paired(of = phone, agent = 'research-bot', sites?: string, part = work): Promise<Link> {
  const link = await Link.made(meeting, agent, sites === undefined ? {} : { sites });
  part.knows(link.signer, `Mr ${agent}`);
  await of.enter();
  await of.open(link);
  await of.ask(link, 'checking');
  await link.arrives(true);
  const open = await of.ask(link, 'open');
  await of.allow(link, open, { grant: { sites: open.sites, forMs: open.forMs } });
  await of.ask(link, 'allowed');
  return link;
}

/** What the pairing's agent hears from now on: a connection of its own, as the relay holds one. */
export function agentOf({ id }: Link): Heard[] {
  const heard: Heard[] = [];
  const agent = { send: (event: Heard) => void heard.push(event), end: () => {} };
  (rig.relay as unknown as { pairedAgents: Map<string, Set<unknown>> }).pairedAgents.set(id, new Set([agent]));
  return heard;
}

export const writesOn = (of = phone, page = of.page): TalkWrite[] | undefined => {
  const last = page.heard.findLast((each) => each.t === 'home');
  return last?.t === 'home' ? last.writes : undefined;
};
/** Once the device was told this of its first changes: the second between two `home` passes as often as one is due. */
export async function told(right: (writes: TalkWrite[]) => boolean, what: string, of = phone, page = of.page) {
  let tries = 0;
  return settles(
    () => {
      const writes = writesOn(of, page);
      if (writes !== undefined && right(writes)) return writes;
      if (tries++ % 20 === 5) rig.pass(HOME_MS);
      return undefined;
    },
    () => `${what}; ${of.facts.name} was told ${JSON.stringify(writesOn(of, page))}`,
  );
}
/** The ask about a site, once it is open there, with another number than `not`'s. */
export async function open(site = CRM, of = phone, not?: string): Promise<Open> {
  const is = (each: TalkWrite): each is Open => each.state === 'open' && each.site === site && each.nonce !== not;
  const found = (await told((writes) => writes.some(is), `an open ask about ${site}`, of)).find(is);
  assert.ok(found);
  return found;
}
/** How the ask about a site ended, once the device was told. */
export const ended = (state: TalkWrite['state'], here: boolean, of = phone, page = of.page) =>
  told(
    ([first]) => first?.state === state && 'here' in first && first.here === here,
    `${state}, here ${here}`,
    of,
    page,
  );
export const failed = (why: string, of = phone) =>
  told((writes) => writes.some((each) => each.state === 'open' && each.failed === why), `not taken: ${why}`, of);

/** How often a page was told all there is. */
export const homes = (page = phone.page): number => page.heard.filter(({ t }) => t === 'home').length;

/** The person's Allow, signed over what the device was told, but `signed`; from this page. */
export async function allows(
  { pairing, agent, site, nonce }: Open,
  { signed = {}, wrong = {}, by = phone, of = phone, page = of.page, h = page.h } = {} as {
    signed?: Partial<DeviceWrite>;
    wrong?: Wrong;
    /** Whose passkey answers. */
    by?: Phone;
    of?: Phone;
    page?: Phone['page'];
    h?: string;
  },
): Promise<void> {
  const { host, room, key } = homeKept(rig, rig.work);
  const signing = { host, room, key, h, credential: of.facts.credential };
  const challenge = await writeChallenge(signing, { pairing, agent, site, nonce, ...signed });
  await page.say({ t: 'write', pairing, site, assertion: by.passkey.answer(host, challenge, wrong) });
}
export const keeps = ({ pairing, site }: { pairing: string; site: string }, of = phone) =>
  of.page.say({ t: 'keep', pairing, site });

export const kept = ({ id }: Link): string[] => pairings(rig).find((each) => each.id === id)?.writeAllowed ?? [];
export const methods = (heard: Heard[]): string[] => heard.map(({ method }) => method);
export const logged = (words: string): number => rig.lines.filter((line) => line.includes(words)).length;
/** The computer's prompts, but the one that added the phone. */
export const prompts = (): string[] => rig.verifier.asks().filter((text) => text.startsWith('Allow '));
