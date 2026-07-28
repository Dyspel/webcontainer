/**
 * P2a — @webcontainer/snapshot binary interchange.
 *
 * Proves this runtime consumes AND emits StackBlitz's real snapshot wire
 * format (msgpack {d,f,c}; see src/snapshot-format.ts) — not JSON-in-disguise,
 * not an opaque guess.
 *
 * Three tiers, weakest → strongest:
 *   1. Pure-codec round-trip (no external dep — always runs in `vitest run`):
 *      decodeSnapshot(encodeSnapshot(tree)) reproduces bytes exactly across
 *      text / binary / nested-dir / empty-dir / empty-file / large-file /
 *      long-name shapes, and symlinks are rejected like upstream.
 *   2. Cross-interop vs the GENUINE upstream tooling (@webcontainer/snapshot
 *      producing bytes, @msgpack/msgpack decoding ours). Visibly skips with a
 *      reason if the dev-deps aren't installed — never silent-green.
 *   3. End-to-end: a genuine upstream snapshot mounted through the real WASM
 *      kernel, read back via container.fs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeSnapshot, decodeSnapshot } from '../src/snapshot-format.js';
import type { FileSystemTree } from '../src/types.js';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// -- helpers ---------------------------------------------------------------

/** Flatten a FileSystemTree into path -> bytes (files) and a dir path set. */
function flatten(
  tree: FileSystemTree,
  prefix = '',
  files = new Map<string, Uint8Array>(),
  dirs = new Set<string>()
): { files: Map<string, Uint8Array>; dirs: Set<string> } {
  for (const [name, node] of Object.entries(tree)) {
    const path = prefix ? `${prefix}/${name}` : name;
    if ('directory' in node) {
      dirs.add(path);
      flatten((node as { directory: FileSystemTree }).directory, path, files, dirs);
    } else {
      const c = (node as { file: { contents: string | Uint8Array } }).file.contents;
      files.set(path, typeof c === 'string' ? new TextEncoder().encode(c) : c);
    }
  }
  return { files, dirs };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function expectTreesEqual(actual: FileSystemTree, expected: FileSystemTree): void {
  const A = flatten(actual);
  const E = flatten(expected);
  expect([...A.dirs].sort()).toEqual([...E.dirs].sort());
  expect([...A.files.keys()].sort()).toEqual([...E.files.keys()].sort());
  for (const [path, bytes] of E.files) {
    const got = A.files.get(path);
    expect(got, `contents mismatch at ${path}`).toBeDefined();
    expect(sameBytes(got!, bytes), `bytes differ at ${path}`).toBe(true);
  }
}

// A tree covering every structural case the format can carry.
const bin = new Uint8Array([0, 1, 2, 253, 254, 255, 0, 128]);
const bigName = 'a'.repeat(300); // forces str16 in the name position
const bigFile = new Uint8Array(70_000).map((_, i) => i & 0xff); // forces bin32
const richTree: FileSystemTree = {
  'package.json': { file: { contents: '{"name":"x"}\n' } },
  'binary.dat': { file: { contents: bin } },
  'empty.txt': { file: { contents: '' } },
  [bigName]: { file: { contents: 'long-name-file' } },
  'big.bin': { file: { contents: bigFile } },
  src: {
    directory: {
      'main.ts': { file: { contents: 'export const x = 1\n' } },
      nested: { directory: {} }, // empty dir
    },
  },
  emptydir: { directory: {} },
};

// -- Tier 1: pure codec (always runs) --------------------------------------

describe('P2a snapshot codec — pure round-trip (no external deps)', () => {
  it('decodeSnapshot(encodeSnapshot(tree)) reproduces every shape byte-exact', () => {
    const bytes = encodeSnapshot(richTree);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes[0]).toBe(0x81); // fixmap, 1 entry: the root { d: ... }
    const back = decodeSnapshot(bytes);
    expectTreesEqual(back, richTree);
  });

  it('rejects a symlink node exactly as the upstream serializer does', () => {
    const withLink: FileSystemTree = {
      link: { file: { symlink: '/target' } } as unknown as FileSystemTree[string],
    };
    expect(() => encodeSnapshot(withLink)).toThrow(/unsupported file type.*symbolic link/i);
  });

  it('rejects non-snapshot bytes (JSON, truncated, empty)', () => {
    expect(() => decodeSnapshot(new TextEncoder().encode('{"a":1}'))).toThrow();
    expect(() => decodeSnapshot(new Uint8Array([0x81, 0xa1, 0x64]))).toThrow(/truncated/i);
    expect(() => decodeSnapshot(new Uint8Array(0))).toThrow();
  });
});

