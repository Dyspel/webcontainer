/**
 * Browser-external stand-in for Node builtins inside the isolated
 * runtime bundle.
 *
 * Mirrors Vite's `__vite-browser-external` semantics, which is what the
 * same-realm browser path (demo, vite dev) already gives dependencies
 * like isomorphic-git: the module RESOLVES to an empty shell so
 * top-level `require('crypto')` succeeds, but ACCESSING any member
 * throws with a clear message. isomorphic-git only touches its
 * `crypto` require on the SHA-1 fallback path (it prefers WebCrypto's
 * `crypto.subtle`), so parity here means git works identically in both
 * realms and fails identically loudly if that fallback is ever taken.
 */
const browserExternal = new Proxy(
  {},
  {
    get(_t, prop) {
      // Bundler/interop probes must not explode — only real usage should.
      if (
        prop === '__esModule' ||
        prop === 'default' ||
        typeof prop === 'symbol'
      ) {
        return undefined;
      }
      throw new Error(
        `Node builtin member "${String(prop)}" is not available inside the ` +
          'isolated browser runtime (browser-external stub, matching Vite ' +
          "dev's __vite-browser-external behavior)"
      );
    },
  }
);

export default browserExternal;
