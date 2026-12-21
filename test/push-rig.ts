// The relay, a phone that took its notifications and a push service that keeps what it is sent, for the tests of when a
// device is told that an agent waits (push.test.ts, push-device.test.ts). The clock is the test's, and the only time
// that passes is what a test says, but for what the machine takes.
import { mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { afterEach, beforeEach } from 'node:test';
import { pushId } from '../src/relay/device-talk.ts';
import { HOME_MS } from '../src/relay/device-visits.ts';
import { devicesPath, type HeldDevice } from '../src/relay/devices.ts';
import type { Link } from './device-side.ts';
import { begin, logged, paired, phone, rig, work } from './device-writes-phone.ts';
import { CRM } from './device-writes-side.ts';
import { until } from './helpers.ts';
import { PushService, Subscription } from './push-side.ts';

export const MAIL = 'mail.example.com';
const TWO = `w:${CRM},w:${MAIL}`;

export let service: PushService;
/** Before and after each test of a file. */
export const eachTest = (): void => {
  beforeEach(async () => {
    service = new PushService();
    await begin({ push: service.fetch });
  });
  afterEach(() => rig.stop());
};

interface Inside {
  sweep(): void;
  busy: boolean;
  visits: { inside: Set<unknown>; notices: { devices: Map<string, { asking: boolean }> } };
}
export const relay = () => rig.relay as unknown as { devices: Inside };
/** Time passes, and the relay looks at what waits, as it does every second. */
export function later(ms: number): void {
  rig.pass(ms);
  relay().devices.sweep();
}
export const sent = () => service.sent.length;
export const TOLD = 'was told that an agent waits';
/** Once the relay looked again, after all that it waited for came. */
export const swept = async (): Promise<void> => {
  const { devices } = relay().devices.visits.notices;
  await until(() => [...devices.values()].every(({ asking }) => !asking) || undefined, 'its browsers answering');
  relay().devices.sweep();
};
/** Once that many messages were sent, and the relay heard how each went. */
export const went = (count: number, words = TOLD) =>
  until(() => (sent() === count && logged(words) === count) || undefined, `${count} messages, not ${sent()}`);
export const held = (at = 0): HeldDevice | undefined => rig.kept()?.[0]?.devices[at];

/** The person turns the notifications of a device on, on its page. */
export async function turnsOn(of = phone, mine = new Subscription()): Promise<Subscription> {
  await of.page.say({ t: 'push', to: mine.to });
  const id = await pushId(mine.to.endpoint);
  rig.pass(HOME_MS);
  await of.home(({ push }) => push?.id === id, 'its notifications on');
  return mine;
}
/** An agent this phone allowed, its notifications on, and its page closed unless it `stays`. */
export async function ready({ stays = false, sites = TWO } = {}): Promise<{ link: Link; mine: Subscription }> {
  const link = await paired(phone, 'research-bot', sites);
  const mine = await turnsOn();
  if (!stays) await leaves();
  return { link, mine };
}
export async function leaves(of = phone): Promise<void> {
  const { size } = relay().devices.visits.inside;
  of.page.leave();
  await until(() => relay().devices.visits.inside.size < size || undefined, 'its page closed');
}
/** The agent tries its first change on a site, and the relay heard that its browser asks. */
export async function changes({ id }: Link, site = CRM): Promise<void> {
  const before = logged('asks the person before its first change');
  work.changes.ask(id, { site });
  await until(() => logged('asks the person before its first change') > before || undefined, 'the ask');
}
/** The page says that its person has what waits in front of them, and the relay read it. */
export async function sees(of = phone): Promise<void> {
  await of.page.say({ t: 'seen' });
  await of.wasRead();
}

/** The file cannot be written over while `work` runs. */
export async function locked(meanwhile: () => Promise<void>): Promise<void> {
  const path = devicesPath(rig.folder);
  renameSync(path, `${path}.aside`);
  mkdirSync(path);
  try {
    await meanwhile();
  } finally {
    rmdirSync(path);
    renameSync(`${path}.aside`, path);
  }
}