// -- Tier 2: interop vs genuine upstream tooling ---------------------------

describe('P2a snapshot codec — interop vs real @webcontainer/snapshot + @msgpack/msgpack', () => {
  it('decodes a genuine @webcontainer/snapshot buffer; upstream msgpack decodes ours', async (ctx) => {
    let upstreamSnapshot: ((root: string) => Promise<Uint8Array>) | undefined;
    let msgpackDecode: ((b: Uint8Array) => unknown) | undefined;
    try {
      upstreamSnapshot = (await import('@webcontainer/snapshot')).snapshot;
      msgpackDecode = (await import('@msgpack/msgpack')).decode as (b: Uint8Array) => unknown;
    } catch {
      return ctx.skip(
        '@webcontainer/snapshot / @msgpack/msgpack dev-deps not installed — upstream interop skipped'
      );
    }

    // Build a real directory on disk and snapshot it with the REAL encoder.
    const root = mkdtempSync(join(tmpdir(), 'wc-snap-'));
    writeFileSync(join(root, 'readme.md'), '# hi\n');
    writeFileSync(join(root, 'data.bin'), Buffer.from(bin));
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'a.js'), "console.log('a')\n");
    const upstreamBytes = await upstreamSnapshot(root);

    // (a) OUR decoder consumes GENUINE upstream bytes.
    const decoded = decodeSnapshot(new Uint8Array(upstreamBytes));
    const flat = flatten(decoded);
    expect([...flat.files.keys()].sort()).toEqual(['data.bin', 'readme.md', 'sub/a.js']);
    expect(sameBytes(flat.files.get('data.bin')!, bin)).toBe(true);
    expect(new TextDecoder().decode(flat.files.get('readme.md')!)).toBe('# hi\n');

    // (b) The GENUINE upstream decoder consumes OUR bytes.
    const ourBytes = encodeSnapshot(richTree);
    const reparsed = msgpackDecode(ourBytes) as { d: Record<string, unknown> };
    expect(reparsed).toHaveProperty('d');
    const pkg = reparsed.d['package.json'] as { f: { c: Uint8Array } };
    expect(pkg).toHaveProperty('f');
    expect(new TextDecoder().decode(pkg.f.c)).toBe('{"name":"x"}\n');
    const dataNode = reparsed.d['binary.dat'] as { f: { c: Uint8Array } };
    expect(sameBytes(new Uint8Array(dataNode.f.c), bin)).toBe(true);
  });
});

// -- Tier 3: end-to-end through the real WASM kernel -----------------------

let kernelModule: {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = (await import(/* @vite-ignore */ join(__dirname, '../wasm/webcontainer_kernel.js'))) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

describe('P2a snapshot — genuine upstream snapshot mounts through the real kernel', () => {
  it('mount(upstream snapshot) lands files readable via container.fs', async (ctx) => {
    let upstreamSnapshot: ((root: string) => Promise<Uint8Array>) | undefined;
    try {
      upstreamSnapshot = (await import('@webcontainer/snapshot')).snapshot;
    } catch {
      return ctx.skip('@webcontainer/snapshot dev-dep not installed — e2e mount skipped');
    }
    const root = mkdtempSync(join(tmpdir(), 'wc-snap-e2e-'));
    writeFileSync(join(root, 'index.js'), "module.exports = 42\n");
    mkdirSync(join(root, 'lib'));
    writeFileSync(join(root, 'lib', 'blob.bin'), Buffer.from(bin));
    const upstreamBytes = await upstreamSnapshot(root);

    const container = newContainer('snap-e2e');
    await container.mount(new Uint8Array(upstreamBytes));

    const js = await container.fs.readFile('index.js', 'utf8');
    expect(js).toBe('module.exports = 42\n');
    const blob = await container.fs.readFile('lib/blob.bin');
    expect(sameBytes(blob as Uint8Array, bin)).toBe(true);
  });
});
