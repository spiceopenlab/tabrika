// Whether a page's address is what a pattern of the agent's names. The address is the page's to choose, and may be
// millions of characters long (`data:`): it is walked once for each part of the pattern, never tried in every way the
// `*` could be shared out, which a pattern of three can take minutes over.

/** `*` stands for any text but one with `/` in it, and `**` for any text; `alike`: each for any text. */
export function named(address: string, pattern: string, alike = false): boolean {
  const { length } = address;
  // where in the address the pattern so far may end
  let ends = new Uint8Array(length + 1);
  ends[0] = 1;
  for (const part of pattern.split(/(\*\*|\*)/)) {
    if (part === '') continue;
    const next = new Uint8Array(length + 1);
    const any = part === '**' || (alike && part === '*');
    for (let at = 0; at <= length; at++) {
      if (any || part === '*') {
        const goesOn = at > 0 && next[at - 1] === 1 && (any || address[at - 1] !== '/');
        if (ends[at] === 1 || goesOn) next[at] = 1;
      } else if (ends[at] === 1 && address.startsWith(part, at)) next[at + part.length] = 1;
    }
    ends = next;
  }
  return ends[length] === 1;
}
