#!/usr/bin/env node
/**
 * Reference TLS relay for WebContainer's `tls.connect()` (ROADMAP R4).
 *
 * Listens on a local WebSocket port; each client opens a WS,
 * sends a JSON CONNECT frame ({op:"connect",host,port,servername,
 * ALPNProtocols}), and thereafter sends binary frames containing
 * plaintext bytes. The relay opens a real TCP-or-TLS connection
 * to <host>:<port> and pipes the bytes through.
 *
 * Wire format (matches what worker/builtins/tls.ts sends):
 *   - First message (text JSON): { op, host, port, servername?, ALPNProtocols? }
 *   - Subsequent messages (binary): plaintext bytes destined for the target
 *   - Replies (binary): plaintext bytes received from the target
 *   - Control replies (text JSON): { op:"error", message }
 *
 * Usage:
 *   node scripts/tls-relay.js [--port 8443] [--allow host1,host2]
 *
 * Security notes:
 *   - This is a localhost dev tool. Do NOT expose to the internet
 *     without an allowlist and authentication.
 *   - The --allow flag restricts which target hosts the relay
 *     will reach. With no allowlist, the relay rejects all
 *     connect requests — keeps a misconfigured deploy from
 *     becoming a confused-deputy proxy.
 *   - The relay terminates TLS to the target on behalf of the
 *     client. The client's bytes traverse the WS in plaintext,
 *     so use wss:// (TLS-on-the-WebSocket) when the WS itself
 *     could be observed.
 *
 * Requires `ws` from npm — small enough to vendor at this scale
 * (~100 KB). The relay process itself is < 100 LoC of glue.
 *
 * `ws` is looked up next to this script first and then from the directory
 * the relay is started in. An `import` only ever resolves relative to the
 * importing file, and this script sits in scripts/, which has no
 * node_modules above it in a fresh checkout; running it from
 * packages/webcontainer (where `ws` is installed) has to work too.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { parseArgs } from 'node:util';

async function loadWebSocketServer() {
  try {
    return (await import('ws')).WebSocketServer;
  } catch {
    try {
      return createRequire(join(process.cwd(), 'tls-relay.js'))('ws').WebSocketServer;
    } catch {
      console.error('[tls-relay] the `ws` package is not installed. Run `npm install ws`, or start the relay from a directory that has it.');
      process.exit(1);
    }
  }
}
const WebSocketServer = await loadWebSocketServer();

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8443' },
    allow: { type: 'string', default: '' },
    'no-tls': { type: 'boolean', default: false },
  },
});
const port = Number(args.port);
const allowlist = args.allow.split(',').map((s) => s.trim()).filter(Boolean);
const skipTls = args['no-tls'];

if (allowlist.length === 0) {
  console.warn(
    '[tls-relay] WARNING: started with no --allow list. '
    + 'For safety the relay will REJECT every connect. '
    + 'Restart with --allow=host1,host2 to enable specific targets.',
  );
}

function isAllowed(host) {
  if (allowlist.length === 0) return false;
  return allowlist.some((entry) => host === entry || host.endsWith('.' + entry));
}

const wss = new WebSocketServer({ port });
console.log(`[tls-relay] listening on ws://localhost:${port}`);
console.log(`[tls-relay] allowlist: ${allowlist.length ? allowlist.join(', ') : '(empty — all targets denied)'}`);

wss.on('connection', (ws, req) => {
  const peer = req.socket.remoteAddress;
  console.log(`[tls-relay] connect from ${peer}`);
  let upstream = null;

  ws.on('message', (data, isBinary) => {
    // First text-frame is the CONNECT control.
    if (!isBinary && !upstream) {
      let ctl;
      try { ctl = JSON.parse(data.toString()); }
      catch {
        ws.send(JSON.stringify({ op: 'error', message: 'malformed CONNECT frame' }));
        ws.close();
        return;
      }
      if (ctl.op !== 'connect') {
        ws.send(JSON.stringify({ op: 'error', message: `unexpected control op: ${ctl.op}` }));
        ws.close();
        return;
      }
      if (!isAllowed(ctl.host)) {
        ws.send(JSON.stringify({
          op: 'error',
          message: `host '${ctl.host}' not in allowlist (start tls-relay with --allow=${ctl.host},...)`,
        }));
        ws.close();
        return;
      }

      const connectFn = skipTls ? netConnect : tlsConnect;
      upstream = connectFn({
        host: ctl.host,
        port: ctl.port,
        servername: ctl.servername ?? ctl.host,
        ALPNProtocols: ctl.ALPNProtocols,
      }, () => {
        console.log(`[tls-relay] upstream open: ${ctl.host}:${ctl.port}`);
        // Send a connected control frame so the client can fire
        // 'secureConnect' before any application bytes arrive.
        // Without this, clients that don't speak first (the
        // server-greeting protocols: SMTP, postgres, mongo,
        // redis-on-connect-auth) would never see secureConnect
        // until the server happened to send unsolicited bytes.
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ op: 'connected' }));
        }
      });
      upstream.on('data', (chunk) => {
        if (ws.readyState === ws.OPEN) ws.send(chunk);
      });
      upstream.on('error', (err) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ op: 'error', message: `upstream: ${err.message}` }));
        }
        ws.close();
      });
      upstream.on('close', () => {
        if (ws.readyState === ws.OPEN) ws.close();
      });
      return;
    }

    // Binary frames are plaintext bytes destined for upstream.
    if (isBinary && upstream && !upstream.destroyed) {
      upstream.write(data);
    }
  });

  ws.on('close', () => {
    if (upstream && !upstream.destroyed) upstream.end();
  });
  ws.on('error', () => {
    if (upstream && !upstream.destroyed) upstream.destroy();
  });
});
