/**
 * Regression: our `Readable` polyfill only ever called the read function
 * passed via constructor options. Subclasses defining `_read()` as a class
 * method (the canonical Node.js pattern, used by readdirp, npm tar, glob,
 * etc.) were silently stranded — `.on('data')` would attach but no chunks
 * ever arrived. That broke chokidar's directory walk inside Vite, which in
 * turn left fs.watch registered only on `vite.config.js` and never on the
 * project root, so HMR broadcasts on file changes never fired.
 */
import { describe, it, expect } from 'vitest';
import { Readable } from '../worker/builtins/stream.js';

describe('Readable subclass _read', () => {
  it('calls the subclass _read method when consumer attaches data listener', async () => {
    let readCalls = 0;
    class OneShot extends Readable {
      _read(_size: number): void {
        readCalls++;
        this.push('hello');
        this.push(null);
      }
    }
    const stream = new OneShot();
    const got: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stream never ended')), 2000);
      stream.on('data', (chunk: unknown) => got.push(String(chunk)));
      stream.on('end', () => { clearTimeout(t); resolve(); });
      stream.on('error', (e: unknown) => { clearTimeout(t); reject(e as Error); });
    });
    expect(readCalls).toBeGreaterThan(0);
    expect(got).toEqual(['hello']);
  });

  it('still calls the constructor-option `read` for the older pattern', async () => {
    let readCalls = 0;
    const stream = new Readable({
      read(this: Readable, _size: number): void {
        readCalls++;
        this.push('world');
        this.push(null);
      },
    });
    const got: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stream never ended')), 2000);
      stream.on('data', (chunk: unknown) => got.push(String(chunk)));
      stream.on('end', () => { clearTimeout(t); resolve(); });
      stream.on('error', (e: unknown) => { clearTimeout(t); reject(e as Error); });
    });
    expect(readCalls).toBeGreaterThan(0);
    expect(got).toEqual(['world']);
  });
});
