// How much of what a page sends is kept in the logs and the recording: each text up to a length, and all of them
// together up to a size, so that a page that sends without end cannot use up the memory.

/** The first characters of a text, as a text of its own: one cut out with `slice` alone keeps the whole in memory. */
export const clipped = (text: string, most: number): string =>
  text.length <= most ? text : Buffer.from(text.slice(0, most), 'utf16le').toString('utf16le');

/** The most characters one header's value keeps, and the names and values of a request's or an answer's headers
 * together: more than servers take. */
const HEADER = 16 * 1024;
const HEADERS = 128 * 1024;

/** A request's or an answer's headers, each value clipped, and those after the most they keep together left out. */
export function clippedHeaders(headers: Readonly<Record<string, unknown>> = {}): Record<string, string> {
  const kept: [string, string][] = [];
  let left = HEADERS;
  for (const [name, value] of Object.entries(headers)) {
    const text = clipped(String(value), HEADER);
    left -= name.length + text.length;
    if (left < 0) break;
    kept.push([name, text]);
  }
  return Object.fromEntries(kept);
}

/** How many characters headers take. */
export const headersLength = (headers: Readonly<Record<string, unknown>> = {}): number =>
  Object.entries(headers).reduce((sum, [name, value]) => sum + name.length + String(value).length, 0);
