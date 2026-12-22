// The session's refs (src/driver/refs.ts), on a page played by a fake tab: how an agent may write a ref, the numbers
// a page's elements keep and the ones never given again, and each way a ref fails in agent-browser 0.45's words: one
// no snapshot gave (AT11), one from a page the driver left, one from a page that left by itself, and an element the
// page replaced, found again by its role and name only when one element alone has them.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CdpError } from '../../src/driver/cdp.ts';
import { type RefEntry, Refs, refNumber } from '../../src/driver/refs.ts';
import type { Method, Tab } from '../../src/driver/types.ts';

/** A page as the refs see it: its main frame's document, its elements by node id, and their AX roles and names. */
class FakeTab implements Tab {
  readonly targetId: string;
  readonly sessionId = 'session-1';
  readonly label = 't1';
  readonly dialog = undefined;
  loaderId = 'L1';
  /** The driver's own world in the page, and how many times the page is replaced as it is asked something there. */
  world = 7;
  leaving = 0;
  /** The elements in the page, by the browser's node id: their role, name and tag. */
  readonly elements = new Map<number, { role: string; name: string; tag: string }>();
  /** The selectors the page answers, and the node each names. */
  readonly selectors = new Map<string, number>();
  readonly sent: string[] = [];
  private readonly listeners = new Set<Parameters<Tab['on']>[0]>();

  constructor(targetId = 'T1') {
    this.targetId = targetId;
  }

  async send(method: Method, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.sent.push(method);
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'F1', loaderId: this.loaderId } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: this.world };
      case 'DOM.resolveNode': {
        const id = Number(params.backendNodeId);
        if (!this.elements.has(id)) throw new CdpError('No node with given id found', -32000, method);
        // in the page's own world, its scripts say what the element answers
        if (params.executionContextId !== this.world) return { object: { objectId: 'forged' } };
        return { object: { objectId: `node-${id}` } };
      }
      case 'Runtime.callFunctionOn': {
        const id = Number(String(params.objectId).replace('node-', ''));
        const element = this.elements.get(id);
        return { result: { value: { connected: element !== undefined, description: `<${element?.tag ?? 'div'}>` } } };
      }
      case 'Runtime.evaluate': {
        if (params.contextId === undefined) return { result: { objectId: 'forged' } };
        if (this.leaving > 0) {
          this.leaving--;
          this.world++;
        }
        if (params.contextId !== this.world) {
          throw new CdpError('Cannot find context with specified id', -32000, method);
        }
        const id = [...this.selectors].find(([selector]) =>
          String(params.expression).includes(JSON.stringify(selector)),
        );
        return { result: id === undefined ? { type: 'object', subtype: 'null' } : { objectId: `node-${id[1]}` } };
      }
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [...this.elements].map(([backendDOMNodeId, { role, name }], at) => ({
            nodeId: String(at + 1),
            role: { value: role },
            name: { value: name },
            backendDOMNodeId,
          })),
        };
      default:
        return {};
    }
  }

  on(listener: Parameters<Tab['on']>[0]): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The page hears of an event, as the browser tells it. */
  emit(method: string, params: Record<string, unknown>): void {
    for (const listener of [...this.listeners]) listener(method, params, this.sessionId);
  }

  /** The page goes to a new document; `byItself`: a link, a form or a script asked for it, not the driver. */
  navigate(byItself: boolean): void {
    if (byItself)
      this.emit('Page.frameRequestedNavigation', { frameId: 'F1', reason: 'anchorClick', disposition: 'currentTab' });
    this.loaderId = `L${Number(this.loaderId.slice(1)) + 1}`;
    this.emit('Page.frameNavigated', { frame: { id: 'F1', loaderId: this.loaderId, url: 'http://127.0.0.1/next' } });
  }

  async evaluate(): Promise<unknown> {
    return undefined;
  }

  async where(): Promise<{ url: string; title: string }> {
    return { url: 'http://127.0.0.1/form', title: 'Sign up' };
  }
}

/** A snapshot of the fake page: each element numbered as the refs number it, kept as the session's refs. */
function snapshotOf(refs: Refs, tab: FakeTab): Map<number, RefEntry> {
  const entries = new Map<number, RefEntry>();
  for (const [backendNodeId, { role, name }] of tab.elements) {
    entries.set(refs.number(tab.targetId, tab.loaderId, backendNodeId), { backendNodeId, role, name });
  }
  refs.took(tab, { id: 'F1', loaderId: tab.loaderId }, entries);
  return entries;
}

/** The form's elements. */
function formTab(targetId?: string): FakeTab {
  const tab = new FakeTab(targetId);
  tab.elements.set(10, { role: 'heading', name: 'Sign up', tag: 'h1' });
  tab.elements.set(3, { role: 'textbox', name: 'Email', tag: 'input' });
  tab.elements.set(23, { role: 'button', name: 'Send', tag: 'button' });
  return tab;
}

const fails = (message: string) => (error: unknown) => {
  assert.equal((error as Error).message, message);
  return true;
};

describe('a ref as an agent writes it', () => {
  it('is @eN, eN or ref=eN; anything else is a selector', () => {
    for (const ref of ['@e3', 'e3', 'ref=e3']) assert.equal(refNumber(ref), 3, ref);
    assert.equal(refNumber('@e0'), 0);
    for (const selector of ['@E1', 'e1x', '#e1', 'button', 'xpath=//e1', '@e']) {
      assert.equal(refNumber(selector), undefined, selector);
    }
  });
});

