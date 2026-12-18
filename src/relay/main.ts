// Starts the relay. launchd keeps it running: setup installs its job (see launchAgent in src/setup/files.ts).
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { folderBuild, relayCode } from '../version/build.ts';
import { declared } from '../version/version.ts';
import { configOrExit } from './config.ts';
import { log, toggleDebug } from './log.ts';
import { Relay } from './relay.ts';

const packageJson = new URL('../../package.json', import.meta.url);
const root = fileURLToPath(new URL('../..', import.meta.url));
const relay = new Relay(configOrExit(), {
  folderVersion: () => declared(readFileSync(packageJson, 'utf8')),
  folderBuild: () => folderBuild(root),
  folderCode: () => relayCode(root),
  // A notification on the Mac: what only the person can do.
  // The text goes in as an argument, never into the script: a profile's name cannot change what runs.
  notify: (text) =>
    void spawn(
      'osascript',
      ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Tabrika"', '-e', 'end run', text],
      { stdio: 'ignore' },
    ).on('error', () => {}),
  // launchd keeps the relay alive (KeepAlive): it starts again on the folder's code.
  onStale: () => void relay.close().finally(() => process.exit(0)),
});
await relay.listen();
// An update that landed while no agent was connected: make way for it now.
relay.restartIfStale();

process.on('SIGUSR1', toggleDebug);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    log(`${signal}: stopping`);
    void relay.close().finally(() => process.exit(0));
  });
}
