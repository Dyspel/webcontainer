/**
 * Preview-URL construction, shared by the same-realm WebContainer and the
 * isolation-mode proxy so both modes hand out byte-identical URLs.
 */

export type PreviewUrlFormat = 'path' | 'subdomain' | 'localhost';

export function buildPreviewUrl(port: number, format: PreviewUrlFormat): string {
  // Reject non-integer ports up-front so the URL we hand back is always a
  // syntactically valid one — typo'd values (NaN, string-coerced numbers)
  // otherwise surface much later as cryptic browser network errors.
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(
      `previewUrl: port must be an integer in [1, 65535], got ${port}`
    );
  }
  // An opaque origin ('null') has no URL to serve previews under: the
  // runtime's own `location` stub for guest code in a realm without one
  // (Node), or a sandboxed srcdoc frame. Building on it gave
  // `null/_container/<port>/` in a Node boot's server-ready events.
  const loc = globalThis.location as Location | undefined;
  if (format === 'localhost' || loc === undefined || !loc.origin || loc.origin === 'null') {
    return `http://localhost:${port}`;
  }
  if (format === 'subdomain') {
    return `${loc.protocol}//${port}.${loc.hostname}${loc.port ? ':' + loc.port : ''}`;
  }
  // 'path' format — stable, no DNS requirement. Trailing slash so relative
  // paths resolve under the per-port root.
  return `${loc.origin}/_container/${port}/`;
}
