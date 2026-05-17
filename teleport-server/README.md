# @dyspel/teleport-server

Server-side session recovery for **webcontainer-oss**. When a user runs a WebContainer in their browser, this server persists every kernel mutation as a tiny event log. A fresh tab (or a recovering tab after a crash) can reconnect with the same `sessionId` and replay snapshot + tail to restore the session — files, processes, ports, and "Resume previous dev server?" intents.

This is **not** live process migration (HMR client state and in-flight processes still reset). It is *seamless session recovery* with kernel-side fidelity.

## Quick start

```bash
cd teleport-server
npm install
npm test        # 39/39 tests pass in ~2s
npm run demo    # console story end-to-end in ~200ms
npm run demo:web   # serves a browser viewer at http://127.0.0.1:8787/web
```

To start the server:

```bash
PORT=8787 DATA_DIR=./data TELEPORT_TOKEN=... npm start
```

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | TCP port to bind. |
| `HOST` | `0.0.0.0` | Bind address. |
| `DATA_DIR` | `./data` | Where session state lives. **Single-process exclusive** — protected by a lockfile (`<DATA_DIR>/teleport.lock`). |
| `TELEPORT_TOKEN` | unset | If set, all HTTP + WS requests must carry `Authorization: Bearer <token>`. **Unset = auth disabled** (dev only — never in production). |

## HTTP endpoints

| Method + path | Purpose |
|---|---|
| `POST /v1/sessions` | Create a new session. Body: `{ id?, label? }`. Returns the assigned id. |
| `GET /v1/sessions` | List session metadata. |
| `DELETE /v1/sessions/:id` | Archive (rename to `archived/<id>.<ts>`). Drops mirrors + subscribers. |
| `GET /v1/sessions/:id/state` | Mirror snapshot — file count, processes, ports, dir/byte totals. |
| `GET /v1/sessions/:id/files?prefix=&limit=` | File listing for the session's VFS. |
| `GET /v1/sessions/:id/file?path=` | File body as `application/octet-stream`. |
| `GET /v1/health` | `{ ok: true, protocolVersion: 1 }`. |
| `GET /v1/metrics` | Prometheus text exposition. Counters for events, snapshots, rate-limits, connections; gauges for active connections. |

## WebSocket endpoints

| Path | Protocol |
|---|---|
| `/v1/sessions/:id/stream` | Bidirectional ingest. Client sends `hello` → server returns `recovered { snapshot, eventsSince, intents }`. Subsequent client frames: `events`, `intents`, `snapshot` (inline) or `snapshot-binary` header + binary frame. Server acks with `{ kind: 'ack', upToSeq }`. Supersede semantics — second WS for the same session closes the first with code 4001. |
| `/v1/sessions/:id/subscribe` | Read-only push channel. Server sends `subscribe.hello`, then `subscribe.events`, `subscribe.snapshot` (meta only, no bytes), `subscribe.intents` as commits happen. Multiple subscribers supported per session. |

See `src/protocol.ts` for the wire schema. Both `@dyspel/webcontainer`'s teleport client and `@dyspel/teleport-server` keep the protocol versions in lockstep (currently v1).

## On-disk layout

```
DATA_DIR/
├── teleport.lock                   pid of running server
└── sessions/
    └── <id>/
        ├── meta.json               { id, createdAt, lastActiveAt, label, maxSeq, snapshotSeq }
        ├── events.log              checksummed ndjson, append-only with fsync
        ├── intents.log             same format, user-level intents
        └── snapshots/
            └── <seq>.snapshot.json { meta, bytesB64 }
```

Each ndjson line carries an 8-char sha256 prefix so torn writes (crash mid-append) can be detected and skipped on reload. `nextSeq` is persisted in `meta.json` (atomic write-then-rename + fsync); session open is O(1).

After a snapshot is committed, `events.log` is compacted in place — events with `seq ≤ snap.seq` are dropped, the old snapshot file is retired. Disk usage stays bounded by the active session size.

## Deployment notes

- **Single process per `DATA_DIR`.** The lockfile guards against this; second start refuses if the recorded PID is still alive.
- **Reverse proxy in front.** If you terminate TLS at nginx / caddy, forward `Upgrade: websocket` for both `/v1/sessions/:id/stream` and `/v1/sessions/:id/subscribe`.
- **Rate limits.** Default token bucket: 500 burst + 100/sec refill per session. Override with `rateLimitBurst` / `rateLimitRefillPerSec` in `ServerConfig`.
- **Heartbeat.** 15s ping / 30s grace by default. Half-open TCPs get terminated.
- **Backups.** `DATA_DIR/sessions/*` is the source of truth. `sessions/<id>/events.log` + `snapshots/*.snapshot.json` are sufficient to reconstruct any session.

## Threat model

This server processes mutation events from user-controlled browsers. The defenses below are baked in:

1. **Auth** — every endpoint requires `TELEPORT_TOKEN` in production. Without it, anyone on the network can write to any session.
2. **Rate limiting** — per-session token bucket bounds ingest throughput. Hostile clients can't flood the log.
3. **Snapshot integrity** — each snapshot carries sha256. Recovery validates the hash; mismatch fails the recovery hard rather than silently mounting corrupted state.
4. **Session id validation** — session ids are constrained to `[A-Za-z0-9_-]{1,128}` at the WS-upgrade and HTTP-route layer. No path traversal.
5. **Single-process lock** — two server processes on the same `DATA_DIR` would corrupt each other. The lockfile prevents this.
6. **Crash safety** — fsync on every append. Torn-line detection via per-line checksums. `nextSeq` is durable across crashes.

The server is **not** sandboxed: it does not execute the events. It is a write-only durable log + a read-only in-memory mirror. The browser kernel that *generated* the events is the only thing that interprets them.

## What this server does NOT do

- Run user code. (No active execution. That's a separate effort — would need gVisor/Firecracker sandboxing, real-worker-node hardening, native-stub server branches.)
- Migrate live in-process state (HMR client state, V8 heap, in-flight HTTP requests). Browser kernels can't checkpoint these; honesty about that scope is upstream of the design.
- Serve the WebContainer to the browser. The browser loads `@dyspel/webcontainer` on its own and points it at this server via `BootOptions.teleport`.

## Folder structure

```
teleport-server/
├── src/
│   ├── protocol.ts        Wire schema (v1) — types only, no logic.
│   ├── storage.ts         File-backed log + snapshot store, crash-safe.
│   ├── mirror.ts          In-memory VFS / processes / ports replay.
│   ├── server.ts          HTTP routes + WS attach (stream + subscribe).
│   ├── sdk.ts             Typed consumer SDK (HTTP + WS subscribe).
│   ├── metrics.ts         Counter registry + Prometheus text render.
│   ├── log.ts             Structured logger (JSON in prod, text in TTY).
│   └── index.ts           Public surface.
├── bin/teleport-server.ts CLI entry.
├── demo/
│   ├── run.ts             `npm run demo` (console) / `--web` (browser viewer).
│   └── web.html           Vanilla-JS dashboard for the live mirror.
└── test/
    ├── fixtures/stub-kernel.ts  Shared in-memory KernelWasm stub.
    └── *.test.ts                39 tests across smoke / integration / mirror /
                                 subscribe / pr1 / pr2 / pr3 / pr5.
```
