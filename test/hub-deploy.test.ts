// The hub deploys itself from main (scripts/hub-deploy.ts): what it reads, when it deploys, and what it does when
// the new version fails. wrangler and the live test are stand-ins; no test reaches Cloudflare.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deployArgs, deployHub, hubOf, liveOf, markOf } from '../scripts/hub-deploy.ts';

const ACCOUNT = 'a'.repeat(32);
const AUD = 'b'.repeat(64);
const TEAM = 'example.cloudflareaccess.com';
const env = (more: Record<string, string> = {}) => ({
  HUB_HOST: 'tabrika.example.com',
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
  CLOUDFLARE_API_TOKEN: 'key',
  ...more,
});
const hub = { host: 'tabrika.example.com' };

describe('the hub to deploy', () => {
  it('is none in a copy of the repository that names none, or holds no key', () => {
    assert.ok('skip' in hubOf({}));
    assert.ok('skip' in hubOf(env({ HUB_HOST: '' })));
    assert.ok('skip' in hubOf(env({ CLOUDFLARE_API_TOKEN: '' })));
  });

  it('is the one the environment names, with its sign-in when both settings are there', () => {
    assert.deepEqual(hubOf(env()), { hub });
    assert.deepEqual(hubOf(env({ ACCESS_TEAM: '', ACCESS_AUD: ' ' })), { hub });
    assert.deepEqual(hubOf(env({ ACCESS_TEAM: TEAM, ACCESS_AUD: AUD })), { hub: { ...hub, team: TEAM, aud: AUD } });
  });

  it('may have any name a browser opens, in another script too', () => {
    for (const host of ['a.io', 'xn--bcher-kva.example', 'hub.xn--p1ai', 'my-hub.example.com'])
      assert.ok('hub' in hubOf(env({ HUB_HOST: host })), host);
    assert.deepEqual(hubOf(env({ HUB_HOST: 'Tabrika.Example.com' })), { hub });
  });

  it('is refused with a setting that is not one, or half a sign-in', () => {
    for (const wrong of [
      { HUB_HOST: 'https://tabrika.example.com' },
      { HUB_HOST: '--config.example.com' },
      { HUB_HOST: 'example' },
      { HUB_HOST: '192.168.1.10' },
      { CLOUDFLARE_ACCOUNT_ID: 'mine' },
      { ACCESS_TEAM: TEAM },
      { ACCESS_AUD: AUD },
      { ACCESS_TEAM: `https://${TEAM}`, ACCESS_AUD: AUD },
      { ACCESS_TEAM: TEAM, ACCESS_AUD: 'x'.repeat(64) },
    ])
      assert.ok('problem' in hubOf(env(wrong)), JSON.stringify(wrong));
  });
});

describe('the mark of a version', () => {
  it('changes with the code and with the sign-in, and fits a tag', () => {
    const marks = [
      markOf(hub, ['a', 'b', 'c']),
      markOf(hub, ['a', 'b', 'd']),
      markOf({ ...hub, team: TEAM, aud: AUD }, ['a', 'b', 'c']),
    ];
    assert.equal(new Set(marks).size, 3);
    assert.equal(markOf(hub, ['a', 'b', 'c']), marks[0]);
    for (const mark of marks) assert.match(mark, /^hub-[0-9a-f]{20}$/);
  });
});

describe('what is live', () => {
  const versions = [{ id: 'v1', annotations: { 'workers/tag': 'hub-1' } }, { id: 'v2' }];
  const serving = (...of: [string, number][]) => ({
    versions: of.map(([version_id, percentage]) => ({ version_id, percentage })),
  });

  it('is the one version everyone gets, with its mark when it has one', () => {
    assert.deepEqual(liveOf(serving(['v1', 100]), versions), { id: 'v1', mark: 'hub-1' });
    assert.deepEqual(liveOf(serving(['v2', 100]), versions), { id: 'v2' });
    assert.deepEqual(liveOf(serving(['v9', 100]), undefined), { id: 'v9' });
  });

  it('is not known while two versions share the visitors, or with no answer', () => {
    assert.equal(liveOf(serving(['v1', 50], ['v2', 50]), versions), undefined);
    assert.equal(liveOf(undefined, versions), undefined);
    assert.equal(liveOf({}, versions), undefined);
  });
});

