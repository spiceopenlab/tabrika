// Deploys a hub (broker/) by itself, after each push to main whose checks pass: ci.yml's `hub` job runs it. It names no
// hub: the repository's `hub` environment does, and a copy of this repository that sets nothing deploys nothing.
//
//   HUB_HOST               the hub's address, e.g. tabrika.example.com
//   CLOUDFLARE_ACCOUNT_ID  the account its Worker is on
//   CLOUDFLARE_API_TOKEN   a secret: a key that may edit that account's Workers, and nothing else
//   ACCESS_TEAM, ACCESS_AUD  optional, both or none: its sign-in (broker/README.md, "Let people add a phone")
//
// The Worker is there already, and HUB_HOST leads to it: its first deploy is by hand (broker/README.md). This deploys only
// what is not live yet: each version it makes carries a mark of what it was made from, which the hub also says at
// `/v1/hub`, so a push that left the hub alone cuts no pairing's connection. Each run then tests the live hub, once its
// address answers with that mark, and puts the version that was live back when the new one fails. Nothing remembers a
// version put back: each later run tries it again, until main has another.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const WRANGLER = join(ROOT, 'scripts/hub/node_modules/wrangler/bin/wrangler.js');
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;
/** How often the address is asked for the new version, 5 s apart; and how many errors on end, the last asks', are the new
 * version's own: one alone may be anything on the way there. */
const ASKS = 13;
const ERRORS = 3;

export interface Hub {
  host: string;
  team?: string;
  aud?: string;
}

/** The hub to deploy; `skip` when this repository has none, or no key for it; `problem` for a setting it refuses. */
export function hubOf(env: NodeJS.ProcessEnv): { hub: Hub } | { skip: string } | { problem: string } {
  const [named, team, aud] = [env.HUB_HOST, env.ACCESS_TEAM, env.ACCESS_AUD].map((value) => value?.trim() || undefined);
  const host = named?.toLowerCase();
  if (host === undefined) return { skip: 'this repository names no hub (HUB_HOST): nothing to deploy' };
  if (!env.CLOUDFLARE_API_TOKEN)
    return { skip: 'the hub environment has no CLOUDFLARE_API_TOKEN: nothing is deployed' };
  if (!HOST.test(host)) return { problem: 'HUB_HOST is not a host name, such as tabrika.example.com' };
  if (!/^[0-9a-f]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? ''))
    return { problem: 'CLOUDFLARE_ACCOUNT_ID is not 32 hex' };
  if (team === undefined && aud === undefined) return { hub: { host } };
  if (team === undefined || aud === undefined) return { problem: 'ACCESS_TEAM and ACCESS_AUD go together: set both' };
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team))
    return { problem: 'ACCESS_TEAM is not <team>.cloudflareaccess.com' };
  if (!/^[0-9a-f]{64}$/.test(aud)) return { problem: 'ACCESS_AUD is not 64 hex' };
  return { hub: { host, team, aud } };
}

/** The mark of a version: what its code, its configuration and its settings are (a Worker's tag holds 25 characters). */
export function markOf(hub: Hub, sources: readonly string[]): string {
  const made = JSON.stringify([sources, hub.team ?? '', hub.aud ?? '']);
  return `hub-${createHash('sha256').update(made).digest('hex').slice(0, 20)}`;
}

/** The version all visitors get now, from what wrangler lists, and its mark. Nothing when it cannot tell. */
export function liveOf(deployment: unknown, versions: unknown): { id: string; mark?: string } | undefined {
  const serving = (deployment as { versions?: { version_id?: unknown; percentage?: unknown }[] } | undefined)?.versions;
  const [only] = serving ?? [];
  if (serving?.length !== 1 || only?.percentage !== 100 || typeof only.version_id !== 'string') return undefined;
  const id = only.version_id;
  const listed = Array.isArray(versions) ? versions.find((version: { id?: unknown }) => version?.id === id) : undefined;
  const mark = (listed as { annotations?: Record<string, unknown> } | undefined)?.annotations?.['workers/tag'];
  return typeof mark === 'string' ? { id, mark } : { id };
}

/** wrangler's arguments that deploy `hub`, with its mark as a tag for the next run and as what the hub says: what the
 * repository's settings say replaces what the Worker had, and any other setting of the Worker stays (`keep_vars` in
 * wrangler.toml). It names no address, so the Worker keeps its own. */
export function deployArgs(hub: Hub, mark: string, version: string): string[] {
  const signIn = hub.team && hub.aud ? ['--var', `ACCESS_TEAM:${hub.team}`, '--var', `ACCESS_AUD:${hub.aud}`] : [];
  return ['deploy', '--tag', mark, '--message', `Tabrika ${version}`, '--var', `HUB_BUILD:${mark}`, ...signIn];
}

/** What the hub's address answers: its status, and the mark of the version behind it when that one has one. */
export interface Answer {
  status: number;
  mark?: string;
}

