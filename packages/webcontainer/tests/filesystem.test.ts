import { describe, it, expect } from 'vitest';
import { FileSystem } from '../src/filesystem.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

/**
 * Minimal mock kernel implementing the filesystem methods.
 * Uses a simple in-memory Map for file storage.
 */
function createMockKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/', '/home', '/home/project']);

  return {
    workdir: '/home/project',
    fs_read_file(path: string): Uint8Array {
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: no such file '${path}'`);
      return data;
    },
    fs_read_file_utf8(path: string): string {
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: no such file '${path}'`);
      return new TextDecoder().decode(data);
    },
    fs_write_file(path: string, data: Uint8Array): void {
      files.set(path, data);
    },
    fs_write_file_str(path: string, data: string): void {
      files.set(path, new TextEncoder().encode(data));
    },
    fs_readdir(path: string): string {
      if (!dirs.has(path)) throw new Error(`ENOENT: '${path}'`);
      const entries: string[] = [];
      const prefix = path === '/' ? '/' : path + '/';
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          const name = rest.split('/')[0];
          if (name && !entries.includes(name)) entries.push(name);
        }
      }
      return JSON.stringify(entries);
    },
    fs_readdir_with_types(path: string): string {
      if (!dirs.has(path)) throw new Error(`ENOENT: '${path}'`);
      const entries: Array<{ name: string; isFile: boolean; isDirectory: boolean }> = [];
      const prefix = path === '/' ? '/' : path + '/';
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          const name = rest.split('/')[0];
          if (name && !entries.find(e => e.name === name)) {
            entries.push({ name, isFile: true, isDirectory: false });
          }
        }
      }
      return JSON.stringify(entries);
    },
    fs_mkdir(path: string): void {
      dirs.add(path);
    },
    fs_rm(path: string): void {
      files.delete(path);
      dirs.delete(path);
    },
    fs_rename(oldPath: string, newPath: string): void {
      const data = files.get(oldPath);
      if (data) {
        files.set(newPath, data);
        files.delete(oldPath);
      }
    },
    fs_exists(path: string): boolean {
      return files.has(path) || dirs.has(path);
    },
    // Stubs for non-filesystem methods
    mount() {},
    export() { return '{}'; },
    shell_execute() { return '{"stdout":"","exitCode":0}'; },
    npm_resolve() { return '{"packages":[],"fetchList":[]}'; },
    npm_install() { return '{"total":0,"installed":0,"message":"stub"}'; },
    net_listen() {},
    net_unlisten() { return true; },
    net_route_request() { return '{"requestId":0,"immediate":true,"status":502}'; },
    net_get_request() { return 'null'; },
    net_respond() {},
    net_list_ports() { return '[]'; },
    get_limits() { return '{}'; },
    set_limits() {},
    get_stats() { return '{}'; },
    node_resolve() { return '{"type":"notFound","path":"","error":"stub"}'; },
    process_spawn() { return 1; },
    process_kill() {},
    process_set_exit() {},
    port_register() { return true; },
    port_unregister() { return true; },
  } as KernelWasm;
}

