/**
 * Boot utilities: WASM loading, Service Worker registration,
 * and initial setup for the WebContainer runtime.
 */

/** Register the Service Worker and set up the communication channel. */
export async function registerServiceWorker(options?: {
  /**
   * Override the SW script URL. Use this when the default path
   * (relative to the webcontainer bundle) sits under a directory
   * whose max-allowed scope isn't `/`. The host page has to serve
   * this URL from a path that permits root scope — typically
   * copying `dist/sw/service-worker.js` into its own `public/` dir
   * and pointing `scriptUrl` at `/sw.js` (or whatever path).
   */
  scriptUrl?: string;
  /** Override the SW scope. Defaults to `/`. */
  scope?: string;
  /** Called with the reason when registration fails. */
  onError?: (err: unknown) => void;
}): Promise<{
  registration: ServiceWorkerRegistration;
  port: MessagePort;
} | null> {
  if (!('serviceWorker' in navigator)) {
    console.warn(
      '[webcontainer] Service Workers not available. HTTP intercept disabled.'
    );
    return null;
  }

  try {
    // Resolution order for the SW script URL:
    //   1. Explicit override from the caller.
    //   2. A page-level hint on globalThis (so consumers can
    //      configure without passing through to boot()).
    //   3. The bundle-relative default — which only works when the
    //      webcontainer is served from a path that permits scope '/'.
    const hint = (globalThis as { __WC_SW_SCRIPT_URL__?: string }).__WC_SW_SCRIPT_URL__;
    const scriptUrl =
      options?.scriptUrl ??
      hint ??
      new URL('../sw/service-worker.js', import.meta.url).href;
    const scope = options?.scope ?? '/';

    const registration = await navigator.serviceWorker.register(
      scriptUrl,
      { scope }
    );

    // Wait for the SW to be active
    const sw =
      registration.active ||
      registration.waiting ||
      registration.installing;
    if (!sw) {
      throw new Error('No Service Worker found after registration');
    }

    await waitForServiceWorker(registration);

    // Create a MessageChannel for bidirectional communication
    const channel = new MessageChannel();

    // Send the port to the Service Worker
    const activeSw = registration.active!;
    activeSw.postMessage(
      { type: 'init', urlPattern: null },
      [channel.port2]
    );

    return { registration, port: channel.port1 };
  } catch (err) {
    console.warn(
      '[webcontainer] Failed to register Service Worker:',
      err
    );
    options?.onError?.(err);
    return null;
  }
}

/** Wait for a Service Worker registration to become active. */
function waitForServiceWorker(
  registration: ServiceWorkerRegistration
): Promise<void> {
  return new Promise((resolve) => {
    if (registration.active) {
      resolve();
      return;
    }

    const worker =
      registration.installing || registration.waiting;
    if (!worker) {
      resolve();
      return;
    }

    worker.addEventListener('statechange', function handler() {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', handler);
        resolve();
      }
    });
  });
}

/**
 * Peer end of an upgraded WebSocket connection — mirrors the
 * `clientEnd` return shape of `dispatchUpgrade()` in the runtime's
 * NetworkBridge.
 */
export interface UpgradePeer {
  send(data: string | Uint8Array): void;
  close(): void;
  onMessage(cb: (data: string | Uint8Array) => void): void;
  onClose(cb: () => void): void;
}

/**
 * Inbound upgrade request from a shimmed iframe-side WebSocket.
 * Returned peer (or null to decline) is paired to the iframe's
 * WebSocket through the SW.
 */
export interface UpgradeRequest {
  wsId: number;
  url: string;
  port: number;
  protocols: string | string[] | null;
  headers: Record<string, string>;
}

/**
 * EIP-1193 JSON-RPC request envelope forwarded from a shimmed
 * iframe-side `window.ethereum`. The host decides whether to relay
 * the call to a real provider (MetaMask, WalletConnect, etc.), gate
 * it behind a user-approval modal, or reject outright. Method
 * classification + UI is the host's responsibility — `ServiceWorkerBridge`
 * is the transport, not the policy.
 */
export interface EthRequest {
  reqId: number;
  method: string;
  params: unknown[];
}

/**
 * EIP-1193 provider-event envelope. Host calls
 * `bridge.emitEth({event, args})` when MetaMask fires `accountsChanged`,
 * `chainChanged`, `disconnect`, etc. SW relays to every iframe client
 * that's registered listeners.
 */
export interface EthEvent {
  event: string;
  args: unknown[];
}

/**
 * Handler the host registers via `bridge.onEthRequest(...)`. Returns
 * a value to resolve the guest's `ethereum.request(...)` promise, or
 * throws an `EthError`-shaped object to reject it. Throwing
 * `{ code: 4001, message: 'User rejected' }` matches the EIP-1193
 * spec for user-denied requests.
 */
