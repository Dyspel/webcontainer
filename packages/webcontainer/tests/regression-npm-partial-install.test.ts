/**
 * Regression lock: a transient registry failure must FAIL the install, never
 * produce a silently-incomplete node_modules (P7a).
 *
 * FOUND BY THE GATE, NOT BY READING CODE. Three gated browser rows failed
 * together on 2026-07-28 while the page log read:
 *
 *     npm install ok
 *     build exit=0
 *     Cannot find module '@rolldown/pluginutils'
 *       Require stack: /home/project/node_modules/@vitejs/plugin-react/dist
 *     readdir dist failed: ENOENT
 *
 * The metadata crawler wrapped every fetch in `catch { return null }`,
 * commented "Package not found — skip it". Any failure — 429 rate-limit, 5xx,
 * timeout, connection reset — was therefore indistinguishable from "this
 * package does not exist", and the crawler marked the name fetched so it was
 * never retried. The resolver then built a tree without that package and the
 * install reported success.
 *
 * Concurrency is what made it visible: several containers installing at once
 * put enough pressure on the registry for one transitive dependency to come
 * back non-200, and only that run shipped a hole.
 *
 * These tests drive PackageFetcher against a stubbed `fetch` so the failure
 * modes are deterministic — no network, no rate-limit roulette.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { PackageFetcher } from '../src/package-fetcher.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Minimal registry document the resolver will accept. */
function doc(name: string, deps: Record<string, string> = {}) {
  return {
    name,
    'dist-tags': { latest: '1.0.0' },
    versions: {
      '1.0.0': {
        name,
        version: '1.0.0',
        dependencies: deps,
        dist: { tarball: `https://registry.npmjs.org/${name}/-/${name}-1.0.0.tgz` },
      },
    },
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetcher with no kernel — these tests only exercise metadata crawling. */
function newFetcher(): PackageFetcher {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (PackageFetcher as any)({});
}

describe('npm metadata crawl — transient failure must not look like absence', () => {
  it('THROWS when the registry keeps returning 503 (was: silent skip)', async () => {
    let calls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      calls++;
      if (u.includes('flaky-dep')) {
        return new Response('upstream unavailable', { status: 503, statusText: 'Service Unavailable' });
      }
      return jsonResponse(doc('root-pkg', { 'flaky-dep': '^1.0.0' }));
    }) as typeof fetch;

    const fetcher = newFetcher();
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fetcher as any).fetchAllMetadata(['root-pkg']),
    ).rejects.toThrow(/could not fetch metadata for 'flaky-dep'/);

    // Retried rather than giving up on the first failure.
    expect(calls, 'a transient failure should be retried').toBeGreaterThan(2);
  });

  it('the thrown message says WHY continuing would be wrong', async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('flaky-dep')) return new Response('', { status: 429, statusText: 'Too Many Requests' });
      return jsonResponse(doc('root-pkg', { 'flaky-dep': '^1.0.0' }));
    }) as typeof fetch;

    const fetcher = newFetcher();
    let msg = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (fetcher as any).fetchAllMetadata(['root-pkg']).catch((e: Error) => { msg = e.message; });
    expect(msg).toMatch(/incomplete dependency tree/);
    expect(msg).toMatch(/429/);
  });

  it('a real 404 is still skipped — genuinely-absent packages must not break installs', async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('does-not-exist')) return new Response('', { status: 404, statusText: 'Not Found' });
      return jsonResponse(doc('root-pkg', { 'does-not-exist': '^1.0.0' }));
    }) as typeof fetch;

    const fetcher = newFetcher();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const metas = await (fetcher as any).fetchAllMetadata(['root-pkg']) as Array<{ name?: string }>;
    // Resolves, and the absent package simply isn't in the metadata set.
    expect(metas.some((m) => m?.name === 'root-pkg')).toBe(true);
    expect(metas.some((m) => m?.name === 'does-not-exist')).toBe(false);
  });

  it('recovers when a transient failure clears on retry', async () => {
    let flakyHits = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('flaky-dep')) {
        flakyHits++;
        if (flakyHits === 1) return new Response('', { status: 500, statusText: 'Server Error' });
        return jsonResponse(doc('flaky-dep'));
      }
      return jsonResponse(doc('root-pkg', { 'flaky-dep': '^1.0.0' }));
    }) as typeof fetch;

    const fetcher = newFetcher();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const metas = await (fetcher as any).fetchAllMetadata(['root-pkg']) as Array<{ name?: string }>;
    // The dep IS present — a blip must not cost us the package.
    expect(metas.some((m) => m?.name === 'flaky-dep')).toBe(true);
    expect(flakyHits).toBeGreaterThan(1);
  });
});
