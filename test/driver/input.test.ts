// The input on elements (src/driver/input.ts), against a tab that records what it is sent: the key table and the
// chords `press` takes, the events of a key and of text typed, the pointer's press and release, and how an action
// waits for the page it sends the browser to, or ends at once on a dialog.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { acting, bits, chord, clickAt, keyEvents, keyOf, pressKeys, typeText } from '../../src/driver/input.ts';
import type { Method, Tab } from '../../src/driver/types.ts';

/** A tab that records each method and its parameters, and plays the page's events when told. */
class RecordingTab implements Tab {
  readonly targetId = 'T1';
  readonly sessionId = 'session-1';
  readonly label = 't1';
  readonly dialog = undefined;
  readonly sent: { method: string; params: Record<string, unknown> }[] = [];
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>) => void>();

  async send(method: Method, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    this.sent.push({ method, params });
    return {};
  }

  on(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(method: string, params: Record<string, unknown> = {}): void {
    for (const listener of [...this.listeners]) listener(method, params);
  }

  async evaluate(): Promise<unknown> {
    return undefined;
  }

  async where(): Promise<{ url: string; title: string }> {
    return { url: 'about:blank', title: '' };
  }

  /** What each key event said: its type, key and text, and the modifiers held. */
  keys(): string[] {
    return this.sent
      .filter(({ method }) => method === 'Input.dispatchKeyEvent')
      .map(
        ({ params }) =>
          `${params.type} ${params.key}${params.text === undefined ? '' : ` ${JSON.stringify(params.text)}`} ${params.modifiers}`,
      );
  }
}

