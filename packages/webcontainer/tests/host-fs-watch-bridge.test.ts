/**
 * PG-7: host-side container.fs.writeFile / mkdir / rm / rename MUST
 * push change events into globalThis.__wcFsWatcherBridge so guest
 * realm watchers (chokidar inside Vite/Nuxt/etc.) observe them.
 *
 * Before the fix, FileSystem.notifyWatchers only iterated this.watchers
 * (the host's own subscriber list), never publishing to the bridge.
 * Guest dev servers had a transform cache that stayed stale across
 * host-side edits — HMR never fired.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  await precompileKernel(wasmBin);
}, 30_000);

type ChangeEvent = { path: string; eventType: 'rename' | 'change' };

function bridge(): Set<(e: ChangeEvent) => void> {
  const g = globalThis as { __wcFsWatcherBridge?: Set<(e: ChangeEvent) => void> };
  if (!g.__wcFsWatcherBridge) g.__wcFsWatcherBridge = new Set();
  return g.__wcFsWatcherBridge;
}

afterEach(() => {
  // Each test attaches its own subscriber — flush so prior tests'
  // subscribers don't poison later assertions.
  bridge().clear();
});

describe('host container.fs → __wcFsWatcherBridge', () => {
  it('writeFile fires a change event on the bridge', async () => {
    const container = await WebContainer.boot();
    try {
      const events: ChangeEvent[] = [];
      bridge().add((e) => events.push(e));
      await container.fs.writeFile('/test.txt', 'hi');
      expect(events).toContainEqual(expect.objectContaining({ path: '/home/project/test.txt', eventType: 'change' }));
    } finally {
      container.teardown();
    }
  });

  it('mkdir fires a rename event on the bridge (per Node fs.watch semantics)', async () => {
    const container = await WebContainer.boot();
    try {
      const events: ChangeEvent[] = [];
      bridge().add((e) => events.push(e));
      await container.fs.mkdir('/some-dir');
      expect(events).toContainEqual(expect.objectContaining({ path: '/home/project/some-dir', eventType: 'rename' }));
    } finally {
      container.teardown();
    }
  });

  it('rm fires a rename event on the bridge', async () => {
    const container = await WebContainer.boot();
    try {
      await container.fs.writeFile('/to-delete.txt', 'x');
      const events: ChangeEvent[] = [];
      bridge().add((e) => events.push(e));
      await container.fs.rm('/to-delete.txt');
      expect(events).toContainEqual(expect.objectContaining({ path: '/home/project/to-delete.txt', eventType: 'rename' }));
    } finally {
      container.teardown();
    }
  });

  it('rename fires rename events for both old and new paths', async () => {
    const container = await WebContainer.boot();
    try {
      await container.fs.writeFile('/old.txt', 'x');
      const events: ChangeEvent[] = [];
      bridge().add((e) => events.push(e));
      await container.fs.rename('/old.txt', '/new.txt');
      expect(events).toContainEqual(expect.objectContaining({ path: '/home/project/old.txt', eventType: 'rename' }));
      expect(events).toContainEqual(expect.objectContaining({ path: '/home/project/new.txt', eventType: 'rename' }));
    } finally {
      container.teardown();
    }
  });

  it('host writeFile reaches LOCAL fs.watch handlers too (no regression)', async () => {
    const container = await WebContainer.boot();
    try {
      await container.fs.mkdir('/proj');
      const events: Array<{ event: string; filename: string | Uint8Array | null }> = [];
      const watcher = container.fs.watch('/proj', { recursive: true }, (event, filename) => {
        events.push({ event, filename });
      });
      await container.fs.writeFile('/proj/local.txt', 'x');
      await new Promise((r) => setTimeout(r, 0));
      expect(events.length).toBeGreaterThan(0);
      const hit = events.find((e) => e.filename === 'local.txt');
      expect(hit, 'expected change for local.txt').toBeDefined();
      watcher.close();
    } finally {
      container.teardown();
    }
  });
});
