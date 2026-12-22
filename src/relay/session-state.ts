// What an agent's session has set on its tab: the domains it enabled, its overrides, its bindings and its scripts for
// new documents. Chrome keeps these in the debugger's own session, so when it ends the debugging of a tab that lives on
// (a page took in another extension's frame, and the extension attached again), they are gone. The relay records them
// as the agent sets them and sets them again on the new debugger session, so the agent goes on as if nothing happened.
import { browserError, CdpError, type Params } from './cdp.ts';
import { isLook, type Kept } from './memory.ts';

/** A command that sets state, as the agent sent it. */
interface Setting {
  readonly method: string;
  readonly params: Params;
  /** For a script for new documents: the identifier the agent was given for it. */
  readonly script?: string;
}

/** Settings of which the last call wins (besides `<Domain>.enable`, the bindings and the scripts). */
const SETTERS = new Set([
  'Input.setIgnoreInputEvents',
  'Network.emulateNetworkConditions',
  'Network.setAttachDebugStack',
  'Network.setBlockedURLs',
  'Network.setBypassServiceWorker',
  'Network.setCacheDisabled',
  'Network.setExtraHTTPHeaders',
  'Network.setUserAgentOverride',
  'Page.setBypassCSP',
  'Page.setInterceptFileChooserDialog',
  'Page.setLifecycleEventsEnabled',
  'Runtime.setAsyncCallStackDepth',
  'Target.setAutoAttach',
]);

/** Commands that undo a setting: the clearing command, and the setting it clears. */
const CLEARS: Record<string, string> = {
  'Emulation.clearDeviceMetricsOverride': 'Emulation.setDeviceMetricsOverride',
  'Emulation.clearGeolocationOverride': 'Emulation.setGeolocationOverride',
  'Emulation.clearIdleOverride': 'Emulation.setIdleOverride',
};

const ADD_SCRIPT = 'Page.addScriptToEvaluateOnNewDocument';
const BYPASS = 'Network.setBypassServiceWorker';
const REMOVE_SCRIPT = 'Page.removeScriptToEvaluateOnNewDocument';

/** Runs a command in the tab's new debugger session. */
export type Run = (method: string, params: Params) => Promise<unknown>;

export class SessionState {
  /** By key, in the order the agent first set them: Map keeps insertion order. */
  private readonly settings = new Map<string, Setting>();
  /** The identifier of each script for new documents in Chrome now, by the identifier the agent was given. */
  private readonly scripts = new Map<string, string>();

  /** The command as Chrome must receive it: a script's identifier is the one Chrome gave it last. Only a script the
   * agent added is its to remove: any other is refused as Chrome refuses one it does not know, as Chrome's own numbers
   * also name the relay's (the new-tab guard, browser.ts). One that could not be set again after a debugger session ended
   * is not in the browser either, and is not set again later once the agent took it away. */
  translate(method: string, params: Params): Params {
    if (method !== REMOVE_SCRIPT || typeof params.identifier !== 'string') return params;
    const identifier = this.scripts.get(params.identifier);
    if (identifier === undefined) {
      this.settings.delete(`script ${params.identifier}`);
      throw new CdpError('Script not found');
    }
    return { ...params, identifier };
  }

  /** Records a command that succeeded, with the params the agent sent and Chrome's result. */
  record(method: string, params: Params, result: unknown): void {
    const dot = method.indexOf('.');
    const domain = method.slice(0, dot);
    const verb = method.slice(dot + 1);
    if (verb === 'enable') {
      this.settings.delete(`${domain}.enable`); // re-enabled: replayed after what it now follows
      this.settings.set(`${domain}.enable`, { method, params });
    } else if (verb === 'disable') {
      this.settings.delete(`${domain}.enable`);
    } else if (method === BYPASS && params.bypass !== true) {
      // A service worker bypass turned off is never set again: a new debugger session starts with it off, and on a
      // scoped pairing's tab the relay has just turned it on (browser.ts, `prepare`).
      this.settings.delete(method);
    } else if (SETTERS.has(method) || (domain === 'Emulation' && verb.startsWith('set'))) {
      this.settings.delete(method);
      this.settings.set(method, { method, params });
    } else if (CLEARS[method] !== undefined) {
      this.settings.delete(CLEARS[method]);
    } else if (method === 'Runtime.addBinding' && typeof params.name === 'string') {
      this.settings.set(`binding ${params.name}`, { method, params });
    } else if (method === 'Runtime.removeBinding' && typeof params.name === 'string') {
      this.settings.delete(`binding ${params.name}`);
    } else if (method === ADD_SCRIPT) {
      const identifier = (result as { identifier?: unknown } | undefined)?.identifier;
      if (typeof identifier !== 'string') return;
      this.scripts.set(identifier, identifier);
      this.settings.set(`script ${identifier}`, { method, params, script: identifier });
    } else if (method === REMOVE_SCRIPT && typeof params.identifier === 'string') {
      this.scripts.delete(params.identifier);
      this.settings.delete(`script ${params.identifier}`);
    }
  }

  /** What the agent set of the tab's look, in the order it set it: what the relay keeps beyond the connection. */
  look(): Kept[] {
    return [...this.settings.values()]
      .filter(({ method }) => isLook(method))
      .map(({ method, params }) => ({ method, params }));
  }

  /** Whether the agent enabled the domain. */
  enabled(domain: string): boolean {
    return this.settings.has(`${domain}.enable`);
  }

  /** How the agent last asked the browser to attach the tab's frames and workers (`Target.setAutoAttach`), if it did. */
  autoAttach(): Params | undefined {
    return this.settings.get('Target.setAutoAttach')?.params;
  }

  /** Sets everything again in a new debugger session, in the order the agent set it. A setting Chrome now refuses is
   * left out, and returned with its error. A script that Chrome itself refuses is no longer the agent's; one that did not
   * reach it (the debugger was lost again, no answer came in time) is set again the next time. */
  async replay(run: Run): Promise<{ method: string; error: unknown }[]> {
    const failed: { method: string; error: unknown }[] = [];
    this.scripts.clear();
    for (const [key, { method, params, script }] of this.settings) {
      try {
        const result = await run(method, params);
        const identifier = (result as { identifier?: unknown } | undefined)?.identifier;
        if (script !== undefined && typeof identifier === 'string') this.scripts.set(script, identifier);
      } catch (error) {
        if (script !== undefined && browserError(error) !== undefined) this.settings.delete(key);
        failed.push({ method, error });
      }
    }
    return failed;
  }
}