export type EthHandler = (req: EthRequest) => Promise<unknown>;

/**
 * ServiceWorkerBridge manages communication between the main thread
 * and the Service Worker for HTTP request routing and WebSocket
 * upgrade forwarding.
 */
export class ServiceWorkerBridge {
  private port: MessagePort | null = null;
  private registration: ServiceWorkerRegistration | null = null;
  private requestHandler:
    | ((request: {
        requestId: number;
        method: string;
        url: string;
        path: string;
        headers: Record<string, string>;
        body: string | null;
        port: number;
      }) => Promise<{
        status: number;
        headers: Record<string, string>;
        body: string | null;
      }>)
    | null = null;
  private upgradeHandler: ((req: UpgradeRequest) => UpgradePeer | null) | null = null;
  /** Map wsId → peer so subsequent ws-send / ws-close route to the right server. */
  private wsPeers = new Map<number, UpgradePeer>();
  private ethHandler: EthHandler | null = null;

  /** Why init() returned false, when registration was attempted and failed. */
  initError: string | null = null;

  async init(): Promise<boolean> {
    const result = await registerServiceWorker({
      onError: (err) => {
        this.initError = err instanceof Error ? err.message : String(err);
      },
    });
    if (!result) return false;

    this.registration = result.registration;
    this.port = result.port;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };

