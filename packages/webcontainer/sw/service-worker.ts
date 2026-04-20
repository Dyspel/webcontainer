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

// tsconfig at the project level only declares DOM types. Cast the
// ambient `self` through `any` so the Service-Worker-specific
// methods (`skipWaiting`, `clients`, FetchEvent shape) type-check.
// The emitted JS still uses the real `self`.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sw: ServiceWorkerGlobalScope = (self as any);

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

sw.addEventListener('install', () => {
  // Activate immediately
  sw.skipWaiting();
});

sw.addEventListener('activate', (event) => {
  // Claim all clients immediately
  event.waitUntil(sw.clients.claim());
});

// -- Message handling --

sw.addEventListener('message', (event) => {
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
      // When the host page enables cross-origin isolation
      // (COEP=credentialless or require-corp), same-origin iframes
      // whose responses don't opt in get served but their
      // `contentDocument` becomes inaccessible and scripts inside
      // can lose shared memory / crossOriginIsolated. Emit the
      // matching CORP + COEP headers so the iframe joins the
      // isolation boundary cleanly.
      if (!headers.has('Cross-Origin-Resource-Policy')) {
        headers.set('Cross-Origin-Resource-Policy', 'same-origin');
      }
      if (!headers.has('Cross-Origin-Embedder-Policy')) {
        headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
      }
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

sw.addEventListener('fetch', (event) => {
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
 * Supports three forms:
 *   1. Direct port on the origin host (http://localhost:{port}/…)
 *   2. Path-prefix routing: {origin}/_container/{port}/…
 *   3. Subdomain routing: {port}.{hostname}/…  (needs wildcard DNS)
 */
function extractContainerPort(url: URL): number | null {
  const port = parseInt(url.port, 10);
  if (port && containerPorts.has(port)) {
    return port;
  }

  // The `/_container/{port}/…` path is our own namespace — always
  // route it through the bridge regardless of whether we've seen a
  // port-open message yet. Without this the SW misses requests that
  // land before the main thread's async `notifyPortOpen` arrives,
  // and the iframe falls back to the host-page SPA (the
  // "inception" failure mode).
  const pathMatch = url.pathname.match(/^\/_container\/(\d+)(?:\/|$)/);
  if (pathMatch) {
    return parseInt(pathMatch[1], 10);
  }

  const subMatch = url.hostname.match(/^(\d+)\./);
  if (subMatch) {
    const p = parseInt(subMatch[1], 10);
    if (containerPorts.has(p)) return p;
  }

  if (containerUrlPattern && containerUrlPattern.test(url.href)) {
    const m = url.hostname.match(/^(\d+)\./);
    if (m) return parseInt(m[1], 10);
  }

  return null;
}

/**
 * Rewrite the incoming URL so the container sees the path as if it were
 * served at the port root. For path-prefix form we strip `/_container/{p}`.
 */
function rewriteContainerPath(url: URL, port: number): string {
  const prefix = `/_container/${port}`;
  if (url.pathname === prefix || url.pathname === prefix + '/') {
    return '/' + url.search;
  }
  if (url.pathname.startsWith(prefix + '/')) {
    return url.pathname.slice(prefix.length) + url.search;
  }
  return url.pathname + url.search;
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

  // Send request to main thread — `path` is the in-container path, so if
  // the caller used the /_container/{port}/ prefix we strip it here.
  const url = new URL(request.url);
  const path = rewriteContainerPath(url, port);
  mainPort.postMessage({
    type: 'http-request',
    requestId,
    method: request.method,
    url: request.url,
    path,
    headers,
    body,
    port,
  });

  return responsePromise;
}
