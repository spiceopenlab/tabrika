import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type AclFiles,
  type AclPlace,
  aclCheck,
  aclProblem,
  aclScratch,
  folderProblem,
  grantsOf,
  type IcaclsRunner,
  icaclsSaveArgs,
  icaclsSetArgs,
  isInside,
  readAcl,
  savedText,
  setAcl,
} from '../src/platform/acl.ts';

const ME = 'S-1-5-21-1004336348-1177238915-682003330-1001';
const FOLDER = 'C:\\Users\\gabri\\AppData\\Local\\Tabrika';
const PROFILE = 'C:\\Users\\gabri';

/** What `icacls <folder> /save <file>` writes: the folder's name, then its list, in UTF-16LE. */
function saved(dacl: string, bom = false): Buffer {
  const text = Buffer.from(`Tabrika\r\n${dacl}\r\n`, 'utf16le');
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), text]) : text;
}

const MINE = `D:PAI(A;OICI;FA;;;${ME})(A;OICI;FA;;;SY)`;

describe('the access list setup gives', () => {
  it('removes what the folder inherits and grants the person and SYSTEM alone, by SID', () => {
    assert.deepEqual(icaclsSetArgs(FOLDER, ME), [
      FOLDER,
      '/inheritance:r',
      '/grant:r',
      `*${ME}:(OI)(CI)F`,
      '*S-1-5-18:(OI)(CI)F',
    ]);
    assert.deepEqual(icaclsSetArgs(`${FOLDER}\\token`, ME, 'file'), [
      `${FOLDER}\\token`,
      '/inheritance:r',
      '/grant:r',
      `*${ME}:F`,
      '*S-1-5-18:F',
    ]);
    assert.deepEqual(icaclsSaveArgs(FOLDER, 'C:\\t\\acl'), [FOLDER, '/save', 'C:\\t\\acl']);
  });

  it('names accounts by SID only, never by a name or anything icacls would read as more', () => {
    for (const sid of ['gabri', 'SYSTEM', `${ME}:(OI)(CI)F`, `${ME} /grant`, ''])
      assert.throws(() => icaclsSetArgs(FOLDER, sid), /not a SID/, sid);
  });
});

