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
      // Encode the body as a Uint8Array before handing it to
      // Response. Chrome's <script type="module"> / import()
      // loader rejects SW-synthesized responses whose body arrived
      // as a string with "Failed to fetch dynamically imported
      // module" even though plain fetch succeeds. Binary bodies
      // behave like real network responses.
      let body: BodyInit | null = null;
      if (data.body != null) {
        // HTML responses get a prelude <script> that defines the
        // Node globals user code sometimes references at top
        // level: __filename, __dirname, process, Buffer, global.
        // Vite's @vitejs/plugin-react Fast Refresh client uses
        // `"file://" + __filename` in the HMR import helper it
        // injects into every JSX module, so without the prelude
        // every user JSX file blows up with "__filename is not
        // defined" before its component code runs.
        const ct = (data.headers && (data.headers['content-type'] || data.headers['Content-Type'])) || '';
        const isHtml = typeof ct === 'string' && ct.toLowerCase().includes('text/html');
        if (isHtml && typeof data.body === 'string') {
          // Prelude mirrors the esbuild-stub polyfillBanner.
          // Kept inline + minified so HTML responses pick up the
          // shim before any user <script type="module"> runs. We
          // can't use a separate .js file because we want the
          // script to execute synchronously before module
          // evaluation kicks off.
          const prelude =
            '<script>' +
            '(function(g){' +
            "if(typeof g.Buffer==='undefined')g.Buffer={alloc:n=>new Uint8Array(n),allocUnsafe:n=>new Uint8Array(n),from:(x,e)=>{if(typeof x==='string'){if(e==='base64'){const b=atob(x);const o=new Uint8Array(b.length);for(let i=0;i<b.length;i++)o[i]=b.charCodeAt(i);return o;}if(e==='hex'){const o=new Uint8Array(x.length/2);for(let i=0;i<o.length;i++)o[i]=parseInt(x.substr(i*2,2),16);return o;}return new TextEncoder().encode(x);}return new Uint8Array(x);},isBuffer:x=>x instanceof Uint8Array,byteLength:s=>typeof s==='string'?new TextEncoder().encode(s).length:s.length,concat:a=>{let t=0;for(const b of a)t+=b.length;const o=new Uint8Array(t);let p=0;for(const b of a){o.set(b,p);p+=b.length}return o}};" +
            "if(typeof g.process==='undefined')g.process={env:{},argv:[],nextTick:(f,...a)=>Promise.resolve().then(()=>f(...a)),platform:'browser',browser:!0,version:'v18.0.0',versions:{node:'18.0.0'},arch:'x64',cwd:()=>'/',chdir:()=>{},exit:()=>{},on:()=>{},emit:()=>!1,stdout:{write:s=>{console.log(s);return!0}},stderr:{write:s=>{console.error(s);return!0}},hrtime:{bigint:()=>BigInt(Math.floor(performance.now()*1e6))}};" +
            "if(typeof g.global==='undefined')g.global=g;" +
            "if(typeof g.__filename==='undefined')g.__filename='/index.js';" +
            "if(typeof g.__dirname==='undefined')g.__dirname='/';" +
            "if(typeof g.setImmediate==='undefined')g.setImmediate=(f,...a)=>setTimeout(f,0,...a);" +
            "if(typeof g.clearImmediate==='undefined')g.clearImmediate=clearTimeout;" +
            '})(globalThis);' +
            '</script>';
          // Splice after the opening <head> or at the top.
          let html = data.body as string;
          const headIdx = html.search(/<head[^>]*>/i);
          if (headIdx >= 0) {
            const openEnd = html.indexOf('>', headIdx) + 1;
            html = html.slice(0, openEnd) + prelude + html.slice(openEnd);
          } else {
            html = prelude + html;
          }
          body = new TextEncoder().encode(html);
        } else {
          body = typeof data.body === 'string'
            ? new TextEncoder().encode(data.body)
            : data.body;
        }
      }
      const response = new Response(body, {
        status: data.status || 200,
        statusText: data.statusText || 'OK',
        headers,
      });

      pending.resolve(response);
    }
  }
}

// -- Fetch interception --

/**
 * Resolve the port a request should be routed to. Besides the URL
 * itself, the SW also looks at the *client* that issued the
 * request — if the client's page URL is `/_container/{port}/…`,
 * then any subresource fetches (even ones written as root-absolute
 * paths like `/src/main.jsx` or `/@vite/client`) belong to that
 * same container port. Without this a Vite app loaded into the
 * iframe would make its `<script src="/src/main.jsx">` fetch
 * against the HOST origin's root — which is either a 404 or the
 * host SPA's index, not the container's dev server.
 */
async function resolvePort(event: FetchEvent): Promise<number | null> {
  const url = new URL(event.request.url);
  const direct = extractContainerPort(url);
  if (direct !== null) return direct;

  if (event.clientId) {
    try {
      const client = await sw.clients.get(event.clientId);
      if (client) {
        const clientUrl = new URL(client.url);
        const m = clientUrl.pathname.match(/^\/_container\/(\d+)(?:\/|$)/);
        if (m) return parseInt(m[1], 10);
      }
    } catch { /* client may have been revoked */ }
  }
  return null;
}

sw.addEventListener('fetch', (event) => {
  // Cheap URL-level port check runs first. If THIS URL clearly
  // belongs to a container (`/_container/<port>/…`), claim it and
  // respondWith. Otherwise we need the client id to decide —
  // resolvePort does an async clients.get(), and once a fetch
  // handler reads event.clientId inside respondWith it's committed
  // to responding. To avoid "Failed to fetch" on every unrelated
  // request, check cheaply first; only go async for requests where
  // the client might be a container iframe.
  const url = new URL(event.request.url);
  const direct = extractContainerPort(url);
  if (direct !== null) {
    event.respondWith(
      mainPort
        ? handleContainerRequest(event.request, direct)
        : Promise.resolve(new Response('Service Worker not connected', { status: 503 }))
    );
    return;
  }
  // Check clientId only if the request is same-origin — cross-
  // origin subresource requests can't belong to a same-origin
  // container iframe's document.
  if (!event.clientId || url.origin !== sw.location.origin) return;
  event.respondWith((async () => {
    try {
      const port = await resolvePort(event);
      if (port === null || !mainPort) {
        // Not ours — fall back to network. Rethrow as Response
        // to avoid the "Uncaught (in promise) TypeError: Failed
        // to fetch" pattern polluting the console when the
        // network itself errors.
        return await fetch(event.request);
      }
      return handleContainerRequest(event.request, port);
    } catch {
      // Network error on passthrough — mirror browser default.
      return new Response('', { status: 504, statusText: 'Gateway Timeout' });
    }
  })());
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
