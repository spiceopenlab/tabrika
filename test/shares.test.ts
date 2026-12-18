import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shareRefusal } from '../src/relay/policy.ts';

const REFUSED = 'tabrika: a shared folder on another computer is not allowed';

describe('shared folders on another computer', () => {
  it('are refused as an address to open, for every agent', () => {
    for (const url of [
      'file://server/share/x',
      'FILE://Server/share/x',
      '\\\\server\\share\\x',
      '//server/share/x',
      '\\\\?\\UNC\\server\\share\\x',
      '\\\\.\\pipe\\x',
      ' file://10.0.0.5/c$/x',
    ]) {
      assert.equal(shareRefusal('Page.navigate', { url }), REFUSED, url);
      assert.equal(shareRefusal('Target.createTarget', { url }), REFUSED, url);
    }
  });

  it('are refused as a file to upload and as a download folder', () => {
    assert.equal(shareRefusal('DOM.setFileInputFiles', { files: ['C:\\a.pdf', '\\\\server\\share\\b.pdf'] }), REFUSED);
    assert.equal(shareRefusal('DOM.setFileInputFiles', { files: ['//server/share/b.pdf'] }), REFUSED);
    assert.equal(shareRefusal('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '\\\\s\\d' }), REFUSED);
    assert.equal(shareRefusal('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: '//s/d' }), REFUSED);
  });

  it("leave this computer's own files and the web alone", () => {
    for (const url of [
      'file:///C:/Users/x/a.html',
      'file:///Users/x/a.html',
      'file://localhost/C:/x.html',
      'https://example.com//double/slash',
      'about:blank',
    ]) {
      assert.equal(shareRefusal('Page.navigate', { url }), undefined, url);
    }
    assert.equal(
      shareRefusal('DOM.setFileInputFiles', { files: ['C:\\Users\\x\\a.pdf', '/Users/x/a.pdf'] }),
      undefined,
    );
    assert.equal(shareRefusal('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/tmp/d' }), undefined);
    assert.equal(shareRefusal('Runtime.evaluate', { expression: '"//server/share"' }), undefined);
  });
});