/** What the deploy runs: wrangler (its answer when asked for it), and what it asks of the live hub. */
export interface Steps {
  wrangler: (args: string[], quiet?: boolean) => { ok: boolean; out: string };
  /** Whether a hub answers there, of whatever version. */
  isHub: (host: string) => Promise<boolean>;
  /** Nothing when the address does not answer at all. */
  answers: (host: string) => Promise<Answer | undefined>;
  /** Whether each line of the hub's own test says ok. */
  works: (host: string) => boolean;
  wait: (ms: number) => Promise<unknown>;
  say: (line: string) => void;
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Puts `mark` live when it is not, tests the hub, and puts the version before back when the new one fails. It changes
 * nothing when it cannot tell what is live, or when the address leads to no hub: there would be no way back, or no test. */
export async function deployHub(hub: Hub, mark: string, version: string, steps: Steps): Promise<boolean> {
  const { wrangler, isHub, answers, works, wait, say } = steps;
  const fail = (why: string): false => {
    say(`::error::${why}`);
    return false;
  };
  const read = (args: string[]): unknown => {
    const { ok, out } = wrangler([...args, '--json'], true);
    return ok ? parsed(out) : undefined;
  };
  const now = () => liveOf(read(['deployments', 'status']), read(['versions', 'list']));

  const before = now();
  if (before === undefined)
    return fail('Cloudflare did not name one live version of this Worker: nothing was deployed (broker/README.md)');
  if (!(await isHub(hub.host)))
    return fail(`no hub answers at ${hub.host}: nothing was deployed. Is HUB_HOST the address of this Worker?`);

  const isNew = before.mark !== mark;
  // a deploy can put a version live and still fail after it: what is live then says so, or else the address does
  if (isNew && !wrangler(deployArgs(hub, mark, version)).ok) {
    const live = now();
    if (live !== undefined && live.mark !== mark) return fail(`the hub was not deployed: wrangler's words are above`);
  }

  // The new version reaches every place Cloudflare answers from within seconds. An address that never answers with it says
  // nothing of it, unless it goes on answering with errors: putting the version before back would not help.
  let answer = await answers(hub.host);
  let errors = 0;
  for (let asked = 1; ; asked += 1) {
    errors = answer !== undefined && answer.status >= 500 ? errors + 1 : 0;
    if (answer?.mark === mark || asked === ASKS) break;
    await wait(5_000);
    answer = await answers(hub.host);
  }
  if (answer?.mark !== mark && errors < ERRORS)
    return fail(
      `${hub.host} does not answer with the new version (${mark}): is it this Worker's address? If it is, run this again`,
    );
  if (answer?.mark === mark) {
    // twice at most, a minute apart: the hub takes 10 new rooms a minute from one address, and its test asks for 3
    for (const pause of [61_000, 0]) {
      if (works(hub.host)) {
        say(`${hub.host} runs Tabrika ${version} (${mark}${isNew ? '' : ', live already'})`);
        return true;
      }
      if (pause > 0) await wait(pause);
    }
  }
  if (!isNew) return fail(`${hub.host} fails its test, and this version was live before this run: nothing was changed`);
  const back = wrangler(['rollback', before.id, '--message', `Tabrika ${version} failed its test`, '--yes']).ok;
  return fail(
    `Tabrika ${version} failed its test on the hub, and the version before (${before.id}) ${back ? 'is back' : 'could not be put back: the hub is broken now'}`,
  );
}

/** git's own name of each thing the Worker is made from, and the tool that makes it. */
function sources(): string[] {
  const named = spawnSync('git', ['rev-parse', 'HEAD:broker/src', 'HEAD:broker/wrangler.toml', 'HEAD:scripts/hub'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const names = named.stdout.trim().split('\n');
  if (named.status !== 0 || names.length !== 3) throw new Error(`git could not name the hub's code: ${named.stderr}`);
  return names;
}

const got = (url: string): Promise<Response | undefined> =>
  fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);

const real: Steps = {
  wrangler(args, quiet = false) {
    const ran = spawnSync(process.execPath, [WRANGLER, ...args], {
      cwd: join(ROOT, 'broker'),
      encoding: 'utf8',
      env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
      stdio: quiet ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'],
      timeout: 180_000, // one that hangs would have the job cut before the version before is back
    });
    return { ok: ran.status === 0, out: ran.stdout ?? '' };
  },
  async isHub(host) {
    // the page of a link, there since the first hub; `/v1/hub` came with 0.21.0
    const page = await got(`https://${host}/pair/${'a'.repeat(22)}`);
    return page?.status === 200 && /<title>[^<]*Tabrika/.test(await page.text().catch(() => ''));
  },
  async answers(host) {
    const answer = await got(`https://${host}/v1/hub`);
    if (answer === undefined) return undefined;
    const { build } = ((await answer.json().catch(() => null)) ?? {}) as { build?: unknown };
    return typeof build === 'string' ? { status: answer.status, mark: build } : { status: answer.status };
  },
  works(host) {
    // the test reads the hub from outside, as anyone may: it is never given the key
    const { CLOUDFLARE_API_TOKEN: _key, ...env } = process.env;
    const test = join(ROOT, 'scripts/broker-smoke.ts');
    return spawnSync(process.execPath, [test, host], { env, stdio: 'inherit', timeout: 90_000 }).status === 0;
  },
  wait: (ms) => new Promise((done) => setTimeout(done, ms)),
  say: (line) => console.log(line),
};

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const found = hubOf(process.env);
  if ('problem' in found) {
    console.log(`::error::${found.problem}`);
    process.exit(1);
  }
  if ('skip' in found) {
    console.log(`::notice::${found.skip}`);
    process.exit(0);
  }
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  process.exit((await deployHub(found.hub, markOf(found.hub, sources()), version, real)) ? 0 : 1);
}
