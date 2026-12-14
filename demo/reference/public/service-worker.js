"use strict";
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
const sw = self;
/** Port for communicating with the main thread. */
let mainPort = null;
// -- Reconnect-after-restart machinery --
//
// Chrome idle-kills service workers (~30s without events), wiping every
// global here — including mainPort. The next container fetch restarts
// the SW but the bridge is gone. Instead of 503ing every request until
// the page reloads, ensureMainPort() asks the owning page to re-run the
// `init` handshake (it listens for `wc-sw-needs-init`) and holds the
// in-flight request until the new mainPort arrives.
const mainPortWaiters = new Set();
let lastReinitRequestAt = 0;
/** Broadcast a re-handshake request to every controlled page (throttled). */
function requestClientReinit() {
    const now = Date.now();
    if (now - lastReinitRequestAt < 2000)
        return;
    lastReinitRequestAt = now;
    sw.clients
        .matchAll({ type: 'window', includeUncontrolled: true })
        .then((clients) => {
        for (const client of clients) {
            client.postMessage({ type: 'wc-sw-needs-init' });
        }
    })
        .catch(() => { });
}
/** Resolve once mainPort is re-established; false on timeout. */
function ensureMainPort(timeoutMs) {
    if (mainPort)
        return Promise.resolve(true);
    requestClientReinit();
    return new Promise((resolve) => {
        const waiter = (ok) => {
            clearTimeout(timer);
            resolve(ok);
        };
        const timer = setTimeout(() => {
            mainPortWaiters.delete(waiter);
            resolve(false);
        }, timeoutMs);
        mainPortWaiters.add(waiter);
    });
}
/** Flush every pending ensureMainPort waiter. */
function settleMainPortWaiters(ok) {
    const waiters = [...mainPortWaiters];
    mainPortWaiters.clear();
    for (const w of waiters)
        w(ok);
}
/** Pending response resolvers, keyed by request ID. */
const pendingResponses = new Map();
let nextRequestId = 1;
/** Container port range to intercept. */
let containerPorts = new Set();
/** Base URL pattern for container preview URLs. */
let containerUrlPattern = null;
/**
 * Map of in-flight WebSocket id → originating client id. Browsers
 * cannot intercept `new WebSocket(...)` via the Service Worker the
 * way they can `fetch`, so the iframe instead constructs a shimmed
 * WebSocket (injected by the HTML prelude below) that posts
 * lifecycle messages to the SW. The SW routes them through mainPort
 * to the host's `dispatchUpgrade()` bridge, and routes replies back
 * to the originating client.
 */
const wsClientByWsId = new Map();
const ethClientByReqId = new Map();
/**
 * Inline polyfill for the Node-shaped globals user code references
 * at top level (process / Buffer / global / __filename / __dirname /
 * setImmediate). Kept minified so HTML parsing picks it up before any
 * `<script type="module">` begins evaluation.
 */
const NODE_GLOBALS_PRELUDE = '<script>' +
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
/**
 * Iframe-side `WebSocket` shim. Service Workers can intercept
 * `fetch` but NOT `new WebSocket(...)`, so Vite's HMR client (and
 * anything else that opens a WS back to the in-container dev server)
 * cannot reach the runtime by default — there's no real port
 * listening on the host page's origin.
 *
 * The shim installs a `WebSocket` constructor that:
 *   1. Decides whether the URL is container-bound (same-origin, or
 *      `ws://localhost:<container-port>`). External WSes fall through
 *      to the platform `WebSocket`.
 *   2. For container-bound URLs, posts `ws-open` to the SW with a
 *      monotonic id. The SW relays to mainPort which calls
 *      `getNetworkBridge().dispatchUpgrade(req)`. Subsequent
 *      `send`/`close` and incoming frames route through the same
 *      channel.
 *
 * MUST run before any module that constructs a WebSocket. The HMR
 * `import.meta.hot` client is module-evaluated, so injecting this
 * synchronously at `<head>` is sufficient.
 *
 * Container port is read from `location.pathname` (`/_container/<port>/...`)
 * — when present, this iframe is a preview frame and any same-origin
 * WS belongs to that container.
 */
