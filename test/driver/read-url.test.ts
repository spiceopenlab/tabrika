// An address read without a tab (src/driver/read-url.ts), with no browser and no network: what is asked for, how far it
// is followed, how much is taken, and where its HTML goes. What a page hears of it is in e2e-files.test.ts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import { linkedTo, markdownNodes, readUrl } from '../../src/driver/read-url.ts';
import type { Output } from '../../src/driver/types.ts';
import { callOf, OWN_WORLD, sessionOf } from './fake-tab.ts';

describe('read of an address', () => {
  /** A site of these addresses: a type and a text each; any other is not found. */
  const site = (pages: Record<string, [string, string]>) => {
    const asked: string[] = [];
    const fetching = async (url: string) => {
      asked.push(url);
      const [type, body] = pages[url] ?? [];
      return new Response(body ?? 'none', {
        status: body === undefined ? 404 : 200,
        headers: { 'content-type': type ?? 'text/plain' },
      });
    };
    return { asked, fetching };
  };
  const read = (pages: Record<string, [string, string]>, url: string, flags: Record<string, string | true> = {}) =>
    readUrl(callOf([url], flags), url, async () => assert.fail('no tab is asked for'), site(pages).fetching);

  it('gives the markdown a site has: as asked, beside the page, or where its list says', async () => {
    const html: [string, string] = ['text/html', '<p>x</p>'];
    const md: [string, string] = ['text/markdown', '# Guide\n\nText\n'];
    const texts: Output[] = [
      await read({ 'https://a.test/guide': md }, 'a.test/guide'),
      await read({ 'https://a.test/guide': html, 'https://a.test/guide.md': md }, 'a.test/guide'),
      await read(
        {
          'https://a.test/docs/guide': html,
          'https://a.test/llms.txt': ['text/plain', '- [Guide](/docs/guide/index.md)'],
          'https://a.test/docs/guide/index.md': md,
        },
        'a.test/docs/guide',
      ),
    ];
    for (const { stdout } of texts) assert.equal(stdout, '# Guide\n\nText\n');
    assert.equal(
      linkedTo('[x](https://b.test/guide.md)', 'https://a.test/llms.txt', 'https://a.test/guide'),
      undefined,
    );
  });

  it('gives its outline, the sections with a word, its list for agents, or its text as it came', async () => {
    const pages: Record<string, [string, string]> = {
      'https://a.test/x/g.md': ['text/markdown', '# One\n\nfirst\n\n## Two\n\nsecond\n\n```\n# code\n```\n'],
      'https://a.test/llms.txt': ['text/plain', '# A\n'],
    };
    const { stdout } = await read(pages, 'https://a.test/x/g.md', { '--outline': true });
    assert.equal(stdout, '# Outline\n\nSource: https://a.test/x/g.md\n\n- One\n  - Two\n');
    assert.match((await read(pages, 'https://a.test/x/g.md', { '--filter': 'second' })).stdout, /^## Two\n\nsecond/);
    assert.equal((await read(pages, 'https://a.test/x/g', { '--llms': 'index' })).stdout, '# A\n');
    await assert.rejects(
      read(pages, 'https://a.test/x', { '--llms': 'full' }),
      /^Error: llms-full\.txt failed with HTTP 404$/,
    );
    await assert.rejects(read(pages, 'https://a.test/none'), /^Error: Read failed with HTTP 404$/);
    await assert.rejects(read(pages, 'file:///etc/hosts'), /takes a web address/);
    await assert.rejects(
      read(pages, 'https://a.test/llms.txt', { '--require-md': true }),
      /^Error: Expected text\/markdown, got text\/plain$/,
    );
  });

  it('gives the page it has when its site does not answer about its markdown', async () => {
    const stalled =
      (body: string, type = 'text/html') =>
      async (url: string, { signal }: RequestInit) =>
        url === 'https://a.test/x/page' && body !== ''
          ? new Response(body, { headers: { 'content-type': type } })
          : new Promise<Response>((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(signal.reason));
            });
    const run = (body: string, flags: Record<string, string | true> = {}) => {
      const { session, tab } = sessionOf((method) =>
        method === 'Runtime.evaluate' ? { result: { value: ['body', ['p', 'Here']] } } : undefined,
      );
      assert.ok(session);
      return readUrl(
        callOf([], { '--timeout': '60', ...flags }),
        'https://a.test/x/page',
        async () => tab,
        stalled(body),
      );
    };
    assert.equal((await run('<p>Here</p>')).stdout, 'Here\n');
    // what was asked for itself is another matter
    for (const [body, flags] of [
      ['', {}],
      ['<p>Here</p>', { '--require-md': true }],
      ['<p>Here</p>', { '--llms': 'index' }],
    ] as const) {
      await assert.rejects(run(body, flags), /^Error: Read request failed: .* took too long to answer$/);
    }
  });

  it('reads the characters the site says it writes in', async () => {
    const said = async (type: string, bytes: number[]) =>
      (
        await readUrl(
          callOf([]),
          'https://a.test/t.txt',
          async () => assert.fail('no tab is asked for'),
          async () => new Response(Uint8Array.from(bytes), { headers: { 'content-type': type } }),
        )
      ).stdout;
    assert.equal(await said('text/plain; charset=ISO-8859-1', [0x63, 0x61, 0x66, 0xe9]), 'café\n');
    assert.equal(await said('text/plain;charset="shift_jis"', [0x93, 0xfa]), '日\n');
    assert.equal(await said('text/plain; charset=none-such', [0xc3, 0xa9]), 'é\n');
    assert.equal(await said('text/plain', [0xc3, 0xa9]), 'é\n');
  });

  it('follows a redirect itself, to a web address only, and not for ever', async () => {
    const moves: Record<string, string> = {
      'https://a.test/old': '/new',
      'https://a.test/local': 'file:///etc/hosts',
      'https://a.test/mail': 'mailto:a@a.test',
      'https://a.test/round': '/round',
    };
    const asked: [string, unknown][] = [];
    const fetching = async (url: string, init: RequestInit) => {
      asked.push([url, init.redirect]);
      const location = moves[url];
      return location === undefined
        ? new Response('# New\n', { headers: { 'content-type': 'text/markdown' } })
        : new Response(null, { status: 302, headers: { location } });
    };
    const from = (path: string) => readUrl(callOf([]), `https://a.test${path}`, async () => assert.fail(), fetching);
    const { stdout, data } = await from('/old');
    assert.deepEqual([stdout, (data as { finalUrl: string }).finalUrl], ['# New\n', 'https://a.test/new']);
    assert.deepEqual(asked, [
      ['https://a.test/old', 'manual'],
      ['https://a.test/new', 'manual'],
    ]);
    await assert.rejects(from('/local'), /^Error: read takes a web address, not file:\/\/\/etc\/hosts$/);
    await assert.rejects(from('/mail'), /^Error: read takes a web address, not mailto:/);
    await assert.rejects(from('/round'), /redirects too many times$/);
  });

  it('is sent by a public site to no address of this computer or its network', async () => {
    const asked: string[] = [];
    let to = '';
    const fetching = async (url: string) => {
      asked.push(url);
      return url === to || !url.includes('/go')
        ? new Response('# Private\n', { headers: { 'content-type': 'text/markdown' } })
        : new Response(null, { status: 302, headers: { location: to } });
    };
    const read = (address: string) => readUrl(callOf([]), address, async () => assert.fail(), fetching);
    const local = [
      '127.0.0.1:9339',
      'localhost',
      '10.0.0.8',
      '192.168.1.1',
      '169.254.169.254',
      '[::1]',
      'router',
      'nas.local',
    ];
    for (const host of local) {
      to = `http://${host}/admin`;
      await assert.rejects(read('https://a.test/go'), /an address of this computer or its network$/, host);
      assert.ok(!asked.includes(to), host);
      // what the agent names itself it reads, and one such address may send it to another
      assert.equal((await read(to)).stdout, '# Private\n', host);
      assert.equal((await read('http://127.0.0.1/go')).stdout, '# Private\n', host);
      asked.length = 0;
    }
    to = 'https://b.test/page';
    assert.equal((await read('https://a.test/go')).stdout, '# Private\n');
  });

  it('is quick, however a site spreads its spaces', async () => {
    const spaces = ' '.repeat(300_000);
    const texts = [
      `x${spaces}x`,
      `# x${spaces}x`,
      `# ${`#${' '.repeat(500)}`.repeat(600)}x`,
      `# x${`${spaces}#`.repeat(3)}x`,
      `${'\t'.repeat(300_000)}x`,
      `](${spaces})`.repeat(3),
    ];
    for (const [at, body] of texts.entries()) {
      for (const flags of [{}, { '--outline': true }, { '--filter': 'nothing' }] as Record<string, true | string>[]) {
        const began = performance.now();
        await read({ 'https://a.test/x.md': ['text/markdown', body] }, 'a.test/x.md', flags);
        const took = performance.now() - began;
        assert.ok(took < 1000, `text ${at} ${Object.keys(flags)}: ${took} ms`);
      }
    }
  });

  it('takes the headings a page writes', () => {
    const heads = [
      '# One',
      '## Two ##',
      '###### Six',
      '####### seven',
      '#none',
      '#',
      '# ',
      '#\tTab # ',
      '# C#',
      '  # in',
    ];
    assert.deepEqual(markdownNodes(heads.join('\n')), [
      'body',
      ['h1', 'One'],
      ['h2', 'Two'],
      ['h6', 'Six'],
      ['p', '####### seven\n#none\n#'],
      ['h1', ''],
      ['h1', 'Tab'],
      ['h1', 'C'],
      ['p', '  # in'],
    ]);
  });

  it('stops at 20 MB, whatever the site says of the length', async () => {
    let given = 0;
    let stopped = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        given++;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
      },
      cancel() {
        stopped = true;
      },
    });
    const fetching = async () =>
      new Response(body, { headers: { 'content-type': 'text/plain', 'content-length': '5' } });
    await assert.rejects(
      readUrl(callOf([]), 'https://a.test/', async () => assert.fail(), fetching),
      /^Error: https:\/\/a\.test\/ is over 20 MB: too long to read$/,
    );
    assert.ok(stopped && given < 25, `${given} MB were taken`);
  });

  it('prints a text with nothing in it that would act', async () => {
    const pages: Record<string, [string, string]> = {
      'https://a.test/a.txt': ['text/plain', 'one\r\n\ttwo\u001b]0;x\u0007\u202e\n'],
      'https://a.test/b.html': ['text/html', '<p>\u001b[2J</p>\n'],
    };
    assert.equal((await read(pages, 'https://a.test/a.txt')).stdout, 'one\n\ttwo]0;x\n');
    assert.equal((await read(pages, 'https://a.test/b.html', { '--raw': true })).stdout, '<p>[2J</p>\n');
  });
});

