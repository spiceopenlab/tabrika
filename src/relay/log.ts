let verbose = process.env.TABRIKA_DEBUG === '1';

export function log(...parts: unknown[]): void {
  console.log(new Date().toISOString(), ...parts.map((part) => (part instanceof Error ? part.message : part)));
}

/** Logs only in debug mode: every CDP method an agent sends. */
export function debug(...parts: unknown[]): void {
  if (verbose) log(...parts);
}

export function toggleDebug(): void {
  verbose = !verbose;
  log('debug', verbose ? 'on' : 'off');
}