const WEBSOCKET_SHIM_PRELUDE = '<script>' +
    '(function(g){' +
    'var sw=g.navigator&&g.navigator.serviceWorker;' +
    'if(!sw||!sw.controller)return;' +
    'var m=g.location.pathname.match(/^\\/_container\\/(\\d+)/);' +
    'var cport=m?parseInt(m[1],10):0;' +
    'if(!cport)return;' +
    'var OrigWS=g.WebSocket;' +
    'var nextId=1;var live=new Map();' +
    'sw.addEventListener("message",function(e){' +
    'var d=e.data;if(!d||typeof d.wsId!=="number")return;' +
    'var s=live.get(d.wsId);if(!s)return;' +
    'if(d.type==="ws-open-ack"){s._open(d.protocol||"");}' +
    'else if(d.type==="ws-message"){s._msg(d.data,!!d.isBinary);}' +
    'else if(d.type==="ws-close-server"){s._close(d.code||1006,d.reason||"");live.delete(d.wsId);}' +
    '});' +
    'function isLocal(u){try{var x=new URL(u,g.location.href);' +
    'if(x.protocol!=="ws:"&&x.protocol!=="wss:")return false;' +
    'if(x.host===g.location.host)return true;' +
    'if((x.hostname==="localhost"||x.hostname==="127.0.0.1")&&parseInt(x.port,10)===cport)return true;' +
    'return false;}catch(_){return false;}}' +
    'function ShimWS(url,protocols){' +
    'if(!(this instanceof ShimWS))return new ShimWS(url,protocols);' +
    'if(!isLocal(url))return new OrigWS(url,protocols);' +
    'var self=this;' +
    'self.url=String(url);self.protocol="";self.extensions="";' +
    'self.readyState=0;self.bufferedAmount=0;self.binaryType="blob";' +
    'self.onopen=null;self.onmessage=null;self.onerror=null;self.onclose=null;' +
    'self._listeners={open:[],message:[],error:[],close:[]};' +
    'self._wsId=nextId++;live.set(self._wsId,self);' +
    'sw.controller.postMessage({type:"ws-open",wsId:self._wsId,url:self.url,protocols:protocols||null,port:cport,headers:{host:g.location.host}});' +
    '}' +
    'ShimWS.CONNECTING=0;ShimWS.OPEN=1;ShimWS.CLOSING=2;ShimWS.CLOSED=3;' +
    'ShimWS.prototype.send=function(d){' +
    'if(this.readyState!==1)throw new DOMException("InvalidStateError","INVALID_STATE_ERR");' +
    'var b=d instanceof ArrayBuffer||(d&&d.buffer instanceof ArrayBuffer);' +
    'var payload=b?(d instanceof ArrayBuffer?new Uint8Array(d):new Uint8Array(d.buffer,d.byteOffset,d.byteLength)):d;' +
    'sw.controller.postMessage({type:"ws-send",wsId:this._wsId,data:payload,isBinary:b});' +
    '};' +
    'ShimWS.prototype.close=function(code,reason){' +
    'if(this.readyState>=2)return;this.readyState=2;' +
    'sw.controller.postMessage({type:"ws-close",wsId:this._wsId,code:code||1000,reason:reason||""});' +
    '};' +
    'ShimWS.prototype.addEventListener=function(t,fn){if(this._listeners[t])this._listeners[t].push(fn);};' +
    'ShimWS.prototype.removeEventListener=function(t,fn){var L=this._listeners[t];if(!L)return;var i=L.indexOf(fn);if(i>=0)L.splice(i,1);};' +
    'ShimWS.prototype._fire=function(t,ev){if(typeof this["on"+t]==="function"){try{this["on"+t](ev);}catch(_){}};for(var i=0;i<this._listeners[t].length;i++){try{this._listeners[t][i](ev);}catch(_){}}};' +
    'ShimWS.prototype._open=function(p){this.readyState=1;this.protocol=p;this._fire("open",new Event("open"));};' +
    'ShimWS.prototype._msg=function(data,isBinary){var payload=data;' +
    'if(isBinary){if(this.binaryType==="arraybuffer"){payload=(data instanceof Uint8Array)?data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength):data;}' +
    'else{payload=new Blob([data]);}}' +
    'this._fire("message",new MessageEvent("message",{data:payload}));};' +
    'ShimWS.prototype._close=function(code,reason){this.readyState=3;' +
    'this._fire("close",new CloseEvent("close",{code:code,reason:reason,wasClean:code===1000}));};' +
    'g.WebSocket=ShimWS;' +
    '})(globalThis);' +
    '</script>';
