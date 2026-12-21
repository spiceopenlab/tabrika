// What `tabrika status` and `tabrika version` say when the relay or an extension runs other code than this folder holds.
// Both take the folder's code by themselves once no agent works, so the person is asked for something only where that
// cannot be: a relay from before 0.2.0, or an extension that said it could not reload itself.
import type { RelayStatus } from '../relay/relay.ts';
import { reloadAsk } from '../relay/reload-ask.ts';

/** What runs older (or newer) code than the folder's `version`, and how it comes level: a line each. */
export function outOfStep({ relay, browsers }: Pick<RelayStatus, 'relay' | 'browsers'>, version: string): string[] {
  const lines: string[] = [];
  if (relay !== version) {
    lines.push(
      `tabrika: the relay runs ${relay || 'a version before 0.2.0'} and this folder holds ${version}: ` +
        (relay === ''
          ? 'run `tabrika install chrome` (or brave, edge) to restart it.'
          : 'it restarts itself once no agent works.'),
    );
  }
  for (const { name, version: runs, needsReload } of browsers) {
    if (needsReload) lines.push(`tabrika: ${reloadAsk(name)}`);
    else if (runs !== version) {
      lines.push(
        `tabrika: the extension in ${name} is ${runs || 'older than 0.2.0'} and this folder holds ${version}: ` +
          'it reloads itself once no agent works.',
      );
    }
  }
  return lines;
}
