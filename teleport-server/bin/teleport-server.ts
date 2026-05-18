#!/usr/bin/env node
/**
 * teleport-server CLI entry.
 *
 * Env:
 *   PORT             default 8787
 *   HOST             default 0.0.0.0
 *   DATA_DIR         default ./data
 *   TELEPORT_TOKEN   bearer token; if unset, auth is disabled (dev only)
 */

import { startServer } from '../src/server.js';

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '0.0.0.0';
const dataDir = process.env.DATA_DIR ?? './data';
const authToken = process.env.TELEPORT_TOKEN;

if (!authToken) {
  console.warn('[teleport-server] WARNING: TELEPORT_TOKEN unset — auth disabled');
}

startServer({ port, host, dataDir, authToken })
  .then(() => {
    console.log(`[teleport-server] listening on ${host}:${port} (data: ${dataDir})`);
  })
  .catch((err) => {
    console.error('[teleport-server] failed to start:', err);
    process.exit(1);
  });

function shutdown(signal: string): void {
  console.log(`[teleport-server] ${signal} — shutting down`);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
