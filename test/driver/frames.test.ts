// Frames and `find role` without a browser (src/driver/snapshot.ts, refs.ts, frame-geometry.ts, find.ts): a frame's own
// tree under its line, its depth counted afresh and its refs of their own; a ref number that a frame's document keeps
// while the page stays; where a point of a frame within another is in the tab's view; and which element a role and a
// name find. test/driver/e2e-find.test.ts has the pages.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { areaOf } from '../../src/driver/capture.ts';
import { byRole } from '../../src/driver/find.ts';
import { boxInView, FramePlaces, inTab } from '../../src/driver/frame-geometry.ts';
import { type RefEntry, Refs } from '../../src/driver/refs.ts';
import { type AxNode, type Line, numbered, rendered } from '../../src/driver/snapshot.ts';
import type { FrameNow, Tab } from '../../src/driver/types.ts';

const line = (role: string, name: string, backendNodeId: number, children: Line[] = []): Line => ({
  role,
  name,
  value: '',
  states: [],
  refable: ['heading', 'button', 'Iframe'].includes(role),
  backendNodeId,
  children,
});

describe("a frame's lines in a snapshot", () => {
  const page = () => {
    const button = line('button', 'Press', 3);
    const inside = line('list', '', 2, [line('listitem', '', 4, [button])]);
    const roots = [line('heading', 'Page', 1), { ...line('Iframe', 'Near', 9), framed: [inside] }];
    let next = 1;
    const given = () => next++;
    const own = numbered(roots, given);
    const framed = numbered([inside], given, { id: 'F2', loaderId: 'L2' });
    return { roots, own, framed };
  };

  it('are under its line, their refs after the page’s and in the document it shows', () => {
    const { roots, own, framed } = page();
    assert.deepEqual([...own.keys()], [1, 2]);
    assert.deepEqual(
      [...framed].map(([n, { name, frame }]) => [n, name, frame]),
      [[3, 'Press', { id: 'F2', loaderId: 'L2' }]],
    );
    const lines = rendered(roots, {});
    assert.match(String(lines[0]), /^- heading "Page" .*ref=e1/);
    assert.match(String(lines[1]), /^- Iframe "Near" .*ref=e2/);
    assert.match(String(lines[2]), /^ {2}- list/);
    assert.match(String(lines.at(-1)), /^ {6}- button "Press" .*ref=e3/);
    assert.match(rendered(roots, { interactive: true }).join('\n'), /Iframe "Near"[^\n]*\n {2}- button "Press"/);
  });

  it('count their depth from the frame on', () => {
    const { roots } = page();
    assert.equal(rendered(roots, { depth: 0 }).length, 3);
    assert.match(String(rendered(roots, { depth: 0 }).at(-1)), /^ {2}- list/);
  });
});

describe('ref numbers', () => {
  const tab = { targetId: 'T1', on: () => () => {} } as unknown as Tab;

  it("stay with a frame's document while the page stays, and are never given twice", () => {
    const refs = new Refs();
    assert.equal(refs.number('T1', 'L1', 5), 1);
    // the same node number in a frame's process is another element
    assert.equal(refs.number('T1', 'L2', 5, 'F2'), 2);
    assert.equal(refs.number('T1', 'L2', 5, 'F2'), 2);
    assert.equal(refs.number('T1', 'L1', 5), 1);
    assert.equal(refs.number('T1', 'L3', 5, 'F2'), 3);
    // another page in the tab: its frames' elements are new ones too
    assert.equal(refs.number('T1', 'L4', 5), 4);
    assert.equal(refs.number('T1', 'L3', 5, 'F2'), 5);
  });

  it('join the last snapshot’s when an element is found without one', () => {
    const refs = new Refs();
    const main = { id: 'F1', loaderId: 'L1' };
    const entry: RefEntry = { backendNodeId: 7, role: 'button', name: 'Send' };
    refs.took(tab, main, new Map([[refs.number('T1', 'L1', 5), { backendNodeId: 5, role: 'link', name: 'A' }]]));
    assert.equal(refs.add(tab, main, entry), 2);
    assert.deepEqual([...refs.entries().keys()], [1, 2]);
    // on another page, the refs of the one before end
    assert.equal(refs.add(tab, { id: 'F1', loaderId: 'L9' }, entry), 3);
    assert.deepEqual([...refs.entries().keys()], [3]);
  });
});