describe('a deploy', () => {
  interface World {
    /** The live version's mark before the run. */
    mark?: string;
    /** From which run of the hub's test on it passes; never at 0. */
    passes?: number;
    /** How wrangler's deploy ends: well, before it put the version live, or after. */
    deploys?: 'well' | 'not' | 'live, then fails';
    /** What the address answers with: the live version, once so many reads of it passed; or something else for good. */
    late?: number;
    address?: 'no hub' | 'another hub' | 'errors' | 'an error at the end';
    /** Whether Cloudflare names one live version (`before`: until the deploy), and takes the one before back. */
    known?: boolean | 'before';
    takesBack?: boolean;
  }
  function rig(world: World = {}) {
    const { passes = 1, deploys = 'well', late = 0, address, known = true, takesBack = true } = world;
    let live: { id: string; mark: string | undefined } = { id: 'v1', mark: world.mark };
    let shown = live;
    const ran: string[] = [];
    const said: string[] = [];
    const count = { tested: 0, waited: 0, asked: 0 };
    return {
      ran,
      said,
      count,
      live: () => live.id,
      steps: {
        wrangler(args: string[]) {
          const [command] = args;
          if (command === 'deployments')
            return {
              ok: known === 'before' ? ran.length === 0 : known,
              out: JSON.stringify({ versions: [{ version_id: live.id, percentage: 100 }] }),
            };
          if (command === 'versions')
            return { ok: true, out: JSON.stringify([{ id: live.id, annotations: { 'workers/tag': live.mark } }]) };
          ran.push(args.join(' '));
          if (command === 'deploy' && deploys !== 'not') live = { id: 'v2', mark: args[args.indexOf('--tag') + 1] };
          if (command === 'rollback' && takesBack) live = { id: args[1] ?? '', mark: world.mark };
          count.asked = 0;
          return { ok: command === 'deploy' ? deploys === 'well' : takesBack, out: '' };
        },
        isHub: async () => address !== 'no hub',
        async answers() {
          count.asked += 1;
          if (address === 'errors') return { status: 500 };
          if (address === 'an error at the end') return { status: count.asked < 13 ? 200 : 502 };
          if (address === 'another hub') return { status: 200 };
          if (count.asked > late) shown = live;
          return shown.mark === undefined ? { status: 404 } : { status: 200, mark: shown.mark };
        },
        works() {
          count.tested += 1;
          return passes > 0 && count.tested >= passes;
        },
        async wait(ms: number) {
          count.waited += ms;
        },
        say: (line: string) => said.push(line),
      },
    };
  }
  const run = async (world: World = {}, mark = 'hub-2') => {
    const it = rig(world);
    return { ...it, ok: await deployHub(hub, mark, '1.2.3', it.steps) };
  };
  const DEPLOY = 'deploy --tag hub-2 --message Tabrika 1.2.3 --var HUB_BUILD:hub-2';

  it('leaves a version that is live already, and still tests it', async () => {
    const { ok, ran, count } = await run({ mark: 'hub-2' });
    assert.equal(ok, true);
    assert.deepEqual(ran, []);
    assert.equal(count.tested, 1);
  });

  it('is red again for a version that stayed live though it fails', async () => {
    const { ok, ran, said } = await run({ mark: 'hub-2', passes: 0 });
    assert.equal(ok, false);
    assert.deepEqual(ran, [], 'which version was good before is not known: nothing is changed');
    assert.match(said.at(-1) ?? '', /^::error::.*nothing was changed$/);
  });

  it('puts another version live, then tests it', async () => {
    const { ok, ran, count } = await run({ mark: 'hub-1' });
    assert.equal(ok, true);
    assert.deepEqual(ran, [DEPLOY]);
    assert.deepEqual([count.tested, count.waited], [1, 0]);
  });

  it('waits until the address answers with it, and never tests the one before in its place', async () => {
    const { ok, count } = await run({ mark: 'hub-1', late: 3 });
    assert.equal(ok, true);
    assert.deepEqual([count.tested, count.waited], [1, 15_000]);
  });

  it('tests a second time, a minute later, before it gives up', async () => {
    const { ok, ran, count } = await run({ passes: 2 });
    assert.equal(ok, true);
    assert.deepEqual([count.tested, count.waited], [2, 61_000]);
    assert.deepEqual(ran, [DEPLOY]);
  });

  it('puts the version before back when the new one fails twice, and fails', async () => {
    const { ok, ran, said, count, live } = await run({ mark: 'hub-1', passes: 0 });
    assert.equal(ok, false);
    assert.equal(count.tested, 2);
    assert.equal(ran.at(-1), 'rollback v1 --message Tabrika 1.2.3 failed its test --yes');
    assert.equal(live(), 'v1');
    assert.match(said.at(-1) ?? '', /^::error::.*\(v1\) is back$/);
  });

  it('puts it back when the new one goes on answering with errors, and not for one on the way', async () => {
    const broken = await run({ address: 'errors' });
    assert.deepEqual([broken.ok, broken.count.tested, broken.live()], [false, 0, 'v1']);
    const once = await run({ address: 'an error at the end' });
    assert.deepEqual([once.ok, once.ran], [false, [DEPLOY]]);
  });

  it('says so when Cloudflare does not take the version before back', async () => {
    const { ok, said } = await run({ passes: 0, takesBack: false });
    assert.equal(ok, false);
    assert.match(said.at(-1) ?? '', /could not be put back: the hub is broken now$/);
  });

  it('puts nothing back when the address leads to another hub', async () => {
    const { ok, ran, count, said } = await run({ address: 'another hub' });
    assert.equal(ok, false);
    assert.deepEqual(ran, [DEPLOY]);
    assert.equal(count.tested, 0);
    assert.match(said.at(-1) ?? '', /is it this Worker's address\?/);
  });

  it('deploys nothing when no hub answers at the address, or Cloudflare names no live version', async () => {
    for (const world of [{ address: 'no hub' }, { known: false }] as const) {
      const { ok, ran } = await run(world);
      assert.equal(ok, false);
      assert.deepEqual(ran, []);
    }
  });

  it('fails, and tests nothing, when wrangler refuses', async () => {
    const { ok, ran, count } = await run({ deploys: 'not' });
    assert.equal(ok, false);
    assert.deepEqual([ran.length, count.tested], [1, 0]);
  });

  it('tests a version that went live though wrangler failed after it, and puts the one before back', async () => {
    const good = await run({ deploys: 'live, then fails' });
    assert.deepEqual([good.ok, good.count.tested], [true, 1]);
    const bad = await run({ deploys: 'live, then fails', passes: 0 });
    assert.deepEqual([bad.ok, bad.live()], [false, 'v1']);
    const unsaid = await run({ deploys: 'live, then fails', passes: 0, known: 'before' });
    assert.deepEqual([unsaid.ok, unsaid.live()], [false, 'v1'], 'Cloudflare says nothing then: the address does');
  });

  it('gives the Worker its mark and its sign-in, and never the address, which stays as it is', () => {
    const args = deployArgs({ ...hub, team: TEAM, aud: AUD }, 'hub-2', '1.2.3');
    assert.deepEqual(args.slice(7), ['--var', `ACCESS_TEAM:${TEAM}`, '--var', `ACCESS_AUD:${AUD}`]);
    assert.ok(!args.some((arg) => arg.includes(hub.host)));
  });
});