/**
 * Iframe-side EIP-1193 `window.ethereum` shim. The Service Worker
 * cannot intercept JS object access, so we install a real `ethereum`
 * provider in the iframe realm that proxies every call through the
 * SW message channel to the host. The host decides — per call —
 * whether to relay it to a real MetaMask, prompt the user, or
 * reject outright. The shim never touches the host's wallet
 * directly; it can only ask politely.
 *
 * Identity flags (`isMetaMask`, `isWebContainerProxy`) make dapps
 * that key on `isMetaMask` work transparently. `isWebContainerProxy`
 * is the giveaway for code that wants to know the truth.
 *
 * MUST run before any module that touches `window.ethereum`, so
 * we inject it alongside NODE_GLOBALS_PRELUDE + WEBSOCKET_SHIM_PRELUDE
 * at HTML response splice time.
 */
const ETHEREUM_SHIM_PRELUDE = '<script>' +
    '(function(g){' +
    'var sw=g.navigator&&g.navigator.serviceWorker;' +
    'if(!sw||!sw.controller)return;' +
    'var nextReqId=1;var pending=new Map();var listeners={};' +
    'sw.addEventListener("message",function(e){' +
    'var d=e.data;if(!d||typeof d.type!=="string")return;' +
    'if(d.type==="eth-response"){' +
    'var p=pending.get(d.reqId);if(!p)return;pending.delete(d.reqId);' +
    'if(d.error){var er=new Error(d.error.message||"eth_request failed");' +
    'er.code=d.error.code;if(d.error.data!==undefined)er.data=d.error.data;p.reject(er);}' +
    'else{p.resolve(d.result);}' +
    '}else if(d.type==="eth-event"){' +
    'var ls=listeners[d.event]||[];for(var i=0;i<ls.length;i++){try{ls[i].apply(null,d.args||[]);}catch(_){}}' +
    '}' +
    '});' +
    'function request(args){' +
    'if(!args||typeof args.method!=="string")return Promise.reject(new Error("ethereum.request requires { method: string }"));' +
    'return new Promise(function(resolve,reject){' +
    'var reqId=nextReqId++;pending.set(reqId,{resolve:resolve,reject:reject});' +
    'sw.controller.postMessage({type:"eth-request",reqId:reqId,method:args.method,params:args.params||[]});' +
    '});}' +
    'function on(ev,fn){if(typeof fn!=="function")return;(listeners[ev]||(listeners[ev]=[])).push(fn);return provider;}' +
    'function removeListener(ev,fn){var L=listeners[ev]||[];var i=L.indexOf(fn);if(i>=0)L.splice(i,1);return provider;}' +
    'var provider={isMetaMask:true,isWebContainerProxy:true,request:request,on:on,addListener:on,removeListener:removeListener,off:removeListener,' +
    'enable:function(){return request({method:"eth_requestAccounts"});},' +
    'send:function(m,p){return request({method:typeof m==="string"?m:m.method,params:p||(m&&m.params)||[]});},' +
    'sendAsync:function(payload,cb){request({method:payload.method,params:payload.params||[]}).then(function(r){cb(null,{id:payload.id,jsonrpc:"2.0",result:r});},function(e){cb(e,null);});}' +
    '};' +
    'g.ethereum=provider;' +
    '})(globalThis);' +
    '</script>';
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
/**
 * Track which client currently owns the bridge. Once a host page sends
 * `init`, only that client can re-init or send teardown — any other
 * same-origin frame trying to hijack the bridge is rejected. Without
 * this, a malicious iframe could post a fake `init` and intercept all
 * container traffic.
 */
let bridgeOwnerClientId = null;
/**
 * Validate the urlPattern regex from `init`. Reject patterns that match
 * `/` or otherwise look unsafe — a pattern like `^/?$` would route every
 * navigation through the bridge, breaking the host page entirely.
 */
