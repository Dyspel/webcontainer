/**
 * Typed request/response + event RPC over a MessagePort.
 *
 * Design goals:
 *   - Usable across any pair of linked MessagePorts (iframe ⇄ parent,
 *     Worker ⇄ main thread).
 *   - Request/response: every `send(method, payload)` resolves with the
 *     peer's reply, or rejects with its error.
 *   - Streams / ports: callers pass transferables alongside the payload;
 *     we forward them on the underlying postMessage call.
 *   - Events: the peer can `emit(topic, payload)`; listeners registered
 *     with `on(topic, cb)` fire on every matching event.
 *
 * Wire format:
 *   request   : { kind: 'req', id, method, payload }
 *   response  : { kind: 'res', id, ok: true, value } | { kind: 'res', id, ok: false, error }
 *   event     : { kind: 'evt', topic, payload }
 *   hello     : { kind: 'hello' }   (see negotiate() below)
 *   hello-ack : { kind: 'hello-ack' }
 */

export type RpcEnvelope =
  | { kind: 'req'; id: number; method: string; payload: unknown }
  | { kind: 'res'; id: number; ok: true; value: unknown }
  | { kind: 'res'; id: number; ok: false; error: { message: string; stack?: string } }
  | { kind: 'evt'; topic: string; payload: unknown }
  | { kind: 'hello' }
  | { kind: 'hello-ack' };

type Handler = (payload: unknown) => unknown | Promise<unknown>;
type Listener = (payload: unknown) => void;

/**
 * Minimal postMessage-compatible interface so we can back the RPC with
 * either a MessagePort, a Worker, or a mock in tests.
 */
export interface PortLike {
  postMessage(data: unknown, transfer?: Transferable[]): void;
  addEventListener(event: 'message', listener: (e: MessageEvent) => void): void;
  removeEventListener(event: 'message', listener: (e: MessageEvent) => void): void;
  start?(): void;
  close?(): void;
}

export class Rpc {
  private port: PortLike;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private methods = new Map<string, Handler>();
  private listeners = new Map<string, Set<Listener>>();
  private closed = false;
  private onMessage = (e: MessageEvent) => this.handle(e.data);

  constructor(port: PortLike) {
    this.port = port;
    this.port.addEventListener('message', this.onMessage);
    this.port.start?.();
  }

  /** Register a handler for `send(method, …)` calls from the peer. */
  handle(methodOrData: string | unknown, fn?: Handler): void {
    if (typeof methodOrData === 'string' && fn) {
      this.methods.set(methodOrData, fn);
      return;
    }
    this.dispatch(methodOrData);
  }

  /** Subscribe to peer-side `emit(topic, …)` events. */
  on(topic: string, listener: Listener): () => void {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    set.add(listener);
    return () => set!.delete(listener);
  }

