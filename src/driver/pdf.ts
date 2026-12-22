// `pdf <path>`: the page as a PDF, in agent-browser 0.45's words (test/driver/golden/b-pdf.txt): upright, with its
// backgrounds. The browser prints it to a stream that is read in pieces, so a long page is not held to what one message
// may carry.
import { orDialog } from './apart.ts';
import { fileError, save, streamed } from './files.ts';
import { Failure, printed, refused } from './output.ts';
import type { Command } from './types.ts';

/** How long the browser may take to print a page. */
const PRINT_MS = 60_000;

export const PDF: Command = {
  usage: 'pdf <path>',
  async run(call, session) {
    const [path] = call.words;
    if (path === undefined) return refused('Missing arguments for: pdf', 'Usage: agent-browser pdf <path>');
    const tab = await session.tabs.current();
    const { stream, data } = (await orDialog(tab, () =>
      tab.send(
        'Page.printToPDF',
        { landscape: false, printBackground: true, preferCSSPageSize: false, transferMode: 'ReturnAsStream' },
        PRINT_MS,
      ),
    )) as { stream?: string; data?: string };
    const bytes = stream === undefined ? Buffer.from(data ?? '', 'base64') : await streamed(tab, stream);
    try {
      await save(path, bytes, { cwd: call.cwd });
    } catch (error) {
      throw new Failure(`Failed to save PDF: ${fileError(error)}`);
    }
    return { ...printed(`✓ PDF saved to ${path}`), data: { path } };
  },
};