describe('FileSystem', () => {
  it('writeFile string then readFile utf8', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/test.txt', 'hello world');
    const content = await fs.readFile('/home/project/test.txt', 'utf8');
    expect(content).toBe('hello world');
  });

  it('writeFile Uint8Array then readFile binary', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const data = new Uint8Array([1, 2, 3, 4]);
    await fs.writeFile('/home/project/binary.bin', data);
    const result = await fs.readFile('/home/project/binary.bin');
    expect(result).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it('readFile throws on non-existent file', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await expect(fs.readFile('/nope', 'utf8')).rejects.toThrow('ENOENT');
  });

  it('readdir returns file names', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/a.txt', 'a');
    await fs.writeFile('/home/project/b.txt', 'b');
    const entries = await fs.readdir('/home/project');
    expect(entries).toContain('a.txt');
    expect(entries).toContain('b.txt');
  });

  it('readdir with withFileTypes returns DirEnt objects', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/file.txt', 'data');
    const entries = await fs.readdir('/home/project', { withFileTypes: true });
    expect(entries.length).toBeGreaterThan(0);
    const entry = entries.find(e => e.name === 'file.txt');
    expect(entry).toBeDefined();
    expect(entry!.isFile()).toBe(true);
    expect(entry!.isDirectory()).toBe(false);
  });

  it('mkdir creates directory', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.mkdir('/home/project/newdir');
    // Verify via kernel directly since we mock
    expect(kernel.fs_exists('/home/project/newdir')).toBe(true);
  });

  it('rm removes file', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/del.txt', 'data');
    expect(kernel.fs_exists('/home/project/del.txt')).toBe(true);
    await fs.rm('/home/project/del.txt');
    expect(kernel.fs_exists('/home/project/del.txt')).toBe(false);
  });

  it('rename moves file', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/old.txt', 'content');
    await fs.rename('/home/project/old.txt', '/home/project/new.txt');
    expect(kernel.fs_exists('/home/project/old.txt')).toBe(false);
    const content = await fs.readFile('/home/project/new.txt', 'utf8');
    expect(content).toBe('content');
  });

  it('watch with no listener returns a usable IFSWatcher (matches upstream)', () => {
    // @webcontainer/api's fs.watch accepts an omitted listener (the
    // filename-only signature `watch(filename)` is documented). We
    // return a functioning watcher whose only job is `close()`.
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);
    const watcher = fs.watch('/home/project');
    expect(typeof watcher.close).toBe('function');
    watcher.close();
  });

  it('watch fires change event on writeFile', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.writeFile('/home/project/test.txt', 'hello');
    expect(events).toEqual([['change', 'test.txt']]);
  });

  it('watch fires rename event on mkdir', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.mkdir('/home/project/subdir');
    expect(events).toEqual([['rename', 'subdir']]);
  });

  it('watch fires rename event on rm', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/del.txt', 'data');
    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.rm('/home/project/del.txt');
    expect(events).toEqual([['rename', 'del.txt']]);
  });

  it('watch close stops notifications', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const events: Array<[string, string]> = [];
    const watcher = fs.watch('/home/project', (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.writeFile('/home/project/a.txt', 'a');
    watcher.close();
    await fs.writeFile('/home/project/b.txt', 'b');

    expect(events).toEqual([['change', 'a.txt']]);
  });

  it('watch with options and listener', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const events: Array<[string, string]> = [];
    fs.watch('/home/project', { recursive: true }, (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.mkdir('/home/project/deep');
    expect(events.length).toBe(1);
    expect(events[0][0]).toBe('rename');
  });

  it('watch rename fires events for both old and new paths', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/old.txt', 'data');
    const events: Array<[string, string]> = [];
    fs.watch('/home/project', (eventType, filename) => {
      events.push([eventType, filename]);
    });

    await fs.rename('/home/project/old.txt', '/home/project/new.txt');
    expect(events).toEqual([
      ['rename', 'old.txt'],
      ['rename', 'new.txt'],
    ]);
  });

  it('mkdir recursive returns the path string', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const result = await fs.mkdir('/home/project/a/b/c', { recursive: true });
    expect(result).toBe('/home/project/a/b/c');
  });

  it('mkdir non-recursive returns void', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    const result = await fs.mkdir('/home/project/newdir2');
    expect(result).toBeUndefined();
  });

  it('writeFile accepts bare string options', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    // Should not throw — bare string is accepted for StackBlitz compat
    await fs.writeFile('/home/project/test.txt', 'hello', 'utf8');
    const content = await fs.readFile('/home/project/test.txt', 'utf8');
    expect(content).toBe('hello');
  });

  it('writeFile accepts null options', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    await fs.writeFile('/home/project/test.txt', 'data', null);
    const content = await fs.readFile('/home/project/test.txt', 'utf8');
    expect(content).toBe('data');
  });

  it('rm with force swallows ENOENT', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    // Should not throw when file doesn't exist and force is true
    await expect(fs.rm('/nonexistent', { force: true })).resolves.toBeUndefined();
  });

  it('rm without force propagates errors', async () => {
    const kernel = createMockKernel();
    const fs = new FileSystem(kernel);

    // Override fs_rm to throw ENOENT
    kernel.fs_rm = (path: string) => {
      throw new Error(`ENOENT: no such file '${path}'`);
    };

    await expect(fs.rm('/nonexistent')).rejects.toThrow('ENOENT');
  });
});
