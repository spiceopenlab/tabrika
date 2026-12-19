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
import {
  commandWithoutCookies,
  localNetworkRefusal,
  pairingRefusal,
  shareRefusal,
  verdict,
  webOnlyRefusal,
} from './policy.ts';

/** How long an ended pairing's connection may take to hear why before it is cut. */
const END_GRACE_MS = 250;

/** What a paired agent's connection checks before each command. */
export interface PairedConnection {
  /** Why the pairing no longer holds (the message the agent reads), or undefined while it does. */
  ended(): string | undefined;
}

export class Agent implements Client {
  readonly name: string;
  readonly allTabs: boolean;
  readonly pace: Pace;
  /** Opens and loads web addresses only, and puts no file of the Mac in a form (the MCP server's agents). */
  readonly webOnly: boolean;
  /** A paired agent's pairing: checked before each command, and it opens no local or private network address. */
  private readonly paired: PairedConnection | undefined;
  /** Why it may no longer work (its pairing ended, or the person forgot its name) while its connection is being cut. */
  private endedWhy: string | undefined;
  private readonly socket: WebSocket;
  /** The browser profile it works in. */
  readonly browser: Browser;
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
    paired?: PairedConnection,
  ) {
    this.name = name;
    this.allTabs = allTabs;
    this.pace = pace;
    this.webOnly = webOnly;
    this.paired = paired;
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
    this.socket.close(1011, closeReason(reason));
  }

  /** It may no longer work (its pairing ended, or the person forgot its name): it runs nothing more, hears why (after
   * the answers already on their way), and its connection is cut a moment later, never left to the closing handshake's
   * 30 seconds, in which the `ws` library would still hand on what the agent sends. */
  end(reason: string): void {
    if (this.endedWhy !== undefined) return;
    this.endedWhy = reason;
    setImmediate(() => {
      if (this.socket.readyState === WebSocket.OPEN) this.socket.close(1011, closeReason(reason));
      setTimeout(() => this.socket.terminate(), END_GRACE_MS).unref();
    });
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
    // A pairing that ended, or a name the person forgot, runs nothing more, whatever its connection still sends.
    const ended = this.endedWhy ?? this.paired?.ended();
    if (ended !== undefined) {
      this.end(ended); // once its refusal is on its way
      throw new CdpError(ended);
    }
    const limited =
      pairingRefusal(method, params) ??
      shareRefusal(method, params) ??
      (this.paired === undefined ? undefined : localNetworkRefusal(this.name, method, params)) ??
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

/** A WebSocket close reason fits in 123 bytes of UTF-8: a longer one is cut, never at half a character. */
function closeReason(reason: string): string {
  const characters = [...reason];
  while (Buffer.byteLength(characters.join('')) > 123) characters.pop();
  return characters.join('');
}
