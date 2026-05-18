/**
 * Browser-side proxy for a server-resident WebContainer. Exposes a
 * subset of the `WebContainer` API surface (mount / fs.* / spawn /
 * on('server-ready') / teardown) and routes each call to a Node-side
 * `NodeRpcServer` over a single WebSocket.
 *
 * The returned object is intentionally a SUBSET — the goal is "thin
 * client, heavy server" not "drop-in WebContainer". Code that wants
 * `previewUrl()` or `getPersistence()` should use the in-realm
 * WebContainer directly.
 *
 * Runtime targets:
 *   - Browsers (uses the platform WebSocket).
 *   - Node ≥18 (also has globalThis.WebSocket since Node 21, and the
 *     `ws` package's WebSocket implements the same surface for older
 *     Node). The class accepts a `WebSocket` factory to keep this file
 *     dependency-free.
 */

import {
  decodeBinaryFrame,
  encodeBinaryFrame,
  type ClientRequest,
  type ServerFrame,
  type ServerEvent,
  type ServerResponse,
} from './remote-protocol.js';

/** The subset of `globalThis.WebSocket` we depend on. */
export interface WebSocketLike {
  readonly readyState: number;
  /** binaryType controls how MessageEvent.data is delivered for
   *  binary frames. We need 'arraybuffer' so we can JSON-parse the
   *  header without Blob async hops. Both platform WebSocket and the
   *  `ws` package expose this. */
  binaryType: 'blob' | 'arraybuffer';
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: 'error', listener: () => void): void;
  addEventListener(
    type: 'message',
    listener: (ev: { data: unknown }) => void
  ): void;
}

export interface RemoteClientOptions {
  /**
   * Override the WebSocket constructor. Defaults to `globalThis.WebSocket`.
   * Pass `ws.WebSocket` (or `import('ws')`) when running on older Node
   * where the platform global isn't available.
   */
  WebSocket?: new (url: string, protocols?: string | string[]) => WebSocketLike;
}

// ─── Public surface ─────────────────────────────────────────────────

