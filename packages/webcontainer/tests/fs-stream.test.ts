import { describe, it, expect } from 'vitest';
import { createFsModule } from '../worker/builtins/fs.js';
import type { KernelRpc } from '../worker/node-runtime.js';

/** Build a tiny in-memory KernelRpc for fs tests. */
function makeMockRpc(): KernelRpc {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/', '/home', '/home/project']);

  return {
    nodeResolve: () => ({ type: 'notFound' as const, path: '', error: '' }),
    fsReadFile(path: string) {
      const data = files.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: '${path}'`), { code: 'ENOENT' });
      return data;
    },
    fsReadFileUtf8(path: string) {
      const data = files.get(path);
      if (!data) throw Object.assign(new Error(`ENOENT: '${path}'`), { code: 'ENOENT' });
      return new TextDecoder().decode(data);
    },
    fsWriteFile(path: string, data: Uint8Array) { files.set(path, data); },
    fsWriteFileStr(path: string, data: string) { files.set(path, new TextEncoder().encode(data)); },
    fsExists(path: string) { return files.has(path) || dirs.has(path); },
    fsMkdir(path: string) { dirs.add(path); },
    fsReaddir(path: string) {
      if (!dirs.has(path)) throw new Error(`ENOENT: '${path}'`);
      const names: string[] = [];
      const prefix = path === '/' ? '/' : path + '/';
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const n = f.slice(prefix.length).split('/')[0];
          if (n && !names.includes(n)) names.push(n);
        }
      }
      return JSON.stringify(names);
    },
    fsRm(path: string) { files.delete(path); dirs.delete(path); },
    fsRename(oldPath: string, newPath: string) {
      const data = files.get(oldPath);
      if (data) { files.set(newPath, data); files.delete(oldPath); }
    },
  };
}

describe('fs.watchFile', () => {
  it('fires listener with (curr, prev) on same-process write', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    fs.writeFileSync('/home/project/poll.txt', 'first');

    const events: Array<{ curr: unknown; prev: unknown }> = [];
    fs.watchFile('/home/project/poll.txt', { interval: 200 }, (curr, prev) => {
      events.push({ curr, prev });
    });

    // writeFileSync triggers notifyWatchers which drives the poller
    // immediately — no need to wait for the 200ms tick.
    fs.writeFileSync('/home/project/poll.txt', 'second');
    await new Promise((r) => setTimeout(r, 10));

    expect(events.length).toBe(1);
    const { curr, prev } = events[0] as { curr: { size: number }; prev: { size: number } };
    expect(curr.size).toBe(6); // 'second'
    expect(prev.size).toBe(5); // 'first'

    fs.unwatchFile('/home/project/poll.txt');
  });

  it('supports callback-first signature', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    fs.writeFileSync('/home/project/cb.txt', 'a');

    let fired = false;
    fs.watchFile('/home/project/cb.txt', () => { fired = true; });

    fs.writeFileSync('/home/project/cb.txt', 'bb');
    await new Promise((r) => setTimeout(r, 10));

    expect(fired).toBe(true);
    fs.unwatchFile('/home/project/cb.txt');
  });

  it('unwatchFile stops notifications', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    fs.writeFileSync('/home/project/stop.txt', 'a');

    let count = 0;
    const listener = () => { count++; };
    fs.watchFile('/home/project/stop.txt', listener);

    fs.writeFileSync('/home/project/stop.txt', 'bb');
    await new Promise((r) => setTimeout(r, 5));
    fs.unwatchFile('/home/project/stop.txt', listener);
    fs.writeFileSync('/home/project/stop.txt', 'ccc');
    await new Promise((r) => setTimeout(r, 5));

    expect(count).toBe(1);
  });

  it('stop() on the returned handle removes the listener', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    fs.writeFileSync('/home/project/stop2.txt', 'a');

    let count = 0;
    const h = fs.watchFile('/home/project/stop2.txt', () => { count++; });
    fs.writeFileSync('/home/project/stop2.txt', 'bb');
    await new Promise((r) => setTimeout(r, 5));
    h.stop();
    fs.writeFileSync('/home/project/stop2.txt', 'ccc');
    await new Promise((r) => setTimeout(r, 5));

    expect(count).toBe(1);
  });

  it('watchFile does NOT spuriously fire on idle polls', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    fs.writeFileSync('/home/project/stable.txt', 'same');

    let fires = 0;
    fs.watchFile('/home/project/stable.txt', { interval: 5 }, () => { fires++; });
    // Let the poller tick several times with no mutations.
    await new Promise((r) => setTimeout(r, 40));
    // No write happened — no listener should have fired. Before the
    // mtime fix, statSync returned new Date() every call, so statsEqual
    // always saw a diff and fires would be ~4+.
    expect(fires).toBe(0);
    fs.unwatchFile('/home/project/stable.txt');
  });

  it('__dispose clears every outstanding poller', async () => {
    // Use fake timers so we can assert nothing fires after disposal even
    // once a lot of wall-clock time passes.
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const intervals: Array<ReturnType<typeof setInterval>> = [];
    const timers = new Set<unknown>();
    // Wrap setInterval so we can confirm every handle got cleared.
    (globalThis as { setInterval: typeof setInterval }).setInterval = ((fn, ms) => {
      const h = realSetInterval(fn, ms);
      timers.add(h);
      intervals.push(h);
      return h;
    }) as typeof setInterval;
    (globalThis as { clearInterval: typeof clearInterval }).clearInterval = ((h: unknown) => {
      timers.delete(h);
      return realClearInterval(h as ReturnType<typeof setInterval>);
    }) as typeof clearInterval;
    try {
      const rpc = makeMockRpc();
      const fs = createFsModule(rpc);
      fs.writeFileSync('/home/project/d1.txt', 'a');
      fs.writeFileSync('/home/project/d2.txt', 'b');
      fs.watchFile('/home/project/d1.txt', () => {});
      fs.watchFile('/home/project/d2.txt', () => {});
      expect(timers.size).toBeGreaterThan(0);

      // P12b: __dispose is the PROCESS-level hook and must NOT kill pollers a
      // live consumer still owns. It runs when a process exits, and a forked
      // dev server outlives its launcher while using the same fs module —
      // tearing this down is what silently broke Remix HMR for months.
      (fs as { __dispose: () => void }).__dispose();
      expect(timers.size, 'a poller with callbacks survives process-level dispose').toBeGreaterThan(0);

      // Container teardown still releases everything — the leak this test was
      // written to catch (long-lived tabs accumulating background pollers).
      (fs as { __disposeAll: () => void }).__disposeAll();
      expect(timers.size, 'container teardown must release every timer').toBe(0);
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });
});

describe('fs.createReadStream', () => {
  it('streams a file as chunks', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    rpc.fsWriteFileStr('/home/project/data.txt', 'streaming content here');

    const stream = fs.createReadStream('/home/project/data.txt');
    const chunks: Uint8Array[] = [];
    stream.on('data', (c: unknown) => chunks.push(c as Uint8Array));

    await new Promise<void>((resolve) => stream.on('end', () => resolve()));

    const total = chunks.reduce((a, c) => a + c.length, 0);
    const body = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { body.set(c, off); off += c.length; }
    expect(new TextDecoder().decode(body)).toBe('streaming content here');
  });

  it('respects start/end byte range', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    rpc.fsWriteFileStr('/home/project/range.txt', '0123456789abcdef');

    const stream = fs.createReadStream('/home/project/range.txt', { start: 2, end: 5 });
    const chunks: Uint8Array[] = [];
    stream.on('data', (c: unknown) => chunks.push(c as Uint8Array));
    await new Promise<void>((resolve) => stream.on('end', () => resolve()));

    const body = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let off = 0;
    for (const c of chunks) { body.set(c, off); off += c.length; }
    // `end` is inclusive in Node's API
    expect(new TextDecoder().decode(body)).toBe('2345');
  });

  it('emits error on missing file', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const stream = fs.createReadStream('/nope.txt');
    stream.on('data', () => {});
    const err = await new Promise<Error>((resolve) => {
      stream.on('error', (e: unknown) => resolve(e as Error));
    });
    expect(err.message).toContain('ENOENT');
  });

  it('encoding option returns strings', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    rpc.fsWriteFileStr('/home/project/text.txt', 'hello');

    const stream = fs.createReadStream('/home/project/text.txt', { encoding: 'utf-8' });
    const chunks: string[] = [];
    stream.on('data', (c: unknown) => chunks.push(c as string));
    await new Promise<void>((resolve) => stream.on('end', () => resolve()));

    expect(chunks.join('')).toBe('hello');
  });
});

describe('fs.createWriteStream', () => {
  it('writes chunks and flushes on end', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const ws = fs.createWriteStream('/home/project/out.txt');
    ws.write('alpha');
    ws.write(' beta');
    ws.write(' gamma');
    ws.end();

    await new Promise<void>((resolve) => ws.on('finish', () => resolve()));
    expect(fs.readFileSync('/home/project/out.txt', 'utf8')).toBe('alpha beta gamma');
  });

  it('accepts Uint8Array chunks', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const ws = fs.createWriteStream('/home/project/bin.dat');
    ws.write(new Uint8Array([1, 2, 3]));
    ws.write(new Uint8Array([4, 5, 6]));
    ws.end();

    await new Promise<void>((resolve) => ws.on('finish', () => resolve()));
    const read = fs.readFileSync('/home/project/bin.dat') as Uint8Array;
    expect(Array.from(read)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('append mode (flags: "a") appends to existing file', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    rpc.fsWriteFileStr('/home/project/log.txt', 'first\n');

    const ws = fs.createWriteStream('/home/project/log.txt', { flags: 'a' });
    ws.write('second\n');
    ws.end();
    await new Promise<void>((resolve) => ws.on('finish', () => resolve()));

    expect(fs.readFileSync('/home/project/log.txt', 'utf8')).toBe('first\nsecond\n');
  });

  it('pipe Readable → fs.createWriteStream', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);
    rpc.fsWriteFileStr('/home/project/src.txt', 'pipe me through');

    const input = fs.createReadStream('/home/project/src.txt');
    const output = fs.createWriteStream('/home/project/dest.txt');
    input.pipe(output);

    await new Promise<void>((resolve) => output.on('finish', () => resolve()));
    expect(fs.readFileSync('/home/project/dest.txt', 'utf8')).toBe('pipe me through');
  });
});

describe('fs.watch', () => {
  // fs.watch event delivery is microtask-deferred (matches Node's
  // libuv-async semantics and fixes SB#1569: synchronous emit caused
  // unresponsiveness when npm install wrote 5,000 files in a tick).
  // Tests await a microtask before checking the events buffer.

  it('fires change event on writeFile', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (eventType: unknown, filename: unknown) => {
      events.push([eventType as string, filename as string]);
    });

    fs.writeFileSync('/home/project/data.txt', 'hello');
    await Promise.resolve();
    expect(events).toEqual([['change', 'data.txt']]);
  });

  it('fires rename event on mkdir', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.mkdirSync('/home/project/newdir');
    await Promise.resolve();
    expect(events).toEqual([['rename', 'newdir']]);
  });

  it('fires rename event on rm', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    fs.writeFileSync('/home/project/del.txt', 'x');
    // Flush the writeFile's deferred event before installing the watcher
    // so the test only observes the rm-triggered event.
    await Promise.resolve();
    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.rmSync('/home/project/del.txt');
    await Promise.resolve();
    expect(events).toEqual([['rename', 'del.txt']]);
  });

  it('close() stops watch notifications', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const events: Array<[string, string]> = [];
    const watcher = fs.watch('/home/project', (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.writeFileSync('/home/project/a.txt', 'a');
    await Promise.resolve();
    watcher.close();
    fs.writeFileSync('/home/project/b.txt', 'b');
    await Promise.resolve();

    expect(events).toEqual([['change', 'a.txt']]);
  });

  it('recursive option catches nested changes', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', { recursive: true }, (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.mkdirSync('/home/project/sub', { recursive: true });
    fs.writeFileSync('/home/project/sub/nested.txt', 'deep');
    await Promise.resolve();
    // Both should fire — the rename for sub, the change for the file
    expect(events.length).toBeGreaterThanOrEqual(2);
  });

  it('non-recursive watcher ignores deep changes', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    // Seed the dir — flush its rename event BEFORE installing the
    // watcher so the test only observes the deep write below.
    fs.mkdirSync('/home/project/sub');
    await Promise.resolve();

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', { recursive: false }, (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.writeFileSync('/home/project/sub/deep.txt', 'x');
    await Promise.resolve();
    // deep/x is two levels below — should NOT fire on non-recursive watcher
    expect(events).toEqual([]);
  });

  it('rename fires events for both old and new paths', async () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc);

    fs.writeFileSync('/home/project/old.txt', 'data');
    await Promise.resolve();
    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (e: unknown, f: unknown) => {
      events.push([e as string, f as string]);
    });

    fs.renameSync('/home/project/old.txt', '/home/project/new.txt');
    await Promise.resolve();
    expect(events).toEqual([
      ['rename', 'old.txt'],
      ['rename', 'new.txt'],
    ]);
  });
});

describe('fs relative path resolution via cwd getter', () => {
  it('resolves relative paths against the current cwd', () => {
    const rpc = makeMockRpc();
    let cwd = '/home/project';
    const fs = createFsModule(rpc, () => cwd);

    fs.writeFileSync('data.txt', 'here');
    expect(rpc.fsExists('/home/project/data.txt')).toBe(true);
    expect(fs.readFileSync('data.txt', 'utf8')).toBe('here');
  });

  it('chdir-style cwd change affects subsequent reads', () => {
    const rpc = makeMockRpc();
    let cwd = '/home/project';
    const fs = createFsModule(rpc, () => cwd);

    rpc.fsMkdir('/other', false);
    rpc.fsWriteFileStr('/home/project/a.txt', 'in project');
    rpc.fsWriteFileStr('/other/a.txt', 'in other');

    expect(fs.readFileSync('a.txt', 'utf8')).toBe('in project');

    cwd = '/other';
    expect(fs.readFileSync('a.txt', 'utf8')).toBe('in other');
  });

  it('absolute paths are not altered by cwd', () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc, () => '/home/other');
    rpc.fsWriteFileStr('/abs/path.txt', 'absolute');
    expect(fs.readFileSync('/abs/path.txt', 'utf8')).toBe('absolute');
  });

  it('normalizes . and .. segments', () => {
    const rpc = makeMockRpc();
    const fs = createFsModule(rpc, () => '/home/project/sub');
    rpc.fsWriteFileStr('/home/project/file.txt', 'parent dir');
    expect(fs.readFileSync('../file.txt', 'utf8')).toBe('parent dir');
  });
});
