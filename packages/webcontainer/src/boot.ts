/**
 * Boot utilities: WASM loading, Service Worker registration,
 * and initial setup for the WebContainer runtime.
 */

/** Register the Service Worker and set up the communication channel. */
export async function registerServiceWorker(): Promise<{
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
    const swUrl = new URL(
      '../sw/service-worker.js',
      import.meta.url
    );

    const registration = await navigator.serviceWorker.register(
      swUrl.href,
      { scope: '/' }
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
 * ServiceWorkerBridge manages communication between the main thread
 * and the Service Worker for HTTP request routing.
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

  async init(): Promise<boolean> {
    const result = await registerServiceWorker();
    if (!result) return false;

    this.registration = result.registration;
    this.port = result.port;

    this.port.onmessage = (event) => {
      this.handleMessage(event.data);
    };

    return true;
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

    if (this.registration) {
      await this.registration.unregister();
      this.registration = null;
    }
  }

  private async handleMessage(data: unknown): Promise<void> {
    const msg = data as Record<string, unknown>;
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
}
