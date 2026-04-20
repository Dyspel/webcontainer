/**
 * Phase 0 diagnostic test — the 10-line repro of the Vite boot failure.
 *
 * Root cause:
 *   fs.readFileSync() returns a plain Uint8Array, not a Node-style Buffer.
 *   Uint8Array.prototype.toString() returns comma-separated byte values,
 *   while Buffer.prototype.toString() decodes the bytes as UTF-8.
 *   Callers that do  `JSON.parse(readFileSync(path).toString())`  end up
 *   parsing "123,34,..." instead of "{\"name\":\"x\"}".
 *
 * This test FAILS today. It is the exit criterion for Phase 0: when this
 * passes, the underlying bug is fixed and Vite's logger.js can read its
 * package.json the way every Node.js app expects to.
 */

import { describe, it, expect } from 'vitest';
import { createFsModule } from '../worker/builtins/fs.js';
import type { KernelRpc } from '../worker/node-runtime.js';

function makeRpc(): KernelRpc {
  const files = new Map<string, Uint8Array>();
  return {
    nodeResolve: () => ({ type: 'notFound', path: '', error: '' }),
    fsReadFile: (p) => {
      const data = files.get(p);
      if (!data) throw Object.assign(new Error(`ENOENT: '${p}'`), { code: 'ENOENT' });
      return data;
    },
    fsReadFileUtf8: (p) => {
      const data = files.get(p);
      if (!data) throw Object.assign(new Error(`ENOENT: '${p}'`), { code: 'ENOENT' });
      return new TextDecoder().decode(data);
    },
    fsWriteFile: (p, d) => { files.set(p, d); },
    fsWriteFileStr: (p, d) => { files.set(p, new TextEncoder().encode(d)); },
    fsExists: (p) => files.has(p),
    fsMkdir: () => {},
    fsReaddir: () => '[]',
    fsRm: (p) => { files.delete(p); },
    fsRename: (o, n) => {
      const d = files.get(o);
      if (d) { files.set(n, d); files.delete(o); }
    },
  } as unknown as KernelRpc;
}

describe('Phase 0: readFileSync(path).toString() must decode as UTF-8', () => {
  it('reproduces the Vite logger.js failure exactly', () => {
    const fs = createFsModule(makeRpc(), () => '/');
    // Exactly what vite/dist/node/chunks/logger.js does at line 77:
    //   JSON.parse(readFileSync(url).toString())
    fs.writeFileSync('/pkg.json', '{"name":"vite","version":"7.0.0"}');
    const read = fs.readFileSync('/pkg.json') as Uint8Array;
    const parsed = JSON.parse(read.toString());
    expect(parsed.version).toBe('7.0.0');
  });
});
