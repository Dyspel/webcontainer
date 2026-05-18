/**
 * Verifies the vendored Foundry toolchain assets (forge-lite.tgz + WASM)
 * are intact and contain the expected entry points. Catches accidental
 * regressions where the vendored copy gets truncated or replaced with a
 * wrong-version tarball.
 *
 * Does NOT exercise the dispatcher path — that requires forge-lite to be
 * host-resolvable, which is the consumer app's responsibility. The
 * dispatcher's "@foundry-webc/forge-lite not available" fallback is
 * already smoke-covered by the existing foundry-dispatch unit tests.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ASSETS_DIR = join(__dirname, '../assets/foundry');

/**
 * Tiny tar parser — just enough to enumerate entry names. The full
 * `tar` package is a heavyweight dep we don't need: we only care that
 * the archive's headers are well-formed and contain the expected paths.
 */
function listTarEntries(tarBytes: Uint8Array): string[] {
  const names: string[] = [];
  const decoder = new TextDecoder('utf-8');
  let offset = 0;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    // Stop on the two consecutive null blocks that terminate a tar stream.
    if (header.every((b) => b === 0)) break;
    // Name field: 100 bytes starting at offset 0 in the header.
    const rawName = header.subarray(0, 100);
    let nameEnd = rawName.indexOf(0);
    if (nameEnd === -1) nameEnd = rawName.length;
    const name = decoder.decode(rawName.subarray(0, nameEnd));
    // Size field: 12 bytes starting at offset 124, octal ASCII.
    const rawSize = decoder.decode(header.subarray(124, 124 + 12)).trim().replace(/\0/g, '');
    const size = rawSize ? parseInt(rawSize, 8) : 0;
    if (name) names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

describe('vendored Foundry toolchain assets', () => {
  it('forge-lite.tgz is a valid gzip + tar stream', () => {
    const tgz = readFileSync(join(ASSETS_DIR, 'forge-lite.tgz'));
    expect(tgz.length).toBeGreaterThan(100_000);
    expect(tgz.length).toBeLessThan(1_000_000);
    // gzip magic: 0x1f 0x8b
    expect(tgz[0]).toBe(0x1f);
    expect(tgz[1]).toBe(0x8b);
    const unzipped = gunzipSync(tgz);
    expect(unzipped.length).toBeGreaterThan(tgz.length);
  });

  it('forge-lite.tgz contains the expected package surface', () => {
    const tgz = readFileSync(join(ASSETS_DIR, 'forge-lite.tgz'));
    const tar = gunzipSync(tgz);
    const names = listTarEntries(new Uint8Array(tar.buffer, tar.byteOffset, tar.byteLength));
    const required = [
      'package/package.json',
      'package/dist/index.js',
      'package/wasm/foundry_evm_bg.wasm',
      'package/bin/forge.mjs',
      'package/bin/anvil.mjs',
      'package/bin/cast.mjs',
    ];
    for (const entry of required) {
      expect(names, `expected entry ${entry} in tarball`).toContain(entry);
    }
  });

  it('foundry_evm_bg.wasm starts with the WebAssembly magic header', () => {
    const wasm = readFileSync(join(ASSETS_DIR, 'foundry_evm_bg.wasm'));
    expect(wasm.length).toBeGreaterThan(100_000);
    // WASM magic: 0x00 0x61 0x73 0x6d (\0asm), followed by version u32 = 1.
    expect(wasm[0]).toBe(0x00);
    expect(wasm[1]).toBe(0x61);
    expect(wasm[2]).toBe(0x73);
    expect(wasm[3]).toBe(0x6d);
    expect(wasm[4]).toBe(0x01);
    expect(wasm[5]).toBe(0x00);
    expect(wasm[6]).toBe(0x00);
    expect(wasm[7]).toBe(0x00);
  });

  it('forge-lite.tgz package.json declares forge / anvil / cast bins', () => {
    const tgz = readFileSync(join(ASSETS_DIR, 'forge-lite.tgz'));
    const tar = gunzipSync(tgz);
    const bytes = new Uint8Array(tar.buffer, tar.byteOffset, tar.byteLength);
    const decoder = new TextDecoder('utf-8');
    // Find package.json header + extract its body.
    let offset = 0;
    let pkgJsonBody = '';
    while (offset + 512 <= bytes.length) {
      const header = bytes.subarray(offset, offset + 512);
      if (header.every((b) => b === 0)) break;
      const rawName = header.subarray(0, 100);
      let nameEnd = rawName.indexOf(0);
      if (nameEnd === -1) nameEnd = rawName.length;
      const name = decoder.decode(rawName.subarray(0, nameEnd));
      const rawSize = decoder.decode(header.subarray(124, 124 + 12)).trim().replace(/\0/g, '');
      const size = rawSize ? parseInt(rawSize, 8) : 0;
      if (name === 'package/package.json') {
        pkgJsonBody = decoder.decode(bytes.subarray(offset + 512, offset + 512 + size));
        break;
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    expect(pkgJsonBody.length, 'package.json not found in tarball').toBeGreaterThan(0);
    const pkg = JSON.parse(pkgJsonBody) as { name: string; bin: Record<string, string> };
    expect(pkg.name).toBe('@foundry-webc/forge-lite');
    expect(pkg.bin).toHaveProperty('forge');
    expect(pkg.bin).toHaveProperty('anvil');
    expect(pkg.bin).toHaveProperty('cast');
  });
});
