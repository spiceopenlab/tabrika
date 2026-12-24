// Which tool wants the browser, and in which folder (src/cli/asker.ts): what one Allow of the person covers. The folders
// here are real ones, in a temporary folder of the test's own that stands for a disk, so the rule meets real links and
// real letter case; Windows' are a table, as no Mac or Linux has them.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { askerIn, askerName, shortPath, shownPath } from '../extension/src/pairing.ts';
import { askerOf, FILES, type Files, here, type Place } from '../src/cli/asker.ts';

const CLAUDE = { CLAUDECODE: '1' };
const CODEX = { CODEX_THREAD_ID: '0199-aa' };

describe('the asker: the tool and the folder', () => {
  let disk: string;
  beforeEach(() => {
    disk = realpathSync.native(mkdtempSync(join(tmpdir(), 'tabrika-asker-')));
    folders('home/notes', 'home/Downloads', 'home/Desktop', 'home/Documents', 'temp/work', 'w/other');
    repository('w/app');
    folders('w/app/src');
  });
  afterEach(() => rmSync(disk, { recursive: true, force: true }));

  const at = (path: string): string => join(disk, path);
  const folders = (...paths: string[]): void => {
    for (const path of paths) mkdirSync(at(path), { recursive: true });
  };
  const repository = (path: string): void => {
    folders(`${path}/.git`);
    writeFileSync(at(`${path}/.git/HEAD`), 'ref: refs/heads/main\n');
  };
  /** A worktree as git makes one: its `.git` names the main repository's record of it, which names it back. */
  const worktree = (path: string, main: string, gitdir?: string, back?: string): void => {
    const name = path.split('/').at(-1) ?? '';
    const record = `${main}/.git/worktrees/${name}`;
    folders(path, record);
    writeFileSync(at(`${path}/.git`), `gitdir: ${gitdir ?? at(record)}\n`);
    writeFileSync(at(`${record}/gitdir`), `${back ?? at(`${path}/.git`)}\n`);
  };
  /** The test's disk: `home` is the person's, `temp` the temporary folder. */
  const place = (cwd: string, more: Partial<Place> = {}): Place => ({
    system: 'darwin',
    cwd,
    homes: [at('home')],
    temps: [at('temp')],
    files: FILES,
    ...more,
  });
  const folder = (path: string, more: Partial<Place> = {}): string | undefined =>
    askerOf(CLAUDE, place(at(path), more))?.folder.replace(disk, '');

  it('is the tool of the shell and the top folder of the repository; none without a tool', () => {
    assert.deepEqual(askerOf(CLAUDE, place(at('w/app/src'))), { tool: 'Claude Code', folder: at('w/app') });
    assert.deepEqual(askerOf(CODEX, place(at('w/app/src'))), { tool: 'Codex', folder: at('w/app') });
    assert.equal(askerOf({}, place(at('w/app/src'))), undefined);
    assert.equal(askerOf({ CLAUDECODE: '' }, place(at('w/app'))), undefined, 'set to nothing is not set');
    assert.equal(folder('w/other'), '/w/other', 'with no repository, the folder itself');
  });

  it('a worktree counts as its main repository, by a path from the root or from itself', () => {
    worktree('w/app-2', 'w/app');
    folders('w/app-2/src/deep');
    assert.equal(folder('w/app-2'), '/w/app');
    assert.equal(folder('w/app-2/src/deep'), '/w/app');
    worktree('w/app-3', 'w/app', '../app/.git/worktrees/app-3', '../../../../app-3/.git');
    assert.equal(folder('w/app-3'), '/w/app');
    worktree('w/app/.worktrees/four', 'w/app');
    assert.equal(folder('w/app/.worktrees/four'), '/w/app', 'one inside the main repository too');
  });

  it('a folder that only claims to be a worktree is its own', () => {
    worktree('w/app-2', 'w/app');
    // it names a true worktree's record, which names that one back
    folders('evil', 'evil/sub');
    writeFileSync(at('evil/.git'), `gitdir: ${at('w/app/.git/worktrees/app-2')}\n`);
    assert.equal(folder('evil'), '/evil');
    assert.equal(folder('evil/sub'), '/evil');
    // its .git is a link: to the main repository's, or to the worktree's file
    for (const [name, to] of [
      ['link-1', 'w/app/.git'],
      ['link-2', 'w/app-2/.git'],
    ] as const) {
      folders(name);
      symlinkSync(at(to), at(`${name}/.git`));
      assert.equal(folder(name), `/${name}`, to);
    }
    // and one inside the repository, which must not pass as the repository
    folders('w/app/vendor/evil');
    symlinkSync(at('w/app/.git'), at('w/app/vendor/evil/.git'));
    assert.equal(folder('w/app/vendor/evil'), '/w/app/vendor/evil');
    // a record that names nothing back, names it through a link, or is a link itself
    folders('half', 'w/app/.git/worktrees/half');
    writeFileSync(at('half/.git'), `gitdir: ${at('w/app/.git/worktrees/half')}\n`);
    assert.equal(folder('half'), '/half', 'no gitdir there');
    symlinkSync(at('half'), at('w/half-link'));
    writeFileSync(at('w/app/.git/worktrees/half/gitdir'), `${at('w/half-link/.git')}\n`);
    assert.equal(folder('half'), '/half', 'not its real path');
    rmSync(at('w/app/.git/worktrees/half/gitdir'));
    writeFileSync(at('w/back'), `${at('half/.git')}\n`);
    symlinkSync(at('w/back'), at('w/app/.git/worktrees/half/gitdir'));
    assert.equal(folder('half'), '/half', 'a link is no record');
  });

  it('a .git file of any other kind makes no folder of another', () => {
    folders('odd');
    const record = at('w/app/.git/worktrees/odd');
    folders('w/app/.git/worktrees/odd', 'w/app/.git/worktrees/x/odd', 'w/bare.git/worktrees/odd');
    writeFileSync(join(record, 'gitdir'), `${at('odd/.git')}\n`);
    writeFileSync(at('w/app/.git/worktrees/x/odd/gitdir'), `${at('odd/.git')}\n`);
    writeFileSync(at('w/bare.git/worktrees/odd/gitdir'), `${at('odd/.git')}\n`);
    const cases = [
      ['', 'empty'],
      ['gitdir:\n', 'no path'],
      [`gitdir: ${record}\ngitdir: ${record}\n`, 'two lines'],
      [`# ${'x'.repeat(10_000)}\ngitdir: ${record}\n`, 'too long'],
      [`gitdir: ${at('w/app/.git')}\n`, 'the repository itself'],
      [`gitdir: ${at('w/app/.git/worktrees/x/odd')}\n`, 'a folder deeper'],
      [`gitdir: ${at('w/bare.git/worktrees/odd')}\n`, 'a repository with no folder of its own'],
      [`gitdir: ${at('w/gone/.git/worktrees/odd')}\n`, 'one that is not there'],
    ] as const;
    for (const [text, why] of cases) {
      writeFileSync(at('odd/.git'), text);
      assert.equal(folder('odd'), '/odd', why);
    }
    writeFileSync(at('odd/.git'), `gitdir: ${record}\n`);
    assert.equal(folder('odd'), '/w/app', 'as git writes it, it is one');
  });

  it('a submodule and a repository inside another are their own folders', () => {
    folders('w/app/.git/modules/lib', 'w/app/lib/src');
    writeFileSync(at('w/app/lib/.git'), 'gitdir: ../.git/modules/lib\n');
    writeFileSync(at('w/app/.git/modules/lib/gitdir'), `${at('w/app/lib/.git')}\n`);
    assert.equal(folder('w/app/lib/src'), '/w/app/lib');
    repository('w/app/inner');
    assert.equal(folder('w/app/inner'), '/w/app/inner');
  });

  it('none in a folder as wide as the home folder, nor in a temporary one', (context) => {
    for (const wide of ['home', 'home/Downloads', 'home/Desktop', 'home/Documents', '']) {
      assert.equal(folder(wide), undefined, wide);
    }
    assert.equal(askerOf(CLAUDE, place('/')), undefined, 'the root');
    assert.equal(folder('temp'), undefined);
    assert.equal(folder('temp/work'), undefined);
    repository('temp/work');
    assert.equal(folder('temp/work'), undefined, 'a repository there too');
    symlinkSync(at('temp/work'), at('w/short'));
    assert.equal(folder('w/short'), undefined, 'through a link');
    symlinkSync(at('home'), at('w/house'));
    assert.equal(folder('w/house'), undefined);
    assert.equal(folder('home/notes'), '/home/notes', 'a folder in it is one of its own');
    assert.equal(folder('home/notes', { homes: [at('nowhere')] }), undefined, 'when the home folder is not known');
    if (existsSync(at('HOME'))) assert.equal(folder('HOME'), undefined, 'in another letter case');
    else context.diagnostic('this disk tells letter case apart');
  });

  it('a home folder kept in git, or a temporary one, never becomes one folder', () => {
    repository('home');
    assert.equal(folder('home/notes'), '/home/notes');
    repository('home/Downloads');
    folders('home/Downloads/project/src');
    assert.equal(folder('home/Downloads/project'), '/home/Downloads/project');
    assert.equal(folder('home/Downloads/project/src'), '/home/Downloads/project/src');
    worktree('w/dotfiles', 'home');
    assert.equal(folder('w/dotfiles'), '/w/dotfiles', 'a worktree of the home folder is its own');
    repository('temp/main');
    worktree('w/of-temp', 'temp/main');
    assert.equal(folder('w/of-temp'), '/w/of-temp');
  });

  it('none with the variables of two tools at once', () => {
    assert.equal(askerOf({ ...CLAUDE, ...CODEX }, place(at('w/app'))), undefined);
  });

  it('is one folder by every path to it', () => {
    assert.equal(folder('w/app/'), '/w/app');
    symlinkSync(at('w/app'), at('w/link'));
    assert.equal(folder('w/link'), '/w/app');
    assert.equal(folder('w/link/src'), '/w/app');
    if (existsSync(at('W/APP'))) assert.equal(folder('W/APP'), '/w/app');
  });

  it("this computer's place names the account's own home folder and every temporary one", {
    skip: process.platform === 'win32',
  }, () => {
    const { HOME, TMPDIR } = process.env;
    Object.assign(process.env, { HOME: at('home'), TMPDIR: at('temp') });
    try {
      const its = here();
      assert.ok(its !== undefined);
      const { homes, temps } = its;
      assert.ok(homes.includes(at('home')) && homes.includes(userInfo().homedir), homes.join());
      for (const temp of [at('temp'), '/tmp', '/private/tmp', '/var/folders']) assert.ok(temps.includes(temp), temp);
    } finally {
      for (const [name, value] of Object.entries({ HOME, TMPDIR })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('none where the folder is gone', () => {
    assert.equal(folder('w/gone'), undefined);
  });
});

describe('the asker on Windows', () => {
  /** A disk that ignores letter case, as Windows' do: its folders and files, each as it is spelled there. */
  function windows(files: Record<string, string | null>): Files & { touched: string[] } {
    const spelled = new Map(Object.keys(files).map((path) => [path.toLowerCase(), path]));
    const touched: string[] = [];
    const find = (path: string): string | undefined => {
      touched.push(path);
      return spelled.get(win32.resolve(path).toLowerCase());
    };
    return {
      touched,
      real: find,
      id: (path) => {
        const found = find(path);
        return found === undefined ? undefined : { disk: found.slice(0, 2), id: found };
      },
      kind: (path) => {
        const found = find(path);
        return found === undefined ? undefined : files[found] === null ? 'folder' : 'file';
      },
      read: (path) => files[find(path) ?? ''] ?? undefined,
    };
  }
  const DISK = {
    'C:\\': null,
    'C:\\Users': null,
    'C:\\Users\\Someone': null,
    'C:\\Users\\Someone\\Downloads': null,
    'C:\\Users\\Someone\\app': null,
    'C:\\Users\\Someone\\app\\.git': null,
    'C:\\Users\\Someone\\app\\.git\\worktrees\\app-2': null,
    'C:\\Users\\Someone\\app\\.git\\worktrees\\app-2\\gitdir': 'C:/Users/Someone/app-2/.git\n',
    'C:\\Users\\Someone\\app-2': null,
    'C:\\Users\\Someone\\app-2\\.git': 'gitdir: C:/Users/Someone/app/.git/worktrees/app-2\n',
    'C:\\Users\\Someone\\far': null,
    'C:\\Users\\Someone\\far\\.git': 'gitdir: //files.example.com/share/.git/worktrees/far\n',
    'C:\\Users\\Someone\\AppData\\Local\\Temp': null,
    'C:\\Users\\Someone\\AppData\\Local\\Temp\\x': null,
    'D:\\': null,
    'D:\\work': null,
  };
  const asker = (cwd: string, files = windows(DISK)) =>
    askerOf(CLAUDE, {
      system: 'win32',
      cwd,
      homes: ['C:\\Users\\Someone'],
      temps: ['C:\\Users\\Someone\\AppData\\Local\\Temp'],
      files,
    });

  it('is one in every letter case', () => {
    const app = { tool: 'Claude Code', folder: 'C:\\Users\\Someone\\app' };
    assert.deepEqual(asker('C:\\Users\\Someone\\app'), app);
    assert.deepEqual(asker('c:\\users\\someone\\app'), app);
    assert.deepEqual(asker('c:\\users\\someone\\APP-2'), app, 'a worktree, named with slashes as git does there');
    assert.deepEqual(asker('d:\\work')?.folder, 'D:\\work');
  });

  it("none at a drive's root, the home folder, its Downloads or the temporary folder", () => {
    for (const wide of ['C:\\', 'c:\\', 'D:\\', 'C:\\Users', 'c:\\users\\SOMEONE', 'C:\\Users\\Someone\\downloads']) {
      assert.equal(asker(wide), undefined, wide);
    }
    assert.equal(asker('C:\\Users\\Someone\\AppData\\Local\\Temp\\x'), undefined);
  });

  it('none in the Desktop or Documents that OneDrive keeps, whatever their name there', () => {
    const drive = 'C:\\Users\\Someone\\OneDrive - Work';
    const disk = Object.fromEntries(
      [drive, `${drive}\\Documents`, `${drive}\\Bureau`, `${drive}\\Documents\\app`].map((path) => [path, null]),
    );
    const files = windows({ ...DISK, ...disk });
    for (const wide of ['', '\\Documents', '\\bureau']) assert.equal(asker(drive + wide, files), undefined, wide);
    assert.equal(asker(`${drive}\\Documents\\app`, files)?.folder, `${drive}\\Documents\\app`);
  });

  it('never looks at another computer a .git file names', () => {
    const files = windows(DISK);
    assert.equal(asker('C:\\Users\\Someone\\far', files)?.folder, 'C:\\Users\\Someone\\far');
    assert.deepEqual(
      files.touched.filter((path) => /files\.example\.com/.test(path)),
      [],
    );
  });
});

describe('an asker as another program gives it, and as it is shown', () => {
  it('is a tool of the table and a whole path, or none', () => {
    const app = { tool: 'Claude Code', folder: '/w/app' };
    assert.deepEqual(askerIn({ ...app, more: 1 }), app, 'its two parts alone');
    assert.deepEqual(askerIn({ tool: 'Codex', folder: 'C:\\Users\\Someone' }), {
      tool: 'Codex',
      folder: 'C:\\Users\\Someone',
    });
    for (const wrong of [
      undefined,
      null,
      'Claude Code',
      {},
      { tool: 'Claude Code' },
      { ...app, tool: 'Google Chrome' },
      { ...app, tool: ['Claude Code'] },
      { ...app, folder: '' },
      { ...app, folder: 'app' },
      { ...app, folder: 7 },
      { ...app, folder: `/${'x'.repeat(5_000)}` },
      { ...app, folder: '/w/\0' },
      { ...app, folder: '/w/\ufffd' }, // bytes that are no text: two such folders would look like one
      { ...app, folder: '/w/\ud800' },
    ])
      assert.equal(askerIn(wrong), undefined, JSON.stringify(wrong));
  });

  it('names the tool and the last folder, and shows what cannot be seen by its code', () => {
    assert.equal(askerName({ tool: 'Claude Code', folder: '/w/my app' }), 'Claude Code in my app');
    assert.equal(askerName({ tool: 'Codex', folder: 'C:\\Users\\Someone\\app' }), 'Codex in app');
    assert.equal(askerName({ tool: 'Codex', folder: '/w/a\\b' }), 'Codex in a\\b', 'a name with a \\ on a Mac');
    assert.equal(shownPath('/w/<img src=x>'), '/w/<img src=x>');
    assert.equal(shownPath('/w/a\u202egnp.app'), '/w/a[U+202E]gnp.app');
    assert.equal(shownPath('/w/a\nb\u200fc\u00a0d\u3164'), '/w/a[U+000A]b[U+200F]c[U+00A0]d[U+3164]');
    assert.equal(shownPath('/w/app /a  b'), '/w/app[U+0020]/a[U+0020][U+0020]b', 'spaces a page would not show');
  });

  it('a long path loses its middle and keeps its last folder whole', () => {
    const long = `/Users/someone/${'deep-folder/'.repeat(33)}the-last-folder`;
    const short = shortPath(long, 80);
    assert.ok(short.length <= 80, short);
    assert.match(short, /^\/Users\/…\/.*deep-folder\/the-last-folder$/);
    assert.equal(shortPath('/w/app', 80), '/w/app');
    const last = 'y'.repeat(200);
    assert.equal(shortPath(`/Users/someone/${last}`, 80), `…/${last}`, 'even one longer than the room');
    assert.equal(shortPath(`C:\\Users\\${'a\\'.repeat(100)}app`, 40).slice(-6), '\\a\\app');
    assert.match(shortPath(`C:\\Users\\${'a\\'.repeat(100)}app`, 40), /^C:\\…\\/);
  });
});
