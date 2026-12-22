// `screenshot --annotate`: a numbered box on each element of the picture that has a ref, the number being the ref's own
// ([3] is @e3), and a legend of them, in agent-browser 0.45's words. The boxes are drawn in the page, in a layer
// of the driver's that no pointer reaches, above everything the page shows (its open dialogs too), and taken away as
// soon as the picture is made. Only what is in the picture gets a number: agent-browser also lists elements below the
// view, which the picture does not show.
import { apartFrom } from './apart.ts';
import { CdpError } from './cdp.ts';
import { boxInView, FramePlaces } from './frame-geometry.ts';
import { asJson, Failure } from './output.ts';
import type { RefEntry } from './refs.ts';
import type { Tab } from './types.ts';

/** A part of the page, in its own coordinates (from the top left of the document). */
export interface Area {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An element with a number in the picture; its box is in the picture's coordinates. */
export interface Annotation {
  number: number;
  ref: string;
  role: string;
  name: string;
  box: Area;
}

/** The id of the driver's layer in the page. */
const LAYER = 'tabrika-annotations';

/** Runs in the page: a box around each area, with its number above its top left corner. */
function draw(id: string, boxes: { number: number; x: number; y: number; width: number; height: number }[]): void {
  document.getElementById(id)?.remove();
  const layer = document.createElement('div');
  layer.id = id;
  layer.setAttribute('aria-hidden', 'true');
  const style = (element: HTMLElement, rules: Record<string, string>) => {
    for (const [name, value] of Object.entries(rules)) element.style.setProperty(name, value, 'important');
  };
  style(layer, {
    all: 'initial',
    position: 'absolute',
    inset: '0 auto auto 0',
    width: '0',
    height: '0',
    overflow: 'visible',
    'pointer-events': 'none',
    'z-index': '2147483647',
  });
  for (const { number, x, y, width, height } of boxes) {
    const box = document.createElement('div');
    style(box, {
      all: 'initial',
      position: 'absolute',
      left: `${x}px`,
      top: `${y}px`,
      width: `${width}px`,
      height: `${height}px`,
      'box-sizing': 'border-box',
      border: '2px solid #e11',
      'pointer-events': 'none',
    });
    const label = document.createElement('div');
    label.textContent = String(number);
    style(label, {
      all: 'initial',
      position: 'absolute',
      left: '-2px',
      // above the box, or in its corner at the very top of the page
      top: y < 16 ? '-2px' : '-16px',
      height: '14px',
      padding: '0 3px',
      background: '#e11',
      color: '#fff',
      font: 'bold 11px/14px sans-serif',
      'white-space': 'nowrap',
      'pointer-events': 'none',
    });
    box.append(label);
    layer.append(box);
  }
  document.documentElement.append(layer);
  try {
    // above an open dialog of the page's, which hides everything else whatever its place
    layer.popover = 'manual';
    layer.showPopover();
  } catch {
    // a browser with no such layer draws it above the rest of the page
  }
}

/** How many elements are asked for their boxes at once. */
const AT_ONCE = 40;

/** Each element's box in the page, for those that have one: the options of a closed list have none, and an element of a
 * frame has the part of it that the frame shows. */
async function boxesOf(tab: Tab, entries: ReadonlyMap<number, RefEntry>, scroll: { x: number; y: number }) {
  const all = [...entries].sort(([a], [b]) => a - b);
  const places = await FramePlaces.of(tab);
  const placed = async (entry: RefEntry): Promise<Area | undefined> => {
    const { backendNodeId } = entry;
    if (entry.frame === undefined) return boxInView(tab, { backendNodeId }, places);
    const { id, loaderId } = entry.frame;
    if (places.frames.get(id)?.loaderId !== loaderId) return undefined;
    const whole = await boxInView(tab, { backendNodeId, frame: id }, places);
    return whole === undefined ? undefined : places.inside(id, whole);
  };
  const boxes: { number: number; entry: RefEntry; box: Area }[] = [];
  for (let at = 0; at < all.length; at += AT_ONCE) {
    const some = all.slice(at, at + AT_ONCE).map(async ([number, entry]) => {
      // one that goes as it is asked, or whose frame's place cannot be told, has no number in the picture
      const box = await placed(entry).catch((error: unknown) => {
        if (error instanceof Failure || error instanceof CdpError) return undefined;
        throw error;
      });
      return box === undefined
        ? undefined
        : { number, entry, box: { ...box, x: box.x + scroll.x, y: box.y + scroll.y } };
    });
    for (const found of await Promise.all(some)) if (found !== undefined) boxes.push(found);
  }
  return boxes;
}

/** Whether any of a box is in the picture. */
export const inside = (box: Area, picture: Area): boolean =>
  box.x < picture.x + picture.width &&
  box.x + box.width > picture.x &&
  box.y < picture.y + picture.height &&
  box.y + box.height > picture.y;

/** Draws the numbers of a snapshot's refs on the page while `act` takes the picture of `picture` (the view when it is
 * undefined), and gives what it drew. */
export async function annotated<T>(
  tab: Tab,
  entries: ReadonlyMap<number, RefEntry>,
  picture: Area | undefined,
  act: () => Promise<T>,
): Promise<{ taken: T; annotations: Annotation[] }> {
  // a page that could change what the layer is made of would put one element's number on another
  const apart = await apartFrom(tab);
  const [x = 0, y = 0, width = 0, height = 0] = (await apart(
    '[scrollX, scrollY, innerWidth, innerHeight]',
  )) as number[];
  const area = picture ?? { x, y, width, height };
  const boxes = (await boxesOf(tab, entries, { x, y })).filter(({ box }) => inside(box, area));
  const drawn = boxes.map(({ number, box }) => ({ number, ...box }));
  try {
    await apart(`(${draw.toString()})(${JSON.stringify(LAYER)}, ${JSON.stringify(drawn)})`);
    const taken = await act();
    const annotations = boxes.map(({ number, entry, box }) => ({
      number,
      ref: `e${number}`,
      role: entry.role,
      name: entry.name,
      box: {
        x: Math.round(box.x - area.x),
        y: Math.round(box.y - area.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      },
    }));
    return { taken, annotations };
  } finally {
    await apart(`document.getElementById(${JSON.stringify(LAYER)})?.remove()`).catch(() => {});
  }
}

/** The legend's line of an element. */
export const legend = ({ number, ref, role, name }: Annotation): string =>
  `   [${number}] @${ref} ${role}${name === '' ? '' : ` ${asJson(name)}`}`;