function isSafeUrlPattern(src) {
    // Must compile.
    let re;
    try {
        re = new RegExp(src);
    }
    catch {
        return false;
    }
    // Must not match the host root.
    if (re.test('/') || re.test(''))
        return false;
    // Must not match common host paths that would break the page.
    for (const sample of ['/index.html', '/main.js', '/favicon.ico', '/sw.js']) {
        if (re.test(sample))
            return false;
    }
    return true;
}
sw.addEventListener('message', (event) => {
    const { data } = event;
    if (!data || typeof data !== 'object')
        return;
    switch (data.type) {
        case 'init': {
            const src = (event.source ?? null);
            const srcId = src?.id ?? null;
            if (bridgeOwnerClientId !== null && bridgeOwnerClientId !== srcId) {
                // Bridge is already owned by another client — refuse.
                // eslint-disable-next-line no-console
                console.warn('[wc-sw] init from non-owner client rejected');
                return;
            }
            bridgeOwnerClientId = srcId;
            // Main thread sends a MessagePort for bidirectional communication
            mainPort = event.ports[0];
            if (mainPort) {
                mainPort.onmessage = handleMainThreadMessage;
            }
            // Wake any container requests that were holding for a reconnect.
            settleMainPortWaiters(true);
            // Set up URL pattern for container ports.
            if (typeof data.urlPattern === 'string' && isSafeUrlPattern(data.urlPattern)) {
                containerUrlPattern = new RegExp(data.urlPattern);
            }
            else if (data.urlPattern) {
                // eslint-disable-next-line no-console
                console.warn('[wc-sw] rejected urlPattern (would intercept host paths)');
            }
            break;
        }
        case 'port-open':
        case 'port-close':
        case 'teardown': {
            // These mutate bridge state; only the bridge owner may issue them.
            const src = (event.source ?? null);
            if (bridgeOwnerClientId === null || src?.id !== bridgeOwnerClientId)
                return;
            if (data.type === 'port-open') {
                containerPorts.add(data.port);
            }
            else if (data.type === 'port-close') {
                containerPorts.delete(data.port);
            }
            else {
                mainPort = null;
                containerPorts.clear();
                pendingResponses.clear();
                wsClientByWsId.clear();
                bridgeOwnerClientId = null;
                // A torn-down bridge will not reconnect — fail the waiters.
                settleMainPortWaiters(false);
            }
            break;
        }
        case 'ws-open':
        case 'ws-send':
        case 'ws-close': {
            if (!mainPort)
                break;
            if (data.type === 'ws-open' && event.source && 'id' in event.source) {
                wsClientByWsId.set(data.wsId, event.source.id);
            }
            mainPort.postMessage(data);
            break;
        }
        case 'eth-request': {
            if (!mainPort)
                break;
            // Track which iframe owns each reqId so eth-response routes
            // back to the right client. Without this, responses get
            // broadcast and any iframe seeing them resolves promises
            // it didn't own.
            if (event.source && 'id' in event.source) {
                ethClientByReqId.set(data.reqId, event.source.id);
            }
            mainPort.postMessage(data);
            break;
        }
    }
});
/**
 * Handle messages from the main thread (HTTP responses + WS frames).
 */
