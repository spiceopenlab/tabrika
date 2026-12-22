// Brings this folder to the newest signed release now (see update.ts): `tabrika update`, and the CLI's background check.
// It loads Node's own modules and Tabrika's alone, never a package: it is what puts the packages back when an update
// that did not finish left none.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { privateApp, privateAppText } from '../../installer/src/checks.ts';
import { homeFor, systemOf } from '../platform/system.ts';
import { locked } from './lock.ts';
import { stamped, update } from './run.ts';

const system = systemOf();
/** Tabrika's own folder: ~/.tabrika on macOS, %LOCALAPPDATA%\Tabrika on Windows, or TABRIKA_HOME. */
const home = homeFor(system, process.env);

/** The app this runs inside, when Windows keeps its files apart: what an update puts in place would be out of the
 * browser's sight there, and hide the Tabrika that works. */
const app = system === 'win32' ? privateApp(process.env, homedir()) : undefined;

if (app !== undefined) {
  console.error(stamped(privateAppText(app, 'Tabrika cannot be updated', 'tabrika.cmd update')));
  process.exitCode = 3;
} else {
  process.exitCode = await locked(
    home,
    () => {
      console.log(stamped('another update is running.'));
      return 0;
    },
    (held) => update({ root: join(import.meta.dirname, '../..'), home, system, held }),
  );
}
