# Foundry toolchain assets

This directory vendors the **@foundry-webc/forge-lite** tarball (`forge-lite.tgz`,
330 KB) plus its WASM artifact (`foundry_evm_bg.wasm`, 635 KB) so apps
embedding `@dyspel/webcontainer` can wire `forge` / `anvil` / `cast`
without separately installing the package.

Source: built from `/data2/code/Dyspel/cwd/monorepo/packages/foundry-webc/packages/forge-lite/`
(see `scripts/build-tarball.sh` in that directory).

## Two install paths

### 1. Host-side dispatcher (already wired in `src/foundry-dispatch.ts`)

`forge` / `anvil` / `cast` commands run **host-side** (not inside the guest
runtime) and dynamically import `@foundry-webc/forge-lite`. To activate
them:

```js
// host package.json — add forge-lite as a peer dep:
"dependencies": {
  "@foundry-webc/forge-lite": "*"
}
```

Then make the WASM reachable from the page origin. Copy
`packages/webcontainer/assets/foundry/foundry_evm_bg.wasm` to your
`public/` directory (or whatever path is served at the URL the
dispatcher uses — default `/foundry_evm_bg.wasm`).

### 2. Guest VFS install (for guest code that does `import '@foundry-webc/forge-lite'`)

Write the tarball into the guest's VFS and let `npm install` pick it
up:

```js
import { WebContainer } from '@dyspel/webcontainer';
// Bundlers expose the file URL via `?url` (Vite) or asset modules (webpack).
import forgeLiteTgzUrl from '@dyspel/webcontainer/assets/foundry/forge-lite.tgz?url';

const container = await WebContainer.boot();
const bytes = new Uint8Array(await (await fetch(forgeLiteTgzUrl)).arrayBuffer());
await container.fs.writeFile('/.dyspel/forge-lite.tgz', bytes);
// Now in the guest:
//   npm install file:.dyspel/forge-lite.tgz
```

## File manifest

| File | Bytes | Origin |
| --- | --- | --- |
| `forge-lite.tgz` | 330 412 | `npm pack` of `@foundry-webc/forge-lite@0.1.0` |
| `foundry_evm_bg.wasm` | 634 681 | `cargo build --release --target wasm32-unknown-unknown` of the bundled `foundry_evm` crate, then `wasm-opt -Oz` |

## Test

`tests/foundry-toolchain-asset.test.ts` verifies:
- The tarball is a valid gzip + tar stream
- It contains the expected `package/dist/index.js` + `package/wasm/foundry_evm_bg.wasm` + `package/bin/{forge,anvil,cast}.mjs` entries
- The WASM file's first bytes match the magic header `\0asm`
