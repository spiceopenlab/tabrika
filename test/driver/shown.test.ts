// What the driver does where the browser draws a page late, or draws it at another size than the page's own: a computer
// with no graphics card, a tab in the background. The browser is made up here; test/driver/e2e-around.test.ts and
// e2e-person.test.ts have the pages, and CI's machines draw as late as that.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Message } from '../../src/driver/attached-tab.ts';
import { capture } from '../../src/driver/capture.ts';
import { Look } from '../../src/driver/emulation.ts';
import { arrives } from '../../src/driver/input.ts';
import { decodePng, encodePng } from '../../src/driver/png.ts';
import type { Session } from '../../src/driver/types.ts';
import { sessionOf } from './fake-tab.ts';

describe('a page the browser draws late', () => {
  /** A frame that hears the pointer 60 pixels too low until the browser drew the page again, at the nth move. */
  const frame = (drawnAt: number, { quiet = false, over = false } = {}) => {
    let moves = 0;
    let heard: { x: number; y: number } | null = null;
    const made = sessionOf((method, params) => {
      if (method === 'Input.dispatchMouseEvent') {
        moves++;
        over = Number(params.y) >= 0 && moves >= drawnAt;
        if (!quiet) heard = { x: Number(params.x) - 10, y: Number(params.y) - (over ? 300 : 240) };
        return {};
      }
      const script = String(params.functionDeclaration ?? '');
      if (script.includes('elementFromPoint')) return { result: { value: { x: 90, y: 20 } } };
      if (script.includes('pointerHeard')) return { result: { value: { heard, over } } };
      return { result: {} };
    });
    return { ...made, moved: () => moves };
  };
  const at = { box: [], x: 100, y: 320, inView: true, at: 'self', cover: '' };

  it('has a click wait until the frame hears the pointer where the element is', async () => {
    const { tab, sent, moved } = frame(4);
    await arrives(tab, 'o1', at, '@e1');
    assert.ok(moved() >= 4);
    const last = sent.filter(({ method }) => method === 'Input.dispatchMouseEvent').at(-1);
    assert.deepEqual([last?.params.x, last?.params.y], [100, 320]);
  });

  it('goes by the browser alone where the frame hears nothing, and not by where the pointer was before', async () => {
    const { tab, moved } = frame(4, { quiet: true, over: true });
    await arrives(tab, 'o1', at, '@e1');
    assert.ok(moved() >= 4);
  });

  it('refuses the click when it never does', async () => {
    const { tab, sent } = frame(Number.POSITIVE_INFINITY);
    await assert.rejects(
      arrives(tab, 'o1', at, '@e1'),
      /^Error: Element '@e1' is in a frame that the browser does not/,
    );
    assert.ok(sent.every(({ params }) => params.type !== 'mousePressed'));
  });

  it('cuts the picture of an element out of one of the view, and never has the page made as small', async () => {
    const [width, height] = [40, 30];
    const pixels = new Uint8Array(width * height * 4).map((_, n) => (n % 4 === 3 ? 255 : (n >> 2) % 251));
    const view = { pageX: 0, pageY: 100, clientWidth: 20, clientHeight: 15, scale: 1 };
    const { tab, sent } = sessionOf((method) =>
      method === 'Page.getLayoutMetrics'
        ? { cssVisualViewport: view }
        : method === 'evaluate'
          ? 2
          : method === 'Page.captureScreenshot'
            ? { data: encodePng({ width, height, pixels }).toString('base64') }
            : undefined,
    );
    const part = decodePng(await capture(tab, 'png', undefined, { x: 5, y: 104, width: 6, height: 3 }));
    assert.deepEqual([part.width, part.height], [12, 6]);
    const first = (8 * width + 10) * 4;
    assert.deepEqual([...part.pixels.subarray(0, 4)], [...pixels.subarray(first, first + 4)]);
    const shots = sent.filter(({ method }) => method === 'Page.captureScreenshot');
    assert.deepEqual(
      shots.map(({ params }) => params),
      [{ format: 'png' }],
    );
  });

  it("gives a tab of the person's its own size again when a picture left it at another", async () => {
    for (const [left, resets] of [
      [[900, 1200], 2],
      [[1280, 657], 0],
      // a slow browser shows the page at the phone's own width first, and at the size it was left at only then
      [[980, 1306, 900, 1200], 2],
      // the person made the window another size meanwhile
      [[1000, 500], 0],
    ] as const) {
      let size: readonly number[] = [1280, 657];
      const { tab } = sessionOf((method) => (method === 'evaluate' ? size : undefined));
      Object.assign(tab, { own: false });
      const look = new Look();
      const session = { tabs: { current: async () => tab } } as unknown as Session;
      await look.set(session, [
        'Emulation.setDeviceMetricsOverride',
        { width: 300, height: 400, deviceScaleFactor: 3, mobile: true },
      ]);
      size = left.slice(0, 2);
      const sent: Message[] = [];
      const back = look.restored(tab, look.size(tab), (message) => void sent.push(message), 300);
      if (left.length > 2) setTimeout(() => (size = left.slice(2)), 80);
      await back;
      assert.equal(sent.length, resets, left.join());
      if (resets > 0) assert.deepEqual([sent[0]?.[1].width, sent[0]?.[1].height], [1280, 657]);
    }
  });
});
