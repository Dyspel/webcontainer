/**
 * SessionMirrorClient — typed consumer API over the teleport-server's
 * read endpoints.
 *
 * HTTP:
 *   - state(): summary + processes + ports
 *   - listFiles(prefix?, limit?): file/dir listing
 *   - readFile(path): raw bytes
 *
 * WebSocket:
 *   - subscribe(handler): live push of events / snapshots / intents
 *
 * This is the API Dyspel's frontend (or any other consumer) talks to
 * when it wants to *read* live session state. The ingest path stays
 * inside the @dyspel/webcontainer package via TeleportClient.
 */

import type {
  SubscribeFrame,
  SnapshotMeta,
  StoredEvent,
  StoredIntent,
  SubscriberMirrorSummary,
} from './protocol.js';
import type { ProcessInfo, PortInfo, FileListing } from './mirror.js';

export interface SdkOptions {
  /** Base URL of the server, e.g. https://teleport.example.com (no trailing slash). */
  baseUrl: string;
  /** Bearer token, if the server has auth enabled. */
  token?: string;
  /** WebSocket constructor — defaults to globalThis.WebSocket. */
  WebSocket?: typeof WebSocket;
  /** Optional fetch override (for SSR / Node ≤ 17 etc.). */
  fetch?: typeof fetch;
}

export interface SessionState extends SubscriberMirrorSummary {
  sessionId: string;
  processes: ProcessInfo[];
  ports: PortInfo[];
}

export interface SubscribeHandlers {
  onHello?: (state: SubscriberMirrorSummary, serverSeq: number) => void;
  onEvents?: (events: StoredEvent[]) => void;
  onSnapshot?: (meta: SnapshotMeta) => void;
  onIntents?: (intents: StoredIntent[]) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
}

export class TeleportSdk {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly tokenQuery: string;
  private readonly wsCtor: typeof WebSocket;
  private readonly fetchFn: typeof fetch;

  constructor(opts: SdkOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.headers = opts.token ? { authorization: `Bearer ${opts.token}` } : {};
    this.tokenQuery = opts.token ? `?token=${encodeURIComponent(opts.token)}` : '';
    this.wsCtor = opts.WebSocket ?? (globalThis as { WebSocket: typeof WebSocket }).WebSocket;
    this.fetchFn = opts.fetch ?? fetch;
  }

  session(sessionId: string): SessionView {
    return new SessionView(this, sessionId);
  }

  async createSession(label?: string, id?: string): Promise<{ id: string; label?: string }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.headers },
      body: JSON.stringify({ id, label }),
    });
    if (!res.ok) throw new Error(`createSession failed: HTTP ${res.status}`);
    return (await res.json()) as { id: string; label?: string };
  }

  async listSessions(): Promise<Array<{ id: string; label?: string; createdAt: number; lastActiveAt: number }>> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/sessions`, { headers: this.headers });
    if (!res.ok) throw new Error(`listSessions failed: HTTP ${res.status}`);
    return ((await res.json()) as { sessions: Array<{ id: string; label?: string; createdAt: number; lastActiveAt: number }> }).sessions;
  }

  async health(): Promise<{ ok: boolean; protocolVersion: number }> {
    const res = await this.fetchFn(`${this.baseUrl}/v1/health`, { headers: this.headers });
    return (await res.json()) as { ok: boolean; protocolVersion: number };
  }

  // ───── internal helpers used by SessionView ─────

  _http(): { baseUrl: string; headers: Record<string, string>; fetchFn: typeof fetch } {
    return { baseUrl: this.baseUrl, headers: this.headers, fetchFn: this.fetchFn };
  }

  _ws(): { baseUrl: string; tokenQuery: string; ctor: typeof WebSocket } {
    return {
      baseUrl: this.baseUrl.replace(/^http/, 'ws'),
      tokenQuery: this.tokenQuery,
      ctor: this.wsCtor,
    };
  }
}

export class SessionView {
  constructor(
    private readonly sdk: TeleportSdk,
    readonly id: string,
  ) {}

  async state(): Promise<SessionState> {
    const { baseUrl, headers, fetchFn } = this.sdk._http();
    const res = await fetchFn(`${baseUrl}/v1/sessions/${this.id}/state`, { headers });
    if (!res.ok) throw new Error(`state failed: HTTP ${res.status}`);
    return (await res.json()) as SessionState;
  }

  async listFiles(prefix: string = '/', limit: number = 1000): Promise<FileListing[]> {
    const { baseUrl, headers, fetchFn } = this.sdk._http();
    const u = new URL(`${baseUrl}/v1/sessions/${this.id}/files`);
    u.searchParams.set('prefix', prefix);
    u.searchParams.set('limit', String(limit));
    const res = await fetchFn(u.href, { headers });
    if (!res.ok) throw new Error(`listFiles failed: HTTP ${res.status}`);
    return ((await res.json()) as { entries: FileListing[] }).entries;
  }

  async readFile(path: string): Promise<Uint8Array | null> {
    const { baseUrl, headers, fetchFn } = this.sdk._http();
    const u = new URL(`${baseUrl}/v1/sessions/${this.id}/file`);
    u.searchParams.set('path', path);
    const res = await fetchFn(u.href, { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`readFile failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async readFileText(path: string): Promise<string | null> {
    const bytes = await this.readFile(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  async archive(): Promise<void> {
    const { baseUrl, headers, fetchFn } = this.sdk._http();
    const res = await fetchFn(`${baseUrl}/v1/sessions/${this.id}`, {
      method: 'DELETE',
      headers,
    });
    if (!res.ok) throw new Error(`archive failed: HTTP ${res.status}`);
  }

  /**
   * Subscribe to live updates. Returns a function that closes the
   * subscription. The handler is called once with onHello before any
   * push frames arrive.
   */
  subscribe(handlers: SubscribeHandlers): () => void {
    const { baseUrl, tokenQuery, ctor } = this.sdk._ws();
    const url = `${baseUrl}/v1/sessions/${this.id}/subscribe${tokenQuery}`;
    const ws = new ctor(url);

    ws.onmessage = (ev) => {
      let frame: SubscribeFrame;
      try {
        const data = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer);
        frame = JSON.parse(data) as SubscribeFrame;
      } catch (err) {
        handlers.onError?.(err as Error);
        return;
      }
      switch (frame.kind) {
        case 'subscribe.hello':
          handlers.onHello?.(frame.state, frame.serverSeq);
          break;
        case 'subscribe.events':
          handlers.onEvents?.(frame.events);
          break;
        case 'subscribe.snapshot':
          handlers.onSnapshot?.(frame.meta);
          break;
        case 'subscribe.intents':
          handlers.onIntents?.(frame.intents);
          break;
      }
    };

    ws.onerror = (err) => {
      // err type varies between browser and ws lib; convert to Error.
      handlers.onError?.(new Error(String((err as { message?: unknown }).message ?? 'subscribe ws error')));
    };

    ws.onclose = (ev) => {
      handlers.onClose?.(ev.code, ev.reason);
    };

    return () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }
}