    // Chrome idle-kills service workers, which wipes the SW-side bridge
    // state (mainPort, owner, port table). The restarted SW broadcasts
    // `wc-sw-needs-init` when it next sees a container request — answer
    // it by re-running the handshake with a fresh MessageChannel.
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data as { type?: string } | null;
      if (data && data.type === 'wc-sw-needs-init') {
        void this.reinit();
      }
    });

    return true;
  }

  /**
   * Called after a successful re-handshake with a restarted Service
   * Worker, so the owner can replay state the SW lost (open ports, …).
   */
  onReconnected: (() => void) | null = null;

  private reconnecting = false;

  /** Re-run the init handshake after the SW was killed and restarted. */
  private async reinit(): Promise<void> {
    if (this.reconnecting || !this.registration) return;
    this.reconnecting = true;
    try {
      await waitForServiceWorker(this.registration);
      const activeSw = this.registration.active;
      if (!activeSw) return;
      const channel = new MessageChannel();
      activeSw.postMessage({ type: 'init', urlPattern: null }, [channel.port2]);
      this.port = channel.port1;
      this.port.onmessage = (event) => {
        this.handleMessage(event.data);
      };
      this.onReconnected?.();
    } finally {
      this.reconnecting = false;
    }
  }

  /** Set the handler for incoming HTTP requests from the Service Worker. */
  onRequest(
    handler: (request: {
      requestId: number;
      method: string;
      url: string;
      path: string;
      headers: Record<string, string>;
      body: string | null;
      port: number;
    }) => Promise<{
      status: number;
      headers: Record<string, string>;
      body: string | null;
    }>
  ): void {
    this.requestHandler = handler;
  }

  /** Set the handler for WebSocket upgrade requests forwarded by the SW. */
  onUpgrade(handler: (req: UpgradeRequest) => UpgradePeer | null): void {
    this.upgradeHandler = handler;
  }

  /**
   * Register a handler for EIP-1193 `eth-request` envelopes
   * forwarded from the iframe shim. The handler is the trust
   * boundary: it decides whether the call relays to a real
   * provider (e.g. window.ethereum.request), goes through a
   * user-approval modal, or rejects with code 4001 / 4200.
   *
   * Without a registered handler, every guest ethereum.request()
   * rejects with { code: 4200, message: 'No EIP-1193 handler ' +
   * 'registered' } — explicit deny rather than silent hang.
   */
  onEthRequest(handler: EthHandler): void {
    this.ethHandler = handler;
  }

  /**
   * Emit a provider event ('accountsChanged', 'chainChanged',
   * 'disconnect', ...) downstream to every iframe client. The
   * host calls this whenever its real provider fires the
   * equivalent event.
   */
  emitEth(evt: EthEvent): void {
    this.port?.postMessage({ type: 'eth-event', event: evt.event, args: evt.args });
  }

  /** Notify the Service Worker that a port is now open. */
  notifyPortOpen(port: number): void {
    this.port?.postMessage({ type: 'port-open', port });
  }

  /** Notify the Service Worker that a port is closed. */
  notifyPortClose(port: number): void {
    this.port?.postMessage({ type: 'port-close', port });
  }

  /** Tear down the Service Worker bridge. */
  async teardown(): Promise<void> {
    this.port?.postMessage({ type: 'teardown' });
    this.port?.close();
    this.port = null;
    for (const peer of this.wsPeers.values()) {
      try { peer.close(); } catch { /* ignore */ }
    }
    this.wsPeers.clear();

    if (this.registration) {
      await this.registration.unregister();
      this.registration = null;
    }
  }

  private async handleMessage(data: unknown): Promise<void> {
    const msg = data as Record<string, unknown>;

    if (msg.type === 'ws-open') {
      this.handleWsOpen(msg as unknown as UpgradeRequest);
      return;
    }
    if (msg.type === 'ws-send') {
      const peer = this.wsPeers.get(msg.wsId as number);
      if (!peer) return;
      const payload = msg.data;
      const isBinary = Boolean(msg.isBinary);
      try {
        if (isBinary) {
          // The SW forwards binary frames as either Uint8Array or
          // ArrayBuffer depending on how `structuredClone` preserves
          // the original — normalize to Uint8Array.
          peer.send(payload instanceof Uint8Array
            ? payload
            : payload instanceof ArrayBuffer
              ? new Uint8Array(payload)
              : new Uint8Array(payload as ArrayBufferLike));
        } else {
          peer.send(String(payload));
        }
      } catch { /* peer may have closed mid-flight */ }
      return;
    }
    if (msg.type === 'ws-close') {
      const peer = this.wsPeers.get(msg.wsId as number);
      if (peer) try { peer.close(); } catch { /* ignore */ }
      this.wsPeers.delete(msg.wsId as number);
      return;
    }

    if (msg.type === 'eth-request') {
      const reqId = msg.reqId as number;
      if (!this.ethHandler) {
        this.port?.postMessage({
          type: 'eth-response',
          reqId,
          error: { code: 4200, message: 'No EIP-1193 handler registered (host did not call bridge.onEthRequest)' },
        });
        return;
      }
      try {
        const result = await this.ethHandler({
          reqId,
          method: msg.method as string,
          params: (msg.params as unknown[]) ?? [],
        });
        this.port?.postMessage({ type: 'eth-response', reqId, result });
      } catch (err) {
        // EIP-1193 errors are objects with { code, message, data? }.
        // Preserve the shape if the handler threw one; otherwise
        // wrap an arbitrary throw as code 4001 (user-rejected) for
        // the common cancel-modal path, with the message untouched.
        const e = err as { code?: number; message?: string; data?: unknown };
        const payload = (typeof e?.code === 'number')
          ? { code: e.code, message: e.message ?? '', data: e.data }
          : { code: 4001, message: e?.message ?? 'User rejected the request' };
        this.port?.postMessage({ type: 'eth-response', reqId, error: payload });
      }
      return;
    }

    if (msg.type === 'http-request' && this.requestHandler) {
      try {
        const response = await this.requestHandler(
          msg as unknown as Parameters<NonNullable<typeof this.requestHandler>>[0]
        );
        this.port?.postMessage({
          type: 'http-response',
          requestId: msg.requestId,
          status: response.status,
          headers: response.headers,
          body: response.body,
        });
      } catch (err) {
        this.port?.postMessage({
          type: 'http-response',
          requestId: msg.requestId,
          status: 500,
          headers: { 'content-type': 'text/plain' },
          body: `Internal Error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  private handleWsOpen(req: UpgradeRequest): void {
    const handler = this.upgradeHandler;
    if (!handler) {
      this.port?.postMessage({ type: 'ws-close-server', wsId: req.wsId, code: 1011, reason: 'No upgrade handler' });
      return;
    }
    let peer: UpgradePeer | null = null;
    try { peer = handler(req); }
    catch { peer = null; }
    if (!peer) {
      this.port?.postMessage({ type: 'ws-close-server', wsId: req.wsId, code: 1011, reason: 'Upgrade declined' });
      return;
    }
    this.wsPeers.set(req.wsId, peer);
    peer.onMessage((data) => {
      const isBinary = data instanceof Uint8Array;
      this.port?.postMessage({
        type: 'ws-message',
        wsId: req.wsId,
        data: isBinary ? data : String(data),
        isBinary,
      });
    });
    peer.onClose(() => {
      this.wsPeers.delete(req.wsId);
      this.port?.postMessage({ type: 'ws-close-server', wsId: req.wsId, code: 1000, reason: '' });
    });
    // Acknowledge open AFTER wiring callbacks — the iframe shim
    // expects ack to mean "you may now receive frames."
    this.port?.postMessage({ type: 'ws-open-ack', wsId: req.wsId, protocol: '' });
  }
}