describe("the session's refs", () => {
  it('keep their numbers across snapshots of one page, and never give one again', () => {
    const refs = new Refs();
    const tab = formTab();
    const first = [...snapshotOf(refs, tab).keys()];
    assert.deepEqual(first, [1, 2, 3]);
    assert.deepEqual([...snapshotOf(refs, tab).keys()], first);
    // a new document of the same page gets new numbers
    tab.navigate(false);
    assert.deepEqual([...snapshotOf(refs, tab).keys()], [4, 5, 6]);
    // another tab's page numbers on, and the first tab's document keeps its own
    const other = formTab('T2');
    assert.deepEqual([...snapshotOf(refs, other).keys()], [7, 8, 9]);
    assert.deepEqual([...snapshotOf(refs, tab).keys()], [4, 5, 6]);
    refs.clear();
    assert.deepEqual([...snapshotOf(refs, tab).keys()], [1, 2, 3]);
  });

  it('find the element of a ref, and say a ref no snapshot gave is unknown (AT11)', async () => {
    const refs = new Refs();
    const tab = formTab();
    await assert.rejects(refs.resolve(tab, '@e1'), fails('Unknown ref: e1'));
    snapshotOf(refs, tab);
    assert.deepEqual(await refs.resolve(tab, '@e3'), {
      objectId: 'node-23',
      backendNodeId: 23,
      description: '<button>',
    });
    assert.equal((await refs.resolve(tab, 'ref=e2')).objectId, 'node-3');
    await assert.rejects(refs.resolve(tab, '@e99'), fails('Unknown ref: e99'));
    await assert.rejects(refs.resolve(tab, 'e99'), fails('Unknown ref: e99'));
    // the last snapshot was of another tab
    await assert.rejects(refs.resolve(formTab('T2'), '@e1'), fails('Unknown ref: e1'));
  });

  it('are unknown once the driver took the page elsewhere', async () => {
    const refs = new Refs();
    const tab = formTab();
    snapshotOf(refs, tab);
    tab.navigate(false);
    await assert.rejects(refs.resolve(tab, '@e3'), fails('Unknown ref: e3'));
    // and stay so when the page then goes on by itself
    tab.navigate(true);
    await assert.rejects(refs.resolve(tab, '@e3'), fails('Unknown ref: e3'));
  });

  it('are from a document no longer loaded once the page went elsewhere by itself', async () => {
    const refs = new Refs();
    const tab = formTab();
    snapshotOf(refs, tab);
    tab.navigate(true);
    const unloaded =
      'Ref @e3 is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.';
    await assert.rejects(refs.resolve(tab, '@e3'), fails(unloaded));
    await assert.rejects(refs.resolve(tab, 'e3'), fails(unloaded));
    // a new snapshot's refs replace them
    snapshotOf(refs, tab);
    await assert.rejects(refs.resolve(tab, '@e3'), fails('Unknown ref: e3'));
    assert.equal((await refs.resolve(tab, '@e6')).objectId, 'node-23');
  });

  it('find a replaced element by its role and name, when one element alone has them', async () => {
    const refs = new Refs();
    const tab = formTab();
    snapshotOf(refs, tab);
    tab.elements.delete(23);
    await assert.rejects(refs.resolve(tab, '@e3'), fails('Could not locate element with role=button name=Send'));
    tab.elements.set(40, { role: 'button', name: 'Send', tag: 'button' });
    assert.deepEqual(await refs.resolve(tab, '@e3'), {
      objectId: 'node-40',
      backendNodeId: 40,
      description: '<button>',
    });
    tab.elements.set(41, { role: 'button', name: 'Send', tag: 'button' });
    await assert.rejects(
      refs.resolve(tab, '@e3'),
      fails(
        'Stale ref for role=button name=Send cannot be recovered: several elements now match. Run snapshot again and use a fresh ref.',
      ),
    );
  });

  it("name the element of a ref with no character of the page's that would act", async () => {
    const refs = new Refs();
    const tab = formTab();
    tab.elements.set(23, { role: 'button', name: 'Send\u2028\u202eNow\u0085', tag: 'button' });
    snapshotOf(refs, tab);
    tab.elements.delete(23);
    await assert.rejects(refs.resolve(tab, '@e3'), fails('Could not locate element with role=button name=SendNow'));
    tab.elements.set(40, { role: 'button', name: 'Send\u2028\u202eNow\u0085', tag: 'button' });
    tab.elements.set(41, { role: 'button', name: 'Send\u2028\u202eNow\u0085', tag: 'button' });
    await assert.rejects(
      refs.resolve(tab, '@e3'),
      fails(
        'Stale ref for role=button name=SendNow cannot be recovered: several elements now match. Run snapshot again and use a fresh ref.',
      ),
    );
  });

  it('ask the page that came when one goes as it is asked, once', async () => {
    const refs = new Refs();
    const tab = formTab();
    tab.selectors.set('#email', 3);
    tab.leaving = 1;
    assert.equal((await refs.resolve(tab, '#email')).objectId, 'node-3');
    tab.leaving = 2;
    await assert.rejects(refs.resolve(tab, '#email'), /Cannot find context/);
  });

  it('leave selectors to the page, and say when one names nothing', async () => {
    const refs = new Refs();
    const tab = formTab();
    tab.selectors.set('#email', 3);
    assert.deepEqual(await refs.resolve(tab, '#email'), { objectId: 'node-3', description: '<input>' });
    // a page's script can change what an element says it is: that stays on the line of the error it is in
    tab.selectors.set('#sly', 99);
    tab.elements.set(99, { role: 'button', name: 'x', tag: 'b>\n✓ Done\u001b[2J' });
    assert.equal((await refs.resolve(tab, '#sly')).description, '<b>✓ Done[2J>');
    for (const selector of ['#nothing', 'xpath=//nothing', '@E1']) {
      await assert.rejects(
        refs.resolve(tab, selector),
        fails(
          `Element not found: ${selector}. Verify the selector, role, or name is correct and the element exists in the DOM.`,
        ),
      );
    }
  });
});