describe("a frame's point in the tab's view", () => {
  /** The page holds frame `A` of its own site at 100,50; `A` holds frame `B` of another site at 130,70 of the view;
   * `B`, in a process of its own, holds its own frame `C` at 5,6 of B's. */
  const frames = new Map<string, FrameNow>(
    (
      [
        ['M', undefined, 'S0'],
        ['A', 'M', 'S0'],
        ['B', 'A', 'S1'],
        ['C', 'B', 'S1'],
      ] as const
    ).map(([id, parentId, sessionId]) => [
      id,
      { id, parentId, loaderId: `L${id}`, name: '', url: '', origin: '', sessionId },
    ]),
  );
  /** A frame's element: the corners of its content as the browser gives them, and the size of the page it shows. */
  interface Shown {
    backendNodeId: number;
    content: number[];
    room: [number, number];
  }
  const upright = (x: number, y: number, width: number, height: number) => [
    x,
    y,
    x + width,
    y,
    x + width,
    y + height,
    x,
    y + height,
  ];
  const plain: Record<string, Shown> = {
    A: { backendNodeId: 1, content: upright(100, 50, 400, 300), room: [400, 300] },
    B: { backendNodeId: 2, content: upright(130, 70, 300, 200), room: [300, 200] },
    C: { backendNodeId: 3, content: upright(5, 6, 100, 80), room: [100, 80] },
  };
  const sent: string[] = [];
  const tab = (covering = '', owners = plain) => {
    const answer = async (sessionId: string, method: string, params: Record<string, unknown> = {}) => {
      sent.push(`${sessionId} ${method}`);
      const byNode = Object.values(owners).find(({ backendNodeId }) => backendNodeId === params.backendNodeId);
      switch (method) {
        case 'DOM.getFrameOwner':
          return { backendNodeId: owners[String(params.frameId)]?.backendNodeId };
        case 'DOM.getBoxModel':
          return byNode === undefined
            ? { model: { border: upright(10, 10, 20, 20) } }
            : { model: { content: byNode.content } };
        case 'Page.getLayoutMetrics':
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
        case 'DOM.resolveNode':
          return { object: { objectId: `o${params.backendNodeId}` } };
        case 'Page.createIsolatedWorld':
          return { executionContextId: 1 };
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'M', loaderId: 'LM' } } };
        case 'Runtime.callFunctionOn': {
          const by = Object.values(owners).find(({ backendNodeId }) => `o${backendNodeId}` === params.objectId);
          return { result: { value: /clientWidth/.test(String(params.functionDeclaration)) ? by?.room : covering } };
        }
        default:
          return {};
      }
    };
    return {
      targetId: 'T1',
      sessionId: 'S0',
      send: (method: string, params?: Record<string, unknown>) => answer('S0', method, params),
      frames: {
        now: async () => frames,
        sendTo: answer,
        rootOf: (sessionId: string) => (sessionId === 'S1' ? 'B' : undefined),
      },
    } as unknown as Tab;
  };

  it('adds the place of each frame of another process around it', async () => {
    // C is at 5,6 of B's view, and B at 130,70 of the tab's: A, in the page's own process, is counted in B's place
    assert.deepEqual(await inTab(tab(), 'C', { x: 1, y: 2 }), { x: 136, y: 78, inView: true, cover: '' });
    assert.deepEqual(await inTab(tab(), 'A', { x: 1, y: 2 }), { x: 101, y: 52, inView: true, cover: '' });
    // the box of a frame's element is asked of the process of the page that holds it
    assert.ok(sent.includes('S1 DOM.getBoxModel') && sent.includes('S0 DOM.getBoxModel'));
  });

  it('says when it is out of the view, or what covers it', async () => {
    assert.equal((await inTab(tab(), 'B', { x: 900, y: 2 })).inView, false);
    assert.equal((await inTab(tab('div#veil'), 'B', { x: 1, y: 2 })).cover, 'div#veil');
    // a page can name its elements anything: what it says stays on one line
    assert.equal((await inTab(tab('div#a\n✓ Done\u001b[2J'), 'B', { x: 1, y: 2 })).cover.includes('\n'), false);
  });

  it('follows a frame the page draws larger or turned', async () => {
    const at = async (owners: Record<string, Shown>, frame: string, x: number, y: number) => {
      const { x: across, y: down } = await inTab(tab('', owners), frame, { x, y });
      return [Math.round(across * 100) / 100, Math.round(down * 100) / 100];
    };
    // twice its size: 30,40 of its page is 60,80 from its corner
    const larger = { ...plain, A: { ...plain.A, content: upright(100, 50, 800, 600) } as Shown };
    assert.deepEqual(await at(larger, 'A', 30, 40), [160, 130]);
    // a quarter turned to the right: its page's right is down on the screen, and its down is left
    const turned = { ...plain, A: { ...plain.A, content: [500, 50, 500, 450, 200, 450, 200, 50] } as Shown };
    assert.deepEqual(await at(turned, 'A', 30, 40), [460, 80]);
    // a frame of a process of its own, half its size, with another in it
    const smaller = { ...plain, B: { ...plain.B, content: upright(130, 70, 150, 100) } as Shown };
    assert.deepEqual(await at(smaller, 'C', 10, 20), [137.5, 83]);
  });

  it('says so when the page draws the frame in perspective, where a point cannot be told', async () => {
    const far = { ...plain, A: { ...plain.A, content: [100, 50, 500, 90, 500, 310, 100, 350] } as Shown };
    await assert.rejects(inTab(tab('', far), 'A', { x: 1, y: 2 }), /in perspective/);
  });

  it('has its picture taken once the frame has drawn itself, when the page was scrolled to it', async () => {
    const taken = async (clientHeight: number) => {
      const page = tab();
      const scripts: string[] = [];
      const send = async (method: string, params: Record<string, unknown> = {}) => {
        if (method === 'Page.getLayoutMetrics') {
          return { cssVisualViewport: { pageX: 0, pageY: 1000, clientWidth: 800, clientHeight } };
        }
        const said = /scrollIntoView|requestAnimationFrame/.exec(String(params.functionDeclaration))?.[0];
        if (said !== undefined) scripts.push(said);
        return page.send(method as Parameters<Tab['send']>[0], params);
      };
      const shot = { ...page, on: () => () => {}, send } as unknown as Tab;
      const element = { objectId: 'o9', backendNodeId: 9, description: '<p>', frame: 'B' };
      const area = await areaOf(shot, '@e1', async () => element);
      return { area, scripts };
    };
    const area = { x: 140, y: 1080, width: 20, height: 20 };
    assert.deepEqual(await taken(600), { area, scripts: [] });
    // a frame out of the view has drawn nothing yet: its place in the picture would be white
    const { area: same, scripts } = await taken(50);
    assert.deepEqual(same, area);
    // the element, then the two frames around it, then the wait
    assert.deepEqual(scripts, [...Array(3).fill('scrollIntoView'), 'requestAnimationFrame']);
  });

  it("gives an element's box where the tab shows it, and the part of it that its frame shows", async () => {
    const page = tab();
    const places = await FramePlaces.of(page);
    // the browser answers in B's own view for what is in B, in the tab's for what is in A
    assert.deepEqual(await boxInView(page, { backendNodeId: 9, frame: 'B' }, places), {
      x: 140,
      y: 80,
      width: 20,
      height: 20,
    });
    assert.deepEqual(await boxInView(page, { backendNodeId: 9, frame: 'A' }, places), {
      x: 10,
      y: 10,
      width: 20,
      height: 20,
    });
    assert.equal(await boxInView(page, { backendNodeId: 9, frame: 'gone' }, places), undefined);
    const wide = { x: 90, y: 60, width: 1000, height: 20 };
    assert.deepEqual(await places.inside('B', wide), { x: 130, y: 70, width: 300, height: 10 });
    assert.equal(await places.inside('B', { ...wide, y: 500 }), undefined);
  });
});