function handleMainThreadMessage(event) {
    const data = event.data;
    if (data.type === 'eth-response') {
        const clientId = ethClientByReqId.get(data.reqId);
        ethClientByReqId.delete(data.reqId);
        if (!clientId)
            return;
        sw.clients.get(clientId).then((c) => {
            if (c)
                c.postMessage(data);
        }).catch(() => { });
        return;
    }
    if (data.type === 'eth-event') {
        // Provider events (accountsChanged / chainChanged / disconnect)
        // are broadcast — every registered iframe listener should hear
        // them. Route to every container-owned client we've seen.
        const targets = new Set();
        for (const id of ethClientByReqId.values())
            targets.add(id);
        for (const id of wsClientByWsId.values())
            targets.add(id);
        targets.forEach((id) => {
            sw.clients.get(id).then((c) => { if (c)
                c.postMessage(data); }).catch(() => { });
        });
        return;
    }
    if (data.type === 'ws-open-ack' || data.type === 'ws-message' || data.type === 'ws-close-server') {
        const clientId = wsClientByWsId.get(data.wsId);
        if (!clientId)
            return;
        sw.clients.get(clientId).then((c) => {
            if (c)
                c.postMessage(data);
        }).catch(() => { });
        if (data.type === 'ws-close-server') {
            wsClientByWsId.delete(data.wsId);
        }
        return;
    }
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
            let body = null;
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
                    const prelude = NODE_GLOBALS_PRELUDE + WEBSOCKET_SHIM_PRELUDE + ETHEREUM_SHIM_PRELUDE;
                    // Splice after the opening <head> or at the top.
                    let html = data.body;
                    const headIdx = html.search(/<head[^>]*>/i);
                    if (headIdx >= 0) {
                        const openEnd = html.indexOf('>', headIdx) + 1;
                        html = html.slice(0, openEnd) + prelude + html.slice(openEnd);
                    }
                    else {
                        html = prelude + html;
                    }
                    body = new TextEncoder().encode(html);
                }
                else {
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
async function resolvePort(event) {
    const url = new URL(event.request.url);
    const direct = extractContainerPort(url);
    if (direct !== null)
        return direct;
    if (event.clientId) {
        try {
            const client = await sw.clients.get(event.clientId);
            if (client) {
                const clientUrl = new URL(client.url);
                const m = clientUrl.pathname.match(/^\/_container\/(\d+)(?:\/|$)/);
                if (m)
                    return parseInt(m[1], 10);
            }
        }
        catch { /* client may have been revoked */ }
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
        // handleContainerRequest waits for a bridge reconnect when the SW
        // was restarted (idle-killed) and mainPort is not re-established yet.
        event.respondWith(handleContainerRequest(event.request, direct));
        return;
    }
    // Check clientId only if the request is same-origin — cross-
    // origin subresource requests can't belong to a same-origin
    // container iframe's document.
    if (!event.clientId || url.origin !== sw.location.origin)
        return;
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
        }
        catch {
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
function extractContainerPort(url) {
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
        if (containerPorts.has(p))
            return p;
    }
    if (containerUrlPattern && containerUrlPattern.test(url.href)) {
        const m = url.hostname.match(/^(\d+)\./);
        if (m)
            return parseInt(m[1], 10);
    }
    return null;
}
/**
 * Rewrite the incoming URL so the container sees the path as if it were
 * served at the port root. For path-prefix form we strip `/_container/{p}`.
 */
function rewriteContainerPath(url, port) {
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
async function handleContainerRequest(request, port) {
    if (!mainPort) {
        // The SW was likely idle-killed and restarted, wiping mainPort.
        // Ask the owning page to re-handshake and hold this request briefly
        // instead of failing it outright — a reconnect takes ~ms.
        const reconnected = await ensureMainPort(8000);
        if (!reconnected) {
            return new Response('Service Worker not connected', { status: 503 });
        }
    }
    // Capture locally — TS can't narrow the module-level binding across
    // the awaits above, and a post-reconnect postMessage is what we want.
    const bridge = mainPort;
    if (!bridge) {
        return new Response('Service Worker not connected', { status: 503 });
    }
    const requestId = nextRequestId++;
    // Read request body if present
    let body = null;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        try {
            body = await request.text();
        }
        catch {
            // No body
        }
    }
    // Convert headers to plain object
    const headers = {};
    request.headers.forEach((value, key) => {
        headers[key] = value;
    });
    // Create a promise that will be resolved when the response arrives
    const responsePromise = new Promise((resolve, reject) => {
        pendingResponses.set(requestId, { resolve, reject });
        // Timeout after 30 seconds
        setTimeout(() => {
            if (pendingResponses.has(requestId)) {
                pendingResponses.delete(requestId);
                resolve(new Response('Gateway Timeout', { status: 504 }));
            }
        }, 30000);
    });
    // Send request to main thread — `path` is the in-container path, so if
    // the caller used the /_container/{port}/ prefix we strip it here.
    const url = new URL(request.url);
    const path = rewriteContainerPath(url, port);
    bridge.postMessage({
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
//# sourceMappingURL=service-worker.js.map