export interface RemoteFs {
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface RemoteProcess {
  /** Stream of UTF-8 chunks from stdout/stderr (multiplexed, like WebContainer). */
  output: ReadableStream<string>;
  /** Resolves with the exit code once the process terminates. */
  exit: Promise<number>;
  /** Sends a kill request to the server. */
  kill(): void;
  /**
   * Write to the process's stdin. Frames are sent fire-and-forget on
   * binary WS frames (no per-keystroke round-trip). `end()` signals
   * EOF; subsequent `write()` calls throw.
   */
  stdin: {
    write(chunk: string | Uint8Array): Promise<void>;
    end(): Promise<void>;
  };
}

export interface RemoteContainer {
  readonly fs: RemoteFs;
  mount(tree: unknown, options?: { mountPoint?: string }): Promise<void>;
  spawn(
    command: string,
    args?: string[],
    options?: { cwd?: string; env?: Record<string, string> }
  ): Promise<RemoteProcess>;
  /**
   * `server-ready` is fired when the server-resident container binds a
   * port. `guestUrl` is what the kernel-internal URL looks like
   * (`http://localhost:PORT`) — informational. `hostUrl` is the URL the
   * host's preview transport bound on, when available; thin clients
   * fetch / iframe THIS one. `hostUrl` is undefined when the server
   * isn't running a preview transport (pure-protocol mode).
   */
  on(
    event: 'server-ready',
    listener: (port: number, guestUrl: string, hostUrl: string | undefined) => void,
  ): () => void;
  on(event: 'port', listener: (port: number, type: 'open' | 'close', url: string) => void): () => void;
  on(event: 'error', listener: (err: { message: string }) => void): () => void;
  /** Close the underlying WebSocket and tear down the server-side container. */
  close(): Promise<void>;
}

/**
 * Connect to a remote container. Resolves once the WebSocket is open
 * and the server has sent its protocol greeting.
 */
export async function connectRemoteContainer(
  url: string,
  options: RemoteClientOptions = {}
): Promise<RemoteContainer> {
  const Ctor =
    options.WebSocket ??
    (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!Ctor) {
    throw new Error(
      'connectRemoteContainer: no WebSocket available — pass options.WebSocket'
    );
  }

  const ws = new Ctor(url);
  // Switch the platform's default Blob-mode for binary frames so we
  // can synchronously inspect the multipart header. No-op on Node's
  // `ws` package, which always delivers Buffer/ArrayBuffer.
  try { ws.binaryType = 'arraybuffer'; } catch { /* not all impls allow set */ }
  const transport = new Transport(ws);
  await transport.opened;

  return new RemoteContainerImpl(transport);
}

// ─── Internals ──────────────────────────────────────────────────────

type DistributiveOmit<T, K extends keyof never> = T extends unknown
  ? Omit<T, K>
  : never;

/**
 * A response paired with its optional binary payload. The payload
 * is non-empty only for binary-frame responses (today: fs.readFile).
 */
export interface ResponseWithPayload {
  response: ServerResponse;
  payload: Uint8Array;
}

/**
 * An event paired with its optional binary payload (today:
 * process.output). Empty payload for text-frame events.
 */
type EventWithPayload<E extends ServerEvent = ServerEvent> = {
  event: E;
  payload: Uint8Array;
};

class Transport {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: ResponseWithPayload) => void; reject: (e: Error) => void }
  >();
  private eventListeners = new Map<string, Set<(ev: EventWithPayload) => void>>();
  readonly opened: Promise<void>;
  private closed = false;

  constructor(private ws: WebSocketLike) {
    this.opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', () => {
        if (this.closed) return;
        reject(new Error('WebSocket error before open'));
      });
    });
    ws.addEventListener('message', (ev) => this.handle(ev.data));
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) {
        p.reject(new Error('connection closed'));
      }
      this.pending.clear();
    });
  }

  /**
   * Text-frame request. Distributive Omit so each member of the
   * discriminated union keeps its own shape after stripping `id`.
   */
  send<T extends ClientRequest & { id: number }>(
    req: DistributiveOmit<T, 'id'>
  ): Promise<ResponseWithPayload> {
    if (this.closed) {
      return Promise.reject(new Error('transport closed'));
    }
    const id = this.nextId++;
    const frame = { ...req, id } as ClientRequest;
    return new Promise<ResponseWithPayload>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify(frame)); }
      catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Binary-frame request: the header is a ClientRequest, payload is
   * the bulk bytes (file contents, stdin chunk, etc.). When the request
   * type has an `id` field the caller will get a Promise; for the
   * fire-and-forget kinds (spawn.stdin, spawn.stdin-end) the returned
   * Promise resolves immediately with a sentinel response.
   */
  sendBinary<T extends ClientRequest>(
    req: DistributiveOmit<T, 'id'> & Partial<{ id: number }>,
    payload: Uint8Array,
    expectResponse: boolean,
  ): Promise<ResponseWithPayload> {
    if (this.closed) {
      return Promise.reject(new Error('transport closed'));
    }
    const id = expectResponse ? this.nextId++ : -1;
    const header =
      expectResponse ? { ...req, id } : req;
    const frame = encodeBinaryFrame(header, payload);
    if (!expectResponse) {
      try { this.ws.send(frame); } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
      // Fire-and-forget: pretend it succeeded with empty payload.
      return Promise.resolve({
        response: { kind: 'response', id: -1, ok: true },
        payload: new Uint8Array(0),
      });
    }
    return new Promise<ResponseWithPayload>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(frame); }
      catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  onEvent<E extends ServerEvent['kind']>(
    kind: E,
    fn: (ev: EventWithPayload<Extract<ServerEvent, { kind: E }>>) => void,
  ): () => void {
    let set = this.eventListeners.get(kind);
    if (!set) {
      set = new Set();
      this.eventListeners.set(kind, set);
    }
    set.add(fn as (ev: EventWithPayload) => void);
    return () => set!.delete(fn as (ev: EventWithPayload) => void);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }

  private handle(raw: unknown): void {
    // Binary frame: decode the envelope.
    if (raw instanceof ArrayBuffer || (ArrayBuffer.isView(raw) && !(typeof raw === 'string'))) {
      const bytes =
        raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(
              (raw as ArrayBufferView).buffer,
              (raw as ArrayBufferView).byteOffset,
              (raw as ArrayBufferView).byteLength,
            );
      let decoded: { header: unknown; payload: Uint8Array };
      try { decoded = decodeBinaryFrame(bytes); }
      catch { return; }
      this.routeFrame(decoded.header as ServerFrame, decoded.payload);
      return;
    }
    // Text frame: pure JSON, empty payload.
    const text = typeof raw === 'string' ? raw : null;
    if (text == null) return;
    let frame: ServerFrame;
    try { frame = JSON.parse(text); } catch { return; }
    this.routeFrame(frame, new Uint8Array(0));
  }

  private routeFrame(frame: ServerFrame, payload: Uint8Array): void {
    if (frame.kind === 'response') {
      const p = this.pending.get(frame.id);
      if (!p) return; // unknown id (or id=0 greeting)
      this.pending.delete(frame.id);
      p.resolve({ response: frame, payload });
      return;
    }
    // ServerEvent
    const set = this.eventListeners.get(frame.kind);
    if (set) {
      for (const fn of set) {
        try { (fn as (e: EventWithPayload) => void)({ event: frame, payload }); }
        catch { /* swallow */ }
      }
    }
  }
}

