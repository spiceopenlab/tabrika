// Two agents at work and what they ask, as the background holds them: what test/home.test.ts and test/home-view.test.ts
// make the home page's state from.
import { ASK_MS } from '../extension/src/grant-rules.ts';
import { type HomeParts, type HomeState, homeState } from '../extension/src/home.ts';
import type { PairingItem, Site } from '../extension/src/protocol.ts';

export const NOW = Date.parse('2026-06-01T09:00:00Z');
export const MINUTE = 60_000;
export const inMinutes = (minutes: number): string => new Date(NOW + minutes * MINUTE).toISOString();
export const RESEARCH = 'R'.repeat(22);
export const INVOICE = 'I'.repeat(22);
export const site = (host: string, write: boolean): Site => ({ host, write });
export const PAIRINGS: PairingItem[] = [
  {
    id: RESEARCH,
    agent: 'research-bot',
    until: inMinutes(60),
    sites: [site('docs.example.com', false), site('crm.example.com', true)],
  },
  { id: INVOICE, agent: 'invoice-helper', until: inMinutes(90), sites: [site('bank.example.com', true)] },
];

export type Grants = HomeParts['grants'];
export const asking = (id: string, agent: string, ...sites: string[]): Grants[number] => ({
  id,
  agent,
  writeAllowed: [],
  writeAsks: sites.map((host) => ({ site: host, at: NOW })),
});

/** What the background holds, with nothing in it but for what a test names. */
const parts = (more: Partial<HomeParts> = {}): HomeParts => ({
  link: 'up',
  pairings: [],
  grants: [],
  standing: () => undefined,
  atWork: [],
  local: {},
  saved: [],
  hubs: [],
  devices: { list: [] },
  adding: undefined,
  older: false,
  unread: false,
  own: 'Google Chrome (ana@example.com)',
  osCheck: { on: false, available: true },
  osAsking: false,
  ...more,
});
export const state = (more: Partial<HomeParts> = {}, now = NOW, typed = ''): HomeState =>
  homeState(parts(more), { typed, version: '0.20.0', askMs: ASK_MS, now });
