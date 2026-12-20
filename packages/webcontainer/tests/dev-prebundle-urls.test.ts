/**
 * In a Vite dev server the package runs from `node_modules/.vite/deps/`,
 * where its module-relative URLs (`../../wasm/…`) point at directories that
 * do not exist. Each miss used to be a red 404 in the page's console, two per
 * boot. Found by a fresh Vite app that installed 0.1.0-rc.8 from npm.
 */
import { describe, expect, it } from 'vitest';
import { runsFromDevPrebundle } from '../src/kernel-bridge.js';

describe('runsFromDevPrebundle', () => {
  it('is true for Vite pre-bundled dependencies', () => {
    expect(runsFromDevPrebundle('http://localhost:5173/node_modules/.vite/deps/@dyspel_webcontainer.js?v=1a2b3c4d')).toBe(true);
    expect(runsFromDevPrebundle('http://localhost:5173/node_modules/.vite/deps/chunk-ABCD1234.js')).toBe(true);
    expect(runsFromDevPrebundle('http://localhost:5173/node_modules/.vite/deps_temp_8f3e21aa/chunk-ABCD1234.js')).toBe(true);
  });

  it('is false where module-relative URLs resolve', () => {
    // served from where it is installed
    expect(runsFromDevPrebundle('http://localhost:5173/node_modules/@dyspel/webcontainer/dist/src/kernel-bridge.js')).toBe(false);
    // a production build, whose bundler rewrote the URLs to emitted assets
    expect(runsFromDevPrebundle('https://example.com/assets/index-C48ei0e4.js')).toBe(false);
    // Node
    expect(runsFromDevPrebundle('file:///app/node_modules/@dyspel/webcontainer/dist/src/kernel-bridge.js')).toBe(false);
    // another package's directory that merely contains ".vite"
    expect(runsFromDevPrebundle('http://localhost:5173/node_modules/.vite-plugin-x/deps/a.js')).toBe(false);
  });
});
