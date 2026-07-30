/**
 * Regression lock: `fs.readdirSync` on a missing path must throw a Node-shaped
 * Error carrying `code === 'ENOENT'`, not a bare string.
 *
 * FOUND BY P11b, NOT BY READING CODE. `next start` served 503 on every route
 * while the production build was perfectly fine. The chain:
 *
 *   next/dist/server/lib/router-utils/filesystem.js:164 probes the deprecated
 *   `<root>/static` directory and tolerates a miss with the standard guard
 *
 *       catch (err) { if (err.code !== 'ENOENT') throw err }
 *
 *   Our kernel RPC throws a bare STRING for a missing path and readdirSync
 *   passed it straight through. `'ENOENT: ...'.code` is `undefined`, so the
 *   guard did not match, the error was rethrown, `initialize()` died, and
 *   start-server.js called `process.exit(1)`.
 *
 * The whole failure was one missing error shape. statSync already constructed
 * proper ENOENT errors; readdirSync never did, and nothing tested it.
 *
 * These assertions check `code`/`syscall`/`path` rather than the message,
 * because the message was ALREADY right — it was the only part that was.
 */
import { describe, it, expect } from 'vitest';
import { WebContainer } from '../src/index.js';

describe('fs.readdirSync ENOENT shape (P11b)', () => {
  it('throws an Error with code ENOENT, not a string', async () => {
    const wc = await WebContainer.boot({ isolation: 'same-realm' });
    try {
      await wc.mount({ 'a.txt': { file: { contents: 'x' } } });
      const wd = wc.workdir;

      const probe = `
        const fs = require('fs');
        const out = { };
        try {
          fs.readdirSync(process.cwd() + '/definitely-not-here');
          out.threw = false;
        } catch (e) {
          out.threw = true;
          out.isError = e instanceof Error;
          out.typeof = typeof e;
          out.code = e && e.code;
          out.syscall = e && e.syscall;
          out.path = e && e.path;
          // The guard every Node program actually writes.
          out.guardMatches = (e && e.code) === 'ENOENT';
        }
        try {
          fs.readdirSync(process.cwd() + '/also-not-here', { withFileTypes: true });
        } catch (e) {
          out.withTypesCode = e && e.code;
          out.withTypesIsError = e instanceof Error;
        }
        require('fs').writeFileSync(process.cwd() + '/out.json', JSON.stringify(out));
      `;
      await wc.fs.writeFile(`${wd}/probe.js`, probe);
      const p = await wc.spawn('node', ['probe.js']);
      let probeOut = '';
      const reader = p.output.getReader();
      void (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) probeOut += value;
        }
      })();
      expect(await p.exit, `probe failed; output=${probeOut.slice(-1500)}`).toBe(0);

      const r = JSON.parse(await wc.fs.readFile(`${wd}/out.json`, 'utf-8') as string);
      expect(r.threw, 'readdir of a missing dir must throw').toBe(true);
      // These four are what a string throw fails.
      expect(r.typeof, `threw a ${r.typeof}, not an object`).toBe('object');
      expect(r.isError, 'must be an Error instance').toBe(true);
      expect(r.code, 'err.code must be ENOENT').toBe('ENOENT');
      expect(
        r.guardMatches,
        "the `if (err.code !== 'ENOENT')` guard every Node program writes must match",
      ).toBe(true);
      expect(r.syscall).toBe('scandir');
      expect(r.path).toContain('definitely-not-here');

      // The withFileTypes path is a different branch and failed the same way.
      expect(r.withTypesIsError, 'withFileTypes branch must also throw an Error').toBe(true);
      expect(r.withTypesCode, 'withFileTypes branch must also carry ENOENT').toBe('ENOENT');
    } finally {
      await wc.teardown();
    }
  }, 120_000);
});
