// What the CLI says when the program on the relay's port does not prove that it holds this computer's token: another
// program, or a second copy of Tabrika with a token of its own. It is not sent the token either way.
import { join, win32 } from 'node:path';
import { powershellQuoted, privateCopyOf, whoHasPort } from '../../installer/src/checks.ts';

/** The line for `status`, `pairings` and the others. On Windows an app of an MSIX package may have made a private copy
 * of Tabrika's folder, whose token hides the one that works from every program it starts: that copy is named when this
 * program reads its token there (`copyOf`), and said to be possible when it does not. A paired agent (`paired`) has no
 * token of this computer's, and hears the first line alone. */
export function otherProgram(
  port: number,
  { windows, home, paired = false }: { windows: boolean; home: string; paired?: boolean },
  copyOf: typeof privateCopyOf = privateCopyOf,
): string {
  const line = `tabrika: another program answers on port ${port}; it is not sent the token.`;
  if (paired) return line;
  const copy = windows ? copyOf(join(home, 'token')) : undefined;
  if (copy !== undefined)
    return `${line} It is most likely Tabrika itself: this app (${copy.app}) keeps a private copy of Tabrika's folder, with an old token. Rename that copy with this line, then run your command again:\n  Rename-Item -LiteralPath ${powershellQuoted(copy.folder)} -NewName ${powershellQuoted(`${win32.basename(copy.folder)}.private-old`)}`;
  const second = windows
    ? 'It may be a second copy of Tabrika with another token: an app such as the Claude desktop app keeps a private copy of what is installed from inside it. Close that app, then restart the PC.'
    : `It may be a second copy of Tabrika with another token, one installed from another folder or another account.`;
  return `${line} ${second} ${whoHasPort(port, windows)}`;
}
