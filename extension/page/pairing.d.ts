// What this page runs of extension/src/pairing.ts: the extension's own compile puts that file's code in dist beside the
// page's, so the page imports it as `./pairing.js`. Only its types are here, as the page states its prompt's itself;
// test/pairing.test.ts checks that pairing.ts exports each of them as declared.

export function keepsSending(sentFrom: string | undefined, next: string): boolean;
