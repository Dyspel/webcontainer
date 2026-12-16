/**
 * `listen(0)` / `listen()` bind an ephemeral port in Node: the kernel picks a
 * free one from the local port range and `address().port` reports it. The
 * HTTP and TCP bridges here key servers by port, so port 0 has to become a
 * real port before it is registered; registering 0 itself made the second
 * `listen(0)` fail with EADDRINUSE.
 *
 * The range is Linux's default `ip_local_port_range` (32768-60999). Ports
 * handed out are remembered for the life of the realm so the HTTP and TCP
 * bridges, which keep separate tables, never pick the same one.
 */
const LOW = 32768;
const HIGH = 60999;
const handedOut = new Set<number>();

export function pickEphemeralPort(inUse: Iterable<number>): number {
  const taken = new Set(inUse);
  const span = HIGH - LOW + 1;
  const start = Math.floor(Math.random() * span);
  for (let i = 0; i < span; i++) {
    const port = LOW + ((start + i) % span);
    if (!taken.has(port) && !handedOut.has(port)) {
      handedOut.add(port);
      return port;
    }
  }
  // Every port handed out once: reuse any not currently bound.
  for (let i = 0; i < span; i++) {
    const port = LOW + ((start + i) % span);
    if (!taken.has(port)) return port;
  }
  throw Object.assign(new Error('EADDRINUSE: no ephemeral port available'), { code: 'EADDRINUSE' });
}