/**
 * Per-pid record for in-flight process events. The server may push
 * `process.output` and even `process.exit` BEFORE the spawn ack reaches
 * the client (synchronous shell builtins like `echo` complete inline),
 * so we always have to be ready to buffer. Once the consumer's `spawn`
 * call awaits the ack and binds the stream controller, we drain the
 * buffer in order, then forward future events directly.
 */
interface ProcessRecord {
  output: string[];
  /** Set when `process.exit` arrives. Buffered if no consumer yet. */
  exitCode: number | null;
  /** Bound when spawn() resolves and the consumer takes ownership. */
  onChunk: ((s: string) => void) | null;
  onExit: ((code: number) => void) | null;
}

class RemoteContainerImpl implements RemoteContainer {
  readonly fs: RemoteFs;
  private uiListeners = {
    'server-ready': new Set<(port: number, guestUrl: string, hostUrl: string | undefined) => void>(),
    port: new Set<(port: number, type: 'open' | 'close', url: string) => void>(),
    error: new Set<(err: { message: string }) => void>(),
  };
  private detachers: Array<() => void> = [];
  private procs = new Map<number, ProcessRecord>();

  private getOrCreateProc(pid: number): ProcessRecord {
    let rec = this.procs.get(pid);
    if (!rec) {
      rec = { output: [], exitCode: null, onChunk: null, onExit: null };
      this.procs.set(pid, rec);
    }
    return rec;
  }