describe('HTML read of an address', () => {
  const html = `<p>${'é"\\'.repeat(60_000)}</p>`;
  /** Reads it with a page whose own world is never asked, and whose apart one answers `apart`. */
  const reading = (apart: (expression: string) => unknown) => {
    const given = sessionOf((method, params) => {
      assert.notEqual(method, 'evaluate', "the page's own scripts could read it there");
      if (method !== 'Runtime.evaluate') return undefined;
      assert.equal(params.contextId, OWN_WORLD);
      return { result: { value: apart(String(params.expression)) } };
    });
    const fetching = async (url: string) =>
      url.endsWith('/page/')
        ? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        : new Response(null, { status: 404 });
    return { ...given, read: () => readUrl(callOf([]), 'https://a.test/page/', async () => given.tab, fetching) };
  };

  it("is taken apart where the page's scripts cannot reach, in pieces a message can hold", async () => {
    const world: { tabrikaHtml?: string[] } = {};
    const { read, sent } = reading((expression) => {
      if (expression.includes('DOMParser')) return ['body', ['p', String(world.tabrikaHtml?.join('').length)]];
      runInNewContext(expression, { globalThis: world });
      return undefined;
    });
    assert.equal((await read()).stdout, `${html.length}\n`);
    const pieces = sent.filter(({ params }) => String(params.expression).includes('.push('));
    assert.ok(pieces.length > 1);
    for (const { params } of pieces) assert.ok(Buffer.byteLength(JSON.stringify(params)) < 1_000_000);
  });

  it('is refused where the rules of the site would hand it to the page', async () => {
    const { read } = reading((expression) => (expression.includes('DOMParser') ? null : undefined));
    await assert.rejects(read(), /^Error: The current page's rules let no script take HTML apart: /);
  });
});