  /** Request/response. Resolves with peer's reply, rejects on peer error. */
  send<T = unknown>(method: string, payload?: unknown, transfer?: Transferable[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('RPC channel closed'));
    const id = this.nextId++;
    const envelope: RpcEnvelope = { kind: 'req', id, method, payload };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.port.postMessage(envelope, transfer ?? []);
    });
  }

  /** Fire-and-forget event to the peer. */
  emit(topic: string, payload?: unknown, transfer?: Transferable[]): void {
    if (this.closed) return;
    const envelope: RpcEnvelope = { kind: 'evt', topic, payload };
    this.port.postMessage(envelope, transfer ?? []);
  }

  /** Close the channel; pending requests reject. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) {
      reject(new Error('RPC channel closed'));
    }
    this.pending.clear();
    this.methods.clear();
    this.listeners.clear();
    this.port.removeEventListener('message', this.onMessage);
    this.port.close?.();
  }

  // -- wire handling --------------------------------------------------------

  private dispatch(data: unknown): void {
    if (!isEnvelope(data)) return;
    switch (data.kind) {
      case 'req':
        this.handleRequest(data);
        return;
      case 'res':
        this.handleResponse(data);
        return;
      case 'evt':
        this.handleEvent(data);
        return;
      case 'hello':
      case 'hello-ack':
        // Negotiation frames are handled by negotiate() before Rpc takes
        // ownership of the channel; ignore them once we're live.
        return;
    }
  }

  private async handleRequest(
    env: Extract<RpcEnvelope, { kind: 'req' }>
  ): Promise<void> {
    const handler = this.methods.get(env.method);
    if (!handler) {
      this.reply(env.id, false, {
        message: `Unknown RPC method: ${env.method}`,
      });
      return;
    }
    try {
      const value = await handler(env.payload);
      this.reply(env.id, true, value);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      this.reply(env.id, false, { message, stack });
    }
  }

  private handleResponse(env: Extract<RpcEnvelope, { kind: 'res' }>): void {
    const entry = this.pending.get(env.id);
    if (!entry) return;
    this.pending.delete(env.id);
    if (env.ok) {
      entry.resolve(env.value);
    } else {
      const e = new Error(env.error.message);
      if (env.error.stack) e.stack = env.error.stack;
      entry.reject(e);
    }
  }

  private handleEvent(env: Extract<RpcEnvelope, { kind: 'evt' }>): void {
    const set = this.listeners.get(env.topic);
    if (!set) return;
    for (const l of [...set]) {
      try { l(env.payload); } catch (e) { console.error('[rpc] listener threw', e); }
    }
  }

  private reply(id: number, ok: boolean, valueOrError: unknown): void {
    const envelope: RpcEnvelope = ok
      ? { kind: 'res', id, ok: true, value: valueOrError }
      : { kind: 'res', id, ok: false, error: valueOrError as { message: string; stack?: string } };
    this.port.postMessage(envelope);
  }
}

function isEnvelope(d: unknown): d is RpcEnvelope {
  if (!d || typeof d !== 'object') return false;
  const k = (d as { kind?: unknown }).kind;
  return k === 'req' || k === 'res' || k === 'evt' || k === 'hello' || k === 'hello-ack';
}

/**
 * Wait for the peer to complete a three-way hello. Used during iframe
 * bootstrap to make sure the guest is alive and listening before any
 * real RPC traffic flows.
 *
 * Side that calls `initiate: true` sends `hello`; the other side replies
 * with `hello-ack`. Initiator then sends `hello-ack` so both sides know
 * the other has observed the channel.
 */
export function negotiate(
  port: PortLike,
  options: { initiate: boolean; timeoutMs?: number } = { initiate: false }
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      port.removeEventListener('message', listener);
      reject(new Error(`RPC negotiation timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const listener = (e: MessageEvent) => {
      if (done) return;
      const data = e.data;
      if (!isEnvelope(data)) return;
      if (options.initiate) {
        if (data.kind === 'hello-ack') {
          finish();
        }
      } else {
        if (data.kind === 'hello') {
          port.postMessage({ kind: 'hello-ack' } satisfies RpcEnvelope);
        } else if (data.kind === 'hello-ack') {
          // initiator confirmed — we're live
          finish();
        }
      }
    };

    function finish() {
      done = true;
      clearTimeout(timer);
      port.removeEventListener('message', listener);
      resolve();
    }

    // Attach the listener FIRST so a pre-warmed peer's reply is never
    // dropped. Then start the port (flushes any queued messages into the
    // listener). Only then post our initial hello. On mock ports that
    // don't buffer (tests), reversing the order would race; on real
    // MessagePorts buffering handles it, but we want one defensible
    // ordering across all implementations.
    port.addEventListener('message', listener);
    port.start?.();
    if (options.initiate) {
      port.postMessage({ kind: 'hello' } satisfies RpcEnvelope);
      // After the peer acks, confirm with hello-ack so it knows we saw it.
      // Handled inside listener when data.kind === 'hello-ack'.
    }
  }).then(() => {
    // Initiator sends the confirming hello-ack AFTER resolve so the peer
    // can tear down its negotiate() listener symmetrically.
    if (options.initiate) {
      port.postMessage({ kind: 'hello-ack' } satisfies RpcEnvelope);
    }
  });
}