  constructor(private transport: Transport) {
    // Event fan-out: subscribe each wire event kind, dispatch to all
    // user-side listeners registered via `on()`.
    this.detachers.push(
      transport.onEvent('event.server-ready', ({ event }) => {
        for (const fn of this.uiListeners['server-ready']) {
          fn(event.port, event.url, event.hostUrl);
        }
      })
    );
    this.detachers.push(
      transport.onEvent('event.port', ({ event }) => {
        for (const fn of this.uiListeners.port) fn(event.port, event.type, event.url);
      })
    );
    this.detachers.push(
      transport.onEvent('event.error', ({ event }) => {
        for (const fn of this.uiListeners.error) fn({ message: event.message });
      })
    );
    // Process output: bytes ride on the binary frame; the header's
    // `text` flag tells us how to decode for the consumer's stream.
    this.detachers.push(
      transport.onEvent('process.output', ({ event, payload }) => {
        const rec = this.getOrCreateProc(event.pid);
        const text = event.text
          ? new TextDecoder('utf-8').decode(payload)
          : new TextDecoder('utf-8', { fatal: false }).decode(payload);
        if (rec.onChunk) rec.onChunk(text);
        else rec.output.push(text);
      })
    );
    this.detachers.push(
      transport.onEvent('process.exit', ({ event }) => {
        const rec = this.getOrCreateProc(event.pid);
        if (rec.onExit) rec.onExit(event.code);
        else rec.exitCode = event.code;
      })
    );

    const t = this.transport;
    this.fs = {
      async writeFile(path: string, data: string | Uint8Array): Promise<void> {
        // File contents ride on a binary frame — no base64 bloat.
        const isText = typeof data === 'string';
        const bytes = isText ? new TextEncoder().encode(data) : data;
        const res = await t.sendBinary(
          { kind: 'fs.writeFile', path, text: isText },
          bytes,
          /* expectResponse */ true,
        );
        ensureOk(res.response);
      },
      async readFile(path: string, encoding?: 'utf-8'): Promise<Uint8Array | string> {
        const res = await t.send({ kind: 'fs.readFile', path });
        ensureOk(res.response);
        // The server sends the file bytes as the binary frame's payload;
        // res.payload carries them with zero base64 overhead.
        return encoding === 'utf-8'
          ? new TextDecoder('utf-8').decode(res.payload)
          : new Uint8Array(res.payload);
      },
      async readdir(path: string): Promise<string[]> {
        const res = await t.send({ kind: 'fs.readdir', path });
        ensureOk(res.response);
        return res.response.result as string[];
      },
      async mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
        const res = await t.send({
          kind: 'fs.mkdir',
          path,
          recursive: !!options?.recursive,
        });
        ensureOk(res.response);
      },
      async rm(path: string, options?: { recursive?: boolean }): Promise<void> {
        const res = await t.send({
          kind: 'fs.rm',
          path,
          recursive: !!options?.recursive,
        });
        ensureOk(res.response);
      },
      async rename(from: string, to: string): Promise<void> {
        const res = await t.send({ kind: 'fs.rename', from, to });
        ensureOk(res.response);
      },
    } as RemoteFs;
  }

  async mount(tree: unknown, options?: { mountPoint?: string }): Promise<void> {
    const res = await this.transport.send({
      kind: 'mount',
      tree,
      mountPoint: options?.mountPoint,
    });
    ensureOk(res.response);
  }

  async spawn(
    command: string,
    args: string[] = [],
    options: { cwd?: string; env?: Record<string, string> } = {}
  ): Promise<RemoteProcess> {
    const res = await this.transport.send({
      kind: 'spawn',
      command,
      args,
      cwd: options.cwd,
      env: options.env,
    });
    ensureOk(res.response);
    const { pid } = res.response.result as { pid: number };

    // Claim the per-pid record. It may already contain buffered chunks
    // or even a recorded exit code if the server's `pumpProcess`
    // outran the response we just awaited (synchronous shell builtins
    // like `echo` complete inside a single tick).
    const rec = this.getOrCreateProc(pid);

    let controller!: ReadableStreamDefaultController<string>;
    const output = new ReadableStream<string>({
      start: (c) => {
        controller = c;
        // Drain anything buffered before the consumer took ownership.
        for (const chunk of rec.output) {
          try { controller.enqueue(chunk); } catch { /* stream cancelled */ }
        }
        rec.output.length = 0;
        // If exit already arrived, close immediately (after the buffered
        // chunks have been enqueued). The exit Promise below resolves
        // synchronously in this case via the recorded exitCode.
        if (rec.exitCode !== null) {
          try { controller.close(); } catch { /* already closed */ }
        }
      },
    });

    // Bind future-arrival handlers. These run for events received from
    // this point onward (the buffered ones already drained above).
    rec.onChunk = (text: string) => {
      try { controller.enqueue(text); } catch { /* stream cancelled */ }
    };

    const exit = new Promise<number>((resolve) => {
      if (rec.exitCode !== null) {
        // Already arrived — resolve next tick so the consumer can wire
        // up `await proc.exit` before it fires.
        const code = rec.exitCode;
        queueMicrotask(() => {
          this.procs.delete(pid);
          resolve(code);
        });
        return;
      }
      rec.onExit = (code: number) => {
        try { controller.close(); } catch { /* already closed */ }
        this.procs.delete(pid);
        resolve(code);
      };
    });

    let stdinClosed = false;
    return {
      output,
      exit,
      kill: () => {
        this.transport.send({ kind: 'spawn.kill', pid }).catch(() => {
          // Server already gone — fine.
        });
      },
      stdin: {
        write: async (chunk: string | Uint8Array): Promise<void> => {
          if (stdinClosed) throw new Error('stdin is closed');
          const isText = typeof chunk === 'string';
          const bytes = isText ? new TextEncoder().encode(chunk) : chunk;
          await this.transport.sendBinary(
            { kind: 'spawn.stdin', pid, text: isText },
            bytes,
            /* expectResponse */ false,
          );
        },
        end: async (): Promise<void> => {
          if (stdinClosed) return;
          stdinClosed = true;
          // Fire-and-forget: header-only frame, no ack.
          await this.transport.sendBinary(
            { kind: 'spawn.stdin-end', pid },
            new Uint8Array(0),
            /* expectResponse */ false,
          );
        },
      },
    };
  }

  on(event: 'server-ready', listener: (port: number, guestUrl: string, hostUrl: string | undefined) => void): () => void;
  on(event: 'port', listener: (port: number, type: 'open' | 'close', url: string) => void): () => void;
  on(event: 'error', listener: (err: { message: string }) => void): () => void;
  on(event: 'server-ready' | 'port' | 'error', listener: (...args: never[]) => void): () => void {
    // The maps' value types are narrower than the runtime arg shape;
    // the cast funnels them into the right bucket.
    (this.uiListeners[event] as Set<unknown>).add(listener as unknown);
    return () => (this.uiListeners[event] as Set<unknown>).delete(listener as unknown);
  }

  async close(): Promise<void> {
    for (const d of this.detachers) {
      try { d(); } catch { /* ignore */ }
    }
    this.detachers = [];
    this.transport.close();
  }
}

// ─── Helpers ────────────────────────────────────────────────────────

function ensureOk(res: ServerResponse): asserts res is ServerResponse & { ok: true } {
  if (!res.ok) throw new Error(res.error ?? 'remote container error');
}

function bytesToBase64(bytes: Uint8Array): string {
  // Browsers don't have Buffer; build base64 by chunked btoa.
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  if (typeof btoa === 'function') return btoa(s);
  // Node fallback.
  return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(s: string): Uint8Array {
  if (typeof atob === 'function') {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(s, 'base64'));
}
