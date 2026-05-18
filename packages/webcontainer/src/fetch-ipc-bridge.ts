/**
 * Filesystem-based fetch IPC bridge for cc-wasm + other agents that
 * need to make HTTPS requests from inside a WebContainer.
 *
 * Why: the WebContainer Worker realm has no route to api.anthropic.com
 * (CORS, no real sockets). cc-wasm's bundle works around this by
 * overriding `globalThis.fetch` to write a request descriptor to
 * `<workspace>/.fetch-ipc/req-{id}.json` and poll for
 * `<workspace>/.fetch-ipc/res-{id}.json`. The HOST page does the
 * actual `fetch(url)` same-origin (typically via a dev-server proxy)
 * and writes the response back. This bridge implements the host side.
 *
 * Wire format (mirrors monorepo apps/frontend/src/services/ccWasm.ts):
 *
 *   req-<id>.json     { id, url, method, headers, bodyB64 | null }
 *   res-<id>.json     { id, statusCode, statusMessage, headers, bodyB64 }
 *   res-<id>.json     { id, error: string }                          // failure
 *
 * The bridge polls the IPC directory on a tight interval. It does NOT
 * use container.fs.watch because the watcher only fires for writes
 * routed through the public API; cc-wasm's bundle writes via the
 * worker's `fs.writeFile` which doesn't currently bubble up to the
 * JS-side watcher (the same gap that blocks HMR for kernel-side
 * writes). Polling is simple, robust, and the IPC directory is small.
 *
 * Safety: the bridge requires `allowedHosts` — only requests whose
 * hostname matches an entry are forwarded. Everything else returns
 * an `error` frame so the guest sees a clear "host not allowed".
 */

import type { WebContainer } from './webcontainer.js';

export interface FetchIpcBridgeOptions {
  /**
   * VFS path of the IPC directory. cc-wasm defaults to
   * `/home/project/.fetch-ipc`. The bridge will create the directory
   * if it doesn't exist.
   */
  ipcDir?: string;
  /**
   * Allowed request hostnames. Required — the bridge refuses any URL
   * whose hostname isn't in this list. Use `'*'` to allow everything
   * (NOT recommended outside test setups).
   */
  allowedHosts: readonly (string | '*')[];
  /**
   * Polling interval in ms. Defaults to 50 ms — short enough that
   * cc-wasm's request-fetch latency stays sub-100ms; long enough not
   * to chew CPU when idle.
   */
  pollIntervalMs?: number;
  /**
   * Override the host fetch function. Defaults to `globalThis.fetch`.
   * Tests can pass a stub.
   */
  fetchImpl?: typeof globalThis.fetch;
  /**
   * Optional logger for the bridge's diagnostics. Defaults to a no-op
   * to keep production logs clean.
   */
  log?: (msg: string) => void;
}

interface ReqFrame {
  id: number | string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  bodyB64?: string | null;
}

interface ResFrameOk {
  id: number | string;
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  bodyB64: string;
}

interface ResFrameErr {
  id: number | string;
  error: string;
}

function hostAllowed(url: string, allowed: readonly (string | '*')[]): boolean {
  if (allowed.includes('*')) return true;
  try {
    const u = new URL(url);
    return allowed.includes(u.hostname);
  } catch { return false; }
}

function b64FromBytes(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  // btoa is available in both browser and Node 16+.
  return globalThis.btoa(s);
}

function bytesFromB64(b64: string): Uint8Array {
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Wire a filesystem fetch-IPC loop onto a running WebContainer.
 * Returns a `stop()` function that clears the polling interval.
 *
 * Requests with `Host: <hostname>` not in `allowedHosts` get an error
 * response.
 */
export function createFetchIpcBridge(
  container: WebContainer,
  options: FetchIpcBridgeOptions,
): () => void {
  const ipcDir = options.ipcDir ?? '/home/project/.fetch-ipc';
  const pollMs = options.pollIntervalMs ?? 50;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const log = options.log ?? (() => { /* silent */ });
  const allowed = options.allowedHosts;
  if (!allowed || allowed.length === 0) {
    throw new Error('createFetchIpcBridge: allowedHosts is required (use ["*"] to allow all)');
  }

  // Track requests we're currently handling so we don't kick off a
  // duplicate fetch on the next poll tick.
  const inflight = new Set<string>();
  let stopped = false;

  const ensureDir = async (): Promise<void> => {
    try {
      await container.fs.readdir(ipcDir);
    } catch {
      await container.fs.mkdir(ipcDir, { recursive: true });
    }
  };

  const writeResponse = async (id: ReqFrame['id'], frame: ResFrameOk | ResFrameErr): Promise<void> => {
    const path = `${ipcDir}/res-${id}.json`;
    await container.fs.writeFile(path, JSON.stringify(frame));
  };

  const handleRequest = async (filename: string): Promise<void> => {
    const reqPath = `${ipcDir}/${filename}`;
    if (inflight.has(filename)) return;
    inflight.add(filename);
    let req: ReqFrame;
    try {
      const text = await container.fs.readFile(reqPath, 'utf-8');
      req = JSON.parse(text) as ReqFrame;
    } catch (err) {
      log(`fetch-ipc: failed to read/parse ${filename}: ${(err as Error).message}`);
      inflight.delete(filename);
      return;
    }
    // Remove the request file so the next poll doesn't re-dispatch.
    try { await container.fs.rm(reqPath); } catch { /* best-effort */ }

    if (!hostAllowed(req.url, allowed)) {
      await writeResponse(req.id, { id: req.id, error: `host not allowed: ${req.url}` });
      inflight.delete(filename);
      return;
    }
    try {
      const body = req.bodyB64 ? bytesFromB64(req.bodyB64) : undefined;
      const resp = await fetchImpl(req.url, {
        method: req.method || 'GET',
        headers: req.headers ?? {},
        body: body as BodyInit | undefined,
      });
      const buf = new Uint8Array(await resp.arrayBuffer());
      const headers: Record<string, string> = {};
      resp.headers.forEach((value, key) => { headers[key] = value; });
      await writeResponse(req.id, {
        id: req.id,
        statusCode: resp.status,
        statusMessage: resp.statusText ?? '',
        headers,
        bodyB64: b64FromBytes(buf),
      });
    } catch (err) {
      await writeResponse(req.id, { id: req.id, error: (err as Error).message ?? String(err) });
    } finally {
      inflight.delete(filename);
    }
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      const entries = await container.fs.readdir(ipcDir);
      const reqs = (entries as string[]).filter((name) =>
        name.startsWith('req-') && name.endsWith('.json'),
      );
      // Fire all in parallel — the bridge is meant to handle bursts
      // (e.g. a single cc-wasm tool call spawning N concurrent fetches).
      await Promise.all(reqs.map((r) => handleRequest(r)));
    } catch (err) {
      // Directory might not exist yet — create on demand.
      const message = (err as Error).message ?? '';
      if (/ENOENT|not found/i.test(message)) {
        try { await ensureDir(); } catch { /* try again next tick */ }
      } else {
        log(`fetch-ipc: poll tick failed: ${message}`);
      }
    }
  };

  // Fire-and-forget initial dir creation; subsequent ticks self-heal.
  ensureDir().catch(() => { /* directory will be created on first tick */ });

  const timer = setInterval(() => { void tick(); }, pollMs);
  // Browser setInterval returns a number; Node's returns a Timer
  // object with .unref(). Unref so the bridge doesn't pin Node's
  // event loop when used in a test harness.
  const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(timer);
  }

  return function stop(): void {
    stopped = true;
    clearInterval(timer);
  };
}
