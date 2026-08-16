/**
 * P27d — TEMPORARY diagnostic: dump how the ESM→CJS transform rewrites
 * adapter-node's index.js around `handler`.
 *
 * Skips unless the real-Node-built fixture is present (built by hand on
 * binyu@server at /tmp/p27d-sk-real). Not a claim, not gated.
 */
import { describe, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { transformESMtoCJSViaAst } from '../worker/esm-ast-transform.js';

const SRC = '/tmp/p27d-sk-real/build/index.js';

describe('P27d transform dump', () => {
  it('shows every generated line that mentions handler', (ctx) => {
    if (!existsSync(SRC)) { ctx.skip(`fixture absent: ${SRC}`); return; }
    const out = transformESMtoCJSViaAst(readFileSync(SRC, 'utf8'));
    const lines = out.split('\n');
    const hits = lines
      .map((l, i) => [i + 1, l] as const)
      .filter(([, l]) => /polka\(\)|__wcimp_36|use\(handler\)/.test(l))
      .slice(0, 14)
      .map(([i, l]) => `${i}: ${l.trim().slice(0, 180)}`);
    // eslint-disable-next-line no-console
    console.log('[p27d-dump] handler lines:\n' + hits.join('\n'));
    // eslint-disable-next-line no-console
    console.log('[p27d-dump] head:\n' + lines.slice(0, 12).map((l) => l.slice(0, 160)).join('\n'));
  });
});
