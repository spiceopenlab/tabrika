// One agent's connection. The agent speaks Chrome DevTools Protocol as if it were connected to the browser itself; the
// relay answers the browser-wide commands and runs tab commands through the extension.
import { type RawData, WebSocket } from 'ws';
import type { Browser, Client } from './browser.ts';
import {
  BROWSER_TARGET,
  CdpError,
  type CdpMessage,
  type CdpRequest,
  type Params,
  parseRequest,
  stringParam,
  toCdpError,
} from './cdp.ts';
import { debug } from './log.ts';
import type { Pace } from './pace.ts';
import { commandWithoutCookies, pairingRefusal, shareRefusal, verdict, webOnlyRefusal } from './policy.ts';

export class Agent implements Client {
  readonly name: string;
  readonly allTabs: boolean;
  readonly pace: Pace;
  /** Opens and loads web addresses only, and puts no file of the Mac in a form (the MCP server's agents). */
  readonly webOnly: boolean;
  private readonly socket: WebSocket;
  private readonly browser: Browser;
  /** Commands of this agent waiting for their answer. */
  private inFlight = 0;
  /** When this agent's last command got its answer (a monotonic clock): it was at work until then. */
  settledAt = performance.now();

  constructor(
    name: string,
    allTabs: boolean,
    socket: WebSocket,
    browser: Browser,
    pace: Pace = 'fast',
    webOnly = false,
  ) {
    this.name = name;
    this.allTabs = allTabs;
    this.pace = pace;
    this.webOnly = webOnly;
    this.socket = socket;
    this.browser = browser;
    browser.join(this);
    socket.on('message', (data) => void this.receive(data));
    socket.on('close', () => browser.leave(this));
    socket.on('error', () => socket.terminate());
  }

  send(message: CdpMessage): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  close(reason: string): void {
    this.socket.close(1011, reason);
  }

  /** Whether a command of this agent waits for its answer: it is at work, however long since it sent anything. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  private async receive(data: RawData): Promise<void> {
    const request = parseRequest(data);
    if (!request) return;
    const { id, method, sessionId } = request;
    debug(this.name, method, sessionId === undefined ? '(browser)' : '(tab)');
    const session = sessionId === undefined ? {} : { sessionId };
    this.inFlight++;
    try {
      this.send({ id, ...session, result: (await this.run(request)) ?? {} });
    } catch (error) {
      this.send({ id, ...session, error: toCdpError(error) });
    } finally {
      this.inFlight--;
      this.settledAt = performance.now();
    }
  }

  private async run({ method, params, sessionId }: CdpRequest): Promise<unknown> {
    const limited =
      pairingRefusal(method, params) ??
      shareRefusal(method, params) ??
      (this.webOnly ? webOnlyRefusal(method, params) : undefined);
    if (limited !== undefined) throw new CdpError(limited);
    switch (verdict(method, sessionId === undefined ? 'browser' : 'tab')) {
      case 'drop':
        return {};
      case 'blocked':
        throw new CdpError(`tabrika: ${method} is blocked: agents never touch cookies, site data or browser settings`);
      case 'unknown':
        throw new CdpError(
          `tabrika: ${method} is not one Tabrika runs (its allow list, src/relay/policy.ts): ask for it in an issue`,
        );
      case 'run':
        return sessionId === undefined
          ? this.browserCommand(method, params)
          : this.browser.command(this, sessionId, method, commandWithoutCookies(method, params));
    }
  }

  /** The browser-wide commands agents send, answered as Chrome would for a browser holding the tabs the agent sees. */
  private async browserCommand(method: string, params: Params): Promise<unknown> {
    switch (method) {
      case 'Browser.getVersion': {
        const { userAgent } = this.browser.link;
        const product = /Chrome\/[\d.]+/.exec(userAgent)?.[0] ?? 'Chrome';
        return { protocolVersion: '1.3', product, revision: '', userAgent, jsVersion: '' };
      }
      case 'Target.setDiscoverTargets':
        await this.browser.discover(this, params.discover === true);
        return {};
      case 'Target.getTargets':
        return { targetInfos: (await this.browser.targets(this)).map((target) => this.browser.info(target)) };
      case 'Target.getTargetInfo': {
        if (params.targetId === undefined) return { targetInfo: BROWSER_TARGET };
        return { targetInfo: this.browser.info(await this.browser.target(this, stringParam(params, 'targetId'))) };
      }
      case 'Target.attachToTarget':
        if (params.flatten !== true) throw new CdpError('tabrika supports flat sessions only (flatten: true)');
        return { sessionId: await this.browser.attach(this, stringParam(params, 'targetId')) };
      case 'Target.detachFromTarget':
        this.browser.detach(this, stringParam(params, 'sessionId'));
        return {};
      case 'Target.createTarget': {
        // Always a background tab in the agent's group, whatever the agent asks for.
        const url = typeof params.url === 'string' && params.url !== '' ? params.url : 'about:blank';
        return { targetId: (await this.browser.openTab(this.name, url, this.pace)).targetId };
      }
      case 'Target.closeTarget': {
        const target = await this.browser.target(this, stringParam(params, 'targetId'));
        if (target.agent !== this.name) throw new CdpError('tabrika: an agent can close only its own tabs');
        await this.browser.closeTab(target.tabId);
        return { success: true };
      }
      case 'Target.setAutoAttach':
        return {}; // agents attach to the tabs they choose
      default:
        throw new CdpError(`tabrika: ${method} is not available for the whole browser; send it to a tab`);
    }
  }
}