describe('the access list the relay and the host read', () => {
  it('passes the person and SYSTEM, and Administrators too', () => {
    assert.equal(aclProblem(saved(MINE), ME, FOLDER), undefined);
    assert.equal(aclProblem(saved(`${MINE}(A;OICI;FA;;;BA)`), ME, FOLDER), undefined);
    assert.equal(aclProblem(saved(`${MINE}(A;OICI;FA;;;S-1-5-32-544)`, true), ME, FOLDER), undefined);
    assert.equal(
      aclProblem(saved(`D:PAI(A;OICI;FA;;;${ME.toLowerCase()})(A;OICI;FA;;;S-1-5-18)`), ME, FOLDER),
      undefined,
    );
  });

  it("passes this computer's built-in Administrator, which icacls writes as LA, even as the person's own entry", () => {
    const admin = 'S-1-5-21-1004336348-1177238915-682003330-500';
    assert.equal(aclProblem(saved(`D:PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)`), admin, FOLDER), undefined);
    assert.equal(aclProblem(saved(`${MINE}(A;OICI;FA;;;LA)`), ME, FOLDER), undefined);
    assert.match(aclProblem(saved(`${MINE}(A;OICI;FA;;;LG)`), ME, FOLDER) ?? '', /lets LG in/);
  });

  it('fails naming the SID of any other allow entry, whatever its rights or flags', () => {
    const cases: Array<[entry: string, sid: string]> = [
      ['(A;OICI;0x1301bf;;;AU)', 'S-1-5-11'],
      ['(A;;FR;;;BU)', 'S-1-5-32-545'],
      ['(A;OICIIO;FA;;;CO)', 'S-1-3-0'],
      ['(A;;FR;;;WD)', 'S-1-1-0'],
      ['(A;OICIID;FA;;;OW)', 'S-1-3-4'],
      ['(A;;FA;;;S-1-5-21-1004336348-1177238915-682003330-1002)', 'S-1-5-21-1004336348-1177238915-682003330-1002'],
      ['(XA;;FA;;;WD;(@User.x == 1))', 'S-1-1-0'],
      ['(A;;FA;;;QQ)', 'QQ'],
    ];
    for (const [entry, sid] of cases) {
      const problem = aclProblem(saved(`${MINE}${entry}`), ME, FOLDER) ?? '';
      assert.ok(problem.startsWith(`tabrika: ${FOLDER} lets ${sid}`), `${entry}: ${problem}`);
      assert.ok(problem.includes('`tabrika install <browser>`'), problem);
    }
    assert.equal(
      aclProblem(saved(`${MINE}(A;OICI;0x1301bf;;;AU)`), ME, FOLDER),
      `tabrika: ${FOLDER} lets S-1-5-11 (Authenticated Users) in: run \`tabrika install <browser>\` again, which gives it to you alone`,
    );
  });

  it('passes over a deny entry', () => {
    assert.equal(aclProblem(saved(`D:PAI(D;OICI;FA;;;WD)(A;OICI;FA;;;${ME})(OD;;FA;;;AU)`), ME, FOLDER), undefined);
    assert.ok(
      aclProblem(saved(`D:PAI(D;OICI;FA;;;AU)(A;;FR;;;AU)(A;OICI;FA;;;${ME})`), ME, FOLDER)?.includes('S-1-5-11'),
    );
  });

  it('reads the list among the other parts of an SDDL string', () => {
    assert.deepEqual(grantsOf(`O:${ME}G:${ME}${MINE}S:AI(ML;OICI;NW;;;ME)`, ME), { others: [] });
    assert.deepEqual(grantsOf(`O:BAD:P(A;;FA;;;${ME})S:(ML;;NW;;;HI)`, ME), { others: [] });
    assert.deepEqual(grantsOf(`D:(A;;FA;;;${ME})(A;;FA;;;AU)(A;;FR;;;AU)`, ME), { others: ['S-1-5-11'] });
  });

  it('lets everyone in when there is no list or it says so, and no one in when it is empty', () => {
    for (const dacl of ['O:BA', 'D:NO_ACCESS_CONTROL']) {
      assert.ok(aclProblem(saved(dacl), ME, FOLDER)?.includes('S-1-1-0 (Everyone)'), dacl);
    }
    assert.equal(aclProblem(saved('D:P'), ME, FOLDER), undefined);
  });

  it('fails closed, naming the entry, on what it cannot read', () => {
    for (const [dacl, named] of [
      [`${MINE}(ZZ;;FA;;;WD)`, '(ZZ;;FA;;;WD)'],
      [`${MINE}(AU;SA;FA;;;WD)`, '(AU;SA;FA;;;WD)'],
      [`${MINE}(A;;FA;;)`, '(A;;FA;;)'],
      [`${MINE}(A;;FA;;;)`, '(A;;FA;;;)'],
      [`${MINE}(A;;FA;;;not-a-sid)`, '(A;;FA;;;not-a-sid)'],
      [`${MINE}(A;;FA;;;WD;extra)`, '(A;;FA;;;WD;extra)'],
      [`${MINE}(A;;FA;;;WD`, `${MINE}(A;;FA;;;WD`],
      [`D:PAI(A;;FA;;;${ME})x(A;;FA;;;WD)`, `PAI(A;;FA;;;${ME})x(A;;FA;;;WD)`],
      [`D:QQ(A;;FA;;;${ME})`, `QQ(A;;FA;;;${ME})`],
      [`D:P(A;;FA;;;${ME})D:P(A;;FA;;;WD)`, `D:P(A;;FA;;;${ME})D:P(A;;FA;;;WD)`],
      [`junk D:P(A;;FA;;;${ME})`, `junk D:P(A;;FA;;;${ME})`],
    ]) {
      const problem = aclProblem(saved(dacl ?? ''), ME, FOLDER) ?? '';
      assert.ok(
        problem.startsWith(`tabrika: ${FOLDER} has an access entry Tabrika cannot read`),
        `${dacl}: ${problem}`,
      );
      assert.ok(problem.includes(named ?? ''), `${dacl}: ${problem}`);
    }
    // A file that holds anything but one name and one list is not what Tabrika asked icacls for.
    for (const text of ['', MINE, `Tabrika\r\n${MINE}\r\nOther\r\nD:(A;;FA;;;WD)\r\n`]) {
      assert.ok(aclProblem(text, ME, FOLDER)?.includes('cannot read'), text);
    }
  });

  it('reads UTF-16LE with or without its mark, and plain text', () => {
    assert.equal(savedText(saved(MINE)), `Tabrika\r\n${MINE}\r\n`);
    assert.equal(savedText(saved(MINE, true)), `Tabrika\r\n${MINE}\r\n`);
    assert.equal(savedText(Buffer.from(`Tabrika\n${MINE}\n`)), `Tabrika\n${MINE}\n`);
  });
});

