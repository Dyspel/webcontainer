/**
 * Service Worker for WebContainer HTTP intercept.
 *
 * Intercepts fetch requests to in-container dev servers and routes them
 * through a MessageChannel to the main thread, which proxies to the
 * appropriate process in the WASM kernel.
 *
 * Request flow:
 *   Browser fetch → SW intercept → MessageChannel → Main thread
 *   → Kernel HTTP router → Process → Response back through channel
 */

declare const self: ServiceWorkerGlobalScope;

/** Port for communicating with the main thread. */
let mainPort: MessagePort | null = null;

/** Pending response resolvers, keyed by request ID. */
const pendingResponses = new Map<
  number,
  {
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
  }
>();

let nextRequestId = 1;

/** Container port range to intercept. */
let containerPorts = new Set<number>();

/** Base URL pattern for container preview URLs. */
let containerUrlPattern: RegExp | null = null;

// -- Lifecycle events --

self.addEventListener('install', () => {
  // Activate immediately
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Claim all clients immediately
  event.waitUntil(self.clients.claim());
});

// -- Message handling --

self.addEventListener('message', (event) => {
  const { data } = event;

  switch (data.type) {
    case 'init': {
      // Main thread sends a MessagePort for bidirectional communication
      mainPort = event.ports[0];
      if (mainPort) {
        mainPort.onmessage = handleMainThreadMessage;
      }
      // Set up URL pattern for container ports
      if (data.urlPattern) {
        containerUrlPattern = new RegExp(data.urlPattern);
      }
      break;
    }

    case 'port-open': {
      containerPorts.add(data.port);
      break;
    }

    case 'port-close': {
      containerPorts.delete(data.port);
      break;
    }

    case 'teardown': {
      mainPort = null;
      containerPorts.clear();
      pendingResponses.clear();
      break;
    }
  }
});

/**
 * Handle messages from the main thread (HTTP responses).
 */
function handleMainThreadMessage(event: MessageEvent): void {
  const data = event.data;

  if (data.type === 'http-response') {
    const pending = pendingResponses.get(data.requestId);
    if (pending) {
      pendingResponses.delete(data.requestId);

      const headers = new Headers(data.headers || {});
      const response = new Response(data.body ?? null, {
        status: data.status || 200,
        statusText: data.statusText || 'OK',
        headers,
      });

      pending.resolve(response);
    }
  }
}

// -- Fetch interception --

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Check if this request should be intercepted
  const port = extractContainerPort(url);
  if (port === null || !mainPort) {
    return; // Let the request pass through normally
  }

  event.respondWith(handleContainerRequest(event.request, port));
});

/**
 * Extract the container port from a URL, if it matches.
 */
function extractContainerPort(url: URL): number | null {
  // Check direct port matching (e.g., localhost:3000)
  const port = parseInt(url.port, 10);
  if (port && containerPorts.has(port)) {
    return port;
  }

  // Check URL pattern matching (e.g., *.webcontainer.preview URLs)
  if (containerUrlPattern && containerUrlPattern.test(url.href)) {
    // Extract port from subdomain or path
    const match = url.hostname.match(/^(\d+)\./);
    if (match) {
      return parseInt(match[1], 10);
    }
  }

  return null;
}

/**
 * Handle an intercepted container request by routing it through
 * the main thread to the WASM kernel.
 */
async function handleContainerRequest(
  request: Request,
  port: number
): Promise<Response> {
  if (!mainPort) {
    return new Response('Service Worker not connected', { status: 503 });
  }

  const requestId = nextRequestId++;

  // Read request body if present
  let body: string | null = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    try {
      body = await request.text();
    } catch {
      // No body
    }
  }

  // Convert headers to plain object
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });

  // Create a promise that will be resolved when the response arrives
  const responsePromise = new Promise<Response>((resolve, reject) => {
    pendingResponses.set(requestId, { resolve, reject });

    // Timeout after 30 seconds
    setTimeout(() => {
      if (pendingResponses.has(requestId)) {
        pendingResponses.delete(requestId);
        resolve(
          new Response('Gateway Timeout', { status: 504 })
        );
      }
    }, 30000);
  });

  // Send request to main thread
  const url = new URL(request.url);
  mainPort.postMessage({
    type: 'http-request',
    requestId,
    method: request.method,
    url: request.url,
    path: url.pathname + url.search,
    headers,
    body,
    port,
  });

  return responsePromise;
}