describe('the key table', () => {
  it('has the named keys, the printable ones of a US keyboard, and their other names', () => {
    assert.deepEqual(keyOf('Enter'), { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
    assert.deepEqual(keyOf('Backspace'), { key: 'Backspace', code: 'Backspace', keyCode: 8 });
    assert.deepEqual(keyOf('a'), { key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
    assert.deepEqual(keyOf('A'), { key: 'A', code: 'KeyA', keyCode: 65, text: 'A' });
    assert.deepEqual(keyOf('!'), { key: '!', code: 'Digit1', keyCode: 49, text: '!' });
    assert.deepEqual(keyOf('"'), { key: '"', code: 'Quote', keyCode: 222, text: '"' });
    assert.equal(keyOf('F5')?.keyCode, 116);
    assert.equal(keyOf('F12')?.keyCode, 123);
    assert.equal(keyOf('Space')?.text, ' ');
    assert.equal(keyOf(' ')?.code, 'Space');
    assert.equal(keyOf('esc')?.key, 'Escape');
    assert.equal(keyOf('ArrowLeft')?.keyCode, 37);
    assert.equal(keyOf('left')?.key, 'ArrowLeft');
    assert.equal(keyOf('ctrl')?.key, 'Control');
    assert.equal(keyOf('cmd')?.key, 'Meta');
    assert.equal(keyOf('\n')?.key, 'Enter');
    assert.equal(keyOf('Nope'), undefined);
  });

  it('reads chords: the modifiers held, then the key', () => {
    assert.deepEqual(chord('Control+Shift+ArrowLeft').modifiers, ['Control', 'Shift']);
    assert.equal(chord('Control+Shift+ArrowLeft').key.key, 'ArrowLeft');
    assert.deepEqual(chord('Meta+a').modifiers, ['Meta']);
    assert.equal(chord('Shift++').key.code, 'Equal');
    assert.equal(chord('+').key.code, 'Equal');
    // a name no keyboard has is sent as it is
    assert.deepEqual(chord('Nope'), { modifiers: [], key: { key: 'Nope', code: '', keyCode: 0 } });
    assert.throws(() => chord('Hyper+a'), /Unknown modifier: Hyper/);
    assert.equal(bits(['Alt', 'Control', 'Meta', 'Shift']), 15);
  });

  it('types the text of a key only when no modifier but Shift is held', () => {
    assert.deepEqual(
      keyEvents(keyOf('a') ?? { key: '', code: '', keyCode: 0 }, 0).map(({ type, text }) => [type, text]),
      [
        ['keyDown', 'a'],
        ['keyUp', undefined],
      ],
    );
    const [control] = keyEvents(keyOf('a') ?? { key: '', code: '', keyCode: 0 }, bits(['Control']));
    assert.equal(control?.type, 'rawKeyDown');
    assert.equal(control?.text, undefined);
    const [shifted] = keyEvents(keyOf('a') ?? { key: '', code: '', keyCode: 0 }, bits(['Shift']));
    assert.equal(shifted?.key, 'A');
    assert.equal(shifted?.text, 'A');
    const [tab] = keyEvents(keyOf('Tab') ?? { key: '', code: '', keyCode: 0 }, 0);
    assert.deepEqual([tab?.type, tab?.windowsVirtualKeyCode], ['rawKeyDown', 9]);
  });
});

describe('keys sent', () => {
  it('hold the modifiers down around the key, and let them go in the reverse order', async () => {
    const tab = new RecordingTab();
    await pressKeys(tab, 'Control+Shift+ArrowLeft');
    assert.deepEqual(tab.keys(), [
      'rawKeyDown Control 2',
      'rawKeyDown Shift 10',
      'rawKeyDown ArrowLeft 10',
      'keyUp ArrowLeft 10',
      'keyUp Shift 2',
      'keyUp Control 0',
    ]);
  });

  it('type text a key at a time, and put in as text a character no key types', async () => {
    const tab = new RecordingTab();
    await typeText(tab, 'xY\né');
    assert.deepEqual(tab.keys(), [
      'keyDown x "x" 0',
      'keyUp x 0',
      'keyDown Y "Y" 0',
      'keyUp Y 0',
      'keyDown Enter "\\r" 0',
      'keyUp Enter 0',
    ]);
    assert.deepEqual(tab.sent.at(-1), { method: 'Input.insertText', params: { text: 'é' } });
  });

  it('move the pointer, then press and release it, twice for a double click', async () => {
    const tab = new RecordingTab();
    await clickAt(tab, 10, 20, { count: 2 });
    assert.deepEqual(
      tab.sent.map(({ params }) => `${params.type} ${params.x},${params.y} ${params.clickCount ?? ''}`.trim()),
      [
        'mouseMoved 10,20',
        'mousePressed 10,20 1',
        'mouseReleased 10,20 1',
        'mousePressed 10,20 2',
        'mouseReleased 10,20 2',
      ],
    );
    assert.equal(tab.sent[1]?.params.button, 'left');
    assert.equal(tab.sent[1]?.params.buttons, 1);
  });
});

describe('an action on the page', () => {
  it('waits for the page it sends the browser to', async () => {
    const tab = new RecordingTab();
    let loaded = false;
    const acted = acting(tab, async () => {
      tab.emit('Page.frameRequestedNavigation', { frameId: 'F1', reason: 'anchorClick', disposition: 'currentTab' });
      setTimeout(() => {
        loaded = true;
        tab.emit('Page.frameStoppedLoading', { frameId: 'F1' });
      }, 150);
    });
    await acted;
    assert.equal(loaded, true);
  });

  it('ends at once when it opens a dialog, which then holds the page', async () => {
    const tab = new RecordingTab();
    const started = Date.now();
    await acting(tab, async () => {
      tab.emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete it?' });
      // the browser answers the pointer's release only once the dialog is closed
      await new Promise(() => {});
    });
    assert.ok(Date.now() - started < 1000);
  });

  it('goes on at once when the page stays', async () => {
    const tab = new RecordingTab();
    const started = Date.now();
    await acting(tab, async () => {});
    assert.ok(Date.now() - started < 1000);
  });
});