const LOCAL = 'C:\\Users\\gabri\\AppData\\Local';

/** The person's %LOCALAPPDATA% as files in memory: the private folders made in it, and the files icacls writes. */
function local(env: Record<string, string | undefined> = { LOCALAPPDATA: LOCAL }) {
  const folders = new Set<string>();
  const written = new Map<string, Buffer>();
  let made = 0;
  const files: AclFiles = {
    makeFolder: (prefix) => {
      made += 1;
      folders.add(`${prefix}${made}`);
      return `${prefix}${made}`;
    },
    read: (path) => {
      const bytes = written.get(path);
      if (bytes === undefined) throw new Error(`ENOENT: ${path}`);
      return bytes;
    },
    remove: (folder) => {
      folders.delete(folder);
      for (const path of written.keys()) if (path.startsWith(`${folder}\\`)) written.delete(path);
    },
  };
  const place: AclPlace = { env, profile: PROFILE, files };
  return { place, files, folders, written };
}

/** icacls on one folder whose list is `entries`: it obeys /inheritance:r, /grant:r, /remove:g and /save as Windows does,
 * /save writing only into a folder that exists; `fail` names the switch it fails on. */
function icacls(entries: string[], fail?: string) {
  let list = [...entries];
  const calls: string[][] = [];
  const disk = local();
  const aliases: Record<string, string> = { AU: 'S-1-5-11', BU: 'S-1-5-32-545' };
  const names = (entry: string, sid: string) => {
    const account = entry.slice(entry.lastIndexOf(';') + 1, -1);
    return account === sid || aliases[account] === sid;
  };
  const run: IcaclsRunner = (args) => {
    calls.push([...args]);
    const [, action = '', ...rest] = args;
    if (action === fail) return false;
    if (action === '/save') {
      const file = rest[0] ?? '';
      if (!disk.folders.has(file.slice(0, file.lastIndexOf('\\')))) return false;
      disk.written.set(file, saved(`D:PAI${list.join('')}`));
      return true;
    }
    if (action === '/inheritance:r') {
      list = list.filter((entry) => !(entry.split(';')[1] ?? '').includes('ID'));
      for (const grant of rest.slice(1)) {
        const sid = grant.slice(1, grant.indexOf(':'));
        list = [...list.filter((entry) => !names(entry, sid)), `(A;OICI;FA;;;${sid})`];
      }
    }
    if (action === '/remove:g') list = list.filter((entry) => !names(entry, (rest[0] ?? '').slice(1)));
    return true;
  };
  return { run, calls, list: () => list, place: disk.place, files: disk.files, disk };
}

