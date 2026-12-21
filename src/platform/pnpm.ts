// Tabrika's own pnpm, one of its packages: exactly the version package.json's `packageManager` names, a script this Node
// runs, so the person installs none. The pnpm of their PATH may be a program of its own (pnpm 12), which Windows' Smart
// App Control may not start. A folder that 0.22.0 or an earlier version installed has none until its first update.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownPnpmEnv, pnpmScript } from '../../installer/src/release.ts';
import { pnpmVersion } from '../version/version.ts';
import type { Command } from './command.ts';

/** Tabrika's own pnpm as it is run, with the environment that keeps it the one that runs. */
export interface OwnPnpm extends Command {
  env: NodeJS.ProcessEnv;
}

/** The pnpm package at `folder`, run by this Node; undefined when there is none, half of one, or, with `version`,
 * another version. */
export function pnpmAt(folder: string, version?: string): OwnPnpm | undefined {
  const script = pnpmScript(folder, version);
  return script === undefined ? undefined : { file: process.execPath, prefix: [script], env: ownPnpmEnv(process.env) };
}

/** Where the code folder `root` holds its own pnpm. */
export const pnpmFolder = (root: string): string => join(root, 'node_modules', 'pnpm');

/** The code folder's own pnpm: whole, and the version its package.json names; else undefined, and the caller takes
 * another. */
export function ownPnpm(root: string): OwnPnpm | undefined {
  let wanted: string | undefined;
  try {
    wanted = pnpmVersion(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    // no package.json that can be read names none
  }
  return wanted === undefined ? undefined : pnpmAt(pnpmFolder(root), wanted);
}

/** The tools setup keeps by their full paths on Windows (tools.json): pnpm only for a code folder without its own. */
export function toolsKept(root: string): string[] {
  return ['git', ...(ownPnpm(root) === undefined ? ['pnpm'] : []), 'agent-browser'];
}
