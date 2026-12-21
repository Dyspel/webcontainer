import type { UpgradeRequest } from './boot.js';

/**
 * The request headers a container server sees for a WebSocket a preview
 * page opened. The page's shim sends only its own `host`; a real browser
 * also sends the subprotocols it offered, which servers check (Vite takes
 * only `vite-hmr` and `vite-ping`, and ignored every other socket, so a
 * preview never got hot updates). The host is the server's own
 * `localhost:<port>`, as on the preview's HTTP requests: the page's host
 * (a deployed origin) fails Vite's `allowedHosts` check.
 */
export function upgradeRequestHeaders(req: UpgradeRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) headers[k.toLowerCase()] = v;
  headers.host = `localhost:${req.port}`;
  const protocols = Array.isArray(req.protocols) ? req.protocols : req.protocols ? [req.protocols] : [];
  if (protocols.length && !headers['sec-websocket-protocol']) headers['sec-websocket-protocol'] = protocols.join(', ');
  return headers;
}