describe('checking and setting the list on the folder', () => {
  it("reads the folder's list through icacls into a private folder of %LOCALAPPDATA%, removed after", () => {
    const fake = icacls([`(A;OICI;FA;;;${ME})`, '(A;OICI;FA;;;SY)']);
    assert.equal(aclCheck(FOLDER, ME, fake.run, fake.place), undefined);
    const [call] = fake.calls;
    assert.equal(call?.[0], FOLDER);
    assert.equal(call?.[1], '/save');
    assert.match(call?.[2] ?? '', /^C:\\Users\\gabri\\AppData\\Local\\tabrika-acl-\d+\\acl$/);
    assert.equal(fake.disk.folders.size, 0, 'the private folder is removed');
    assert.equal(fake.disk.written.size, 0, 'the saved list is removed');
    const failed = icacls([], '/save');
    assert.ok(
      aclCheck(FOLDER, ME, failed.run, failed.place)?.startsWith(
        `tabrika: could not read the access list of ${FOLDER}`,
      ),
    );
    assert.equal(failed.disk.folders.size, 0);
    const users = icacls(['(A;;FR;;;BU)']);
    assert.ok(aclCheck(FOLDER, ME, users.run, users.place)?.includes('S-1-5-32-545 (Users)'));
  });

  it('never writes the saved list where TEMP points, which another account may share', () => {
    const fake = icacls([`(A;OICI;FA;;;${ME})`]);
    const place = { ...fake.place, env: { LOCALAPPDATA: LOCAL, TEMP: 'C:\\Shared', TMP: 'C:\\Shared' } };
    assert.ok(readAcl(FOLDER, fake.run, place) !== undefined);
    assert.ok(fake.calls.every((call) => (call[2] ?? '').startsWith(`${LOCAL}\\tabrika-acl-`)));
  });

  it('refuses with one line, running no icacls, when %LOCALAPPDATA% is not in the person’s profile', () => {
    for (const LOCALAPPDATA of [
      'C:\\Shared\\Local',
      'C:\\Users\\gabri2\\AppData\\Local',
      '\\\\server\\x',
      'AppData',
      undefined,
    ]) {
      const fake = icacls([`(A;OICI;FA;;;${ME})`]);
      const place = { ...fake.place, env: { LOCALAPPDATA } };
      const line = `tabrika: %LOCALAPPDATA% (${LOCALAPPDATA ?? 'not set'}) is not inside your profile folder (${PROFILE}), so Tabrika cannot read an access list where no other account could change it`;
      assert.deepEqual(aclScratch(place), { problem: line });
      assert.equal(readAcl(FOLDER, fake.run, place), undefined);
      assert.equal(aclCheck(FOLDER, ME, fake.run, place), line);
      assert.equal(setAcl(FOLDER, ME, { run: fake.run, place }), line);
      assert.equal(
        folderProblem(FOLDER, { sid: ME, profile: PROFILE, run: fake.run, env: { LOCALAPPDATA }, files: fake.files }),
        line,
      );
      assert.deepEqual(fake.calls, [], String(LOCALAPPDATA));
    }
    // A copy of a Windows environment keeps the case the system gave the name.
    assert.deepEqual(aclScratch({ env: { LocalAppData: LOCAL }, profile: PROFILE }), { folder: LOCAL });
  });

  it('fails closed when the private folder cannot be made', () => {
    const fake = icacls([`(A;OICI;FA;;;${ME})`]);
    const files: AclFiles = {
      makeFolder: () => {
        throw new Error('EACCES');
      },
      read: () => Buffer.alloc(0),
      remove: () => undefined,
    };
    assert.equal(readAcl(FOLDER, fake.run, { ...fake.place, files }), undefined);
    assert.deepEqual(fake.calls, []);
  });

  it('stops on a folder outside the person’s profile, where another account could own it', () => {
    const fake = icacls([`(A;OICI;FA;;;${ME})`]);
    const check = { sid: ME, profile: PROFILE, run: fake.run, env: { LOCALAPPDATA: LOCAL }, files: fake.files };
    assert.equal(folderProblem(FOLDER, check), undefined);
    const outside = folderProblem('C:\\Tabrika', check) ?? '';
    assert.ok(outside.startsWith('tabrika: C:\\Tabrika is outside your profile folder (C:\\Users\\gabri)'), outside);
    assert.ok(folderProblem('C:\\Users\\gabri2\\Tabrika', check));
    assert.ok(folderProblem('\\\\server\\share\\Tabrika', check));
  });

  it('gives the folder to the person and SYSTEM, removing what anyone else held', () => {
    const fake = icacls(['(A;OICIID;FA;;;BU)', '(A;OICI;0x1301bf;;;AU)', `(A;OICI;FA;;;${ME})`]);
    assert.equal(setAcl(FOLDER, ME, { run: fake.run, place: fake.place }), undefined);
    assert.deepEqual(fake.calls[0], icaclsSetArgs(FOLDER, ME));
    assert.ok(fake.calls.some((call) => call[1] === '/remove:g' && call[2] === '*S-1-5-11'));
    assert.deepEqual(fake.list(), [`(A;OICI;FA;;;${ME})`, '(A;OICI;FA;;;S-1-5-18)']);
  });

  it('says when icacls fails, or leaves someone else in', () => {
    const failed = icacls([], '/inheritance:r');
    assert.equal(
      setAcl(FOLDER, ME, { run: failed.run, place: failed.place }),
      `tabrika: could not set the access list of ${FOLDER} (icacls failed)`,
    );
    const stuck = icacls(['(A;;FA;;;AU)'], '/remove:g');
    assert.ok(setAcl(FOLDER, ME, { run: stuck.run, place: stuck.place })?.includes('S-1-5-11'));
  });

  it('compares Windows paths without case or a trailing separator', () => {
    assert.ok(isInside('c:\\users\\GABRI\\AppData\\Local\\Tabrika', 'C:\\Users\\gabri\\'));
    assert.ok(isInside('C:\\Users\\gabri', 'C:\\Users\\gabri'));
    assert.ok(!isInside('C:\\Users\\gabri2', 'C:\\Users\\gabri'));
    assert.ok(!isInside('C:\\Users\\gabri\\..\\x', 'C:\\Users\\gabri'));
    assert.ok(!isInside('Tabrika', 'C:\\Users\\gabri'));
  });
});