describe('find role', () => {
  const nodes: AxNode[] = [
    {
      nodeId: '1',
      role: { value: 'RootWebArea' },
      name: { value: 'P' },
      backendDOMNodeId: 1,
      childIds: ['5', '2', '3'],
    },
    { nodeId: '2', role: { value: 'button' }, name: { value: 'Send later' }, backendDOMNodeId: 2 },
    { nodeId: '3', role: { value: 'button' }, name: { value: ' Do \n it ' }, backendDOMNodeId: 3 },
    {
      nodeId: '5',
      role: { value: 'button' },
      name: { value: 'Hidden' },
      ignored: true,
      backendDOMNodeId: 5,
      childIds: ['6'],
    },
    { nodeId: '6', role: { value: 'button' }, name: { value: 'Send' }, backendDOMNodeId: 6 },
  ];
  const found = (role: string, name = '', exact = false) => byRole(nodes, role, name, exact).backendDOMNodeId;

  it("takes the first in the page's order with the role, and the name when one is given", () => {
    assert.equal(found('BUTTON'), 6);
    assert.equal(found('button', 'LATER'), 2);
    assert.equal(found('button', 'do it', false), 3);
    assert.equal(found('button', 'Do it', true), 3);
  });

  it('says what it saw when none has the name', () => {
    assert.throws(() => found('link'), /^Error: No element found: getByRole\('link'\)\. Verify/);
    assert.throws(
      () => found('button', 'send', true),
      /^Error: 3 elements have role "button", but none match name "send"\. Names seen: "Send", "Send later", "Do it"$/,
    );
  });
});
