# @dyspel/webcontainer

[![npm version](https://img.shields.io/npm/v/@dyspel/webcontainer/next?label=npm)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![license](https://img.shields.io/npm/l/@dyspel/webcontainer)](https://github.com/Dyspel/webcontainer/blob/main/LICENSE)
[![types included](https://img.shields.io/npm/types/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer)
[![unpacked size](https://img.shields.io/npm/unpacked-size/@dyspel/webcontainer)](https://www.npmjs.com/package/@dyspel/webcontainer?activeTab=code)

Run Node.js in the browser: a virtual filesystem, processes, a shell, `npm install` and in-container dev servers, on a Rust/WASM kernel. The API has the shape of [`@webcontainer/api`](https://webcontainers.io/), so most code written for it ports by changing the import.

This is an independent project. It is not affiliated with, endorsed by or supported by StackBlitz, the makers of WebContainers and `@webcontainer/api`.

This is a release candidate. What works, what does not, and the test behind each claim are in the [capability matrix](https://github.com/Dyspel/webcontainer/blob/main/docs/CAPABILITY-MATRIX.md).

## Install

```bash
npm install @dyspel/webcontainer@next
```

## Use

```ts
import { WebContainer } from '@dyspel/webcontainer';

const container = await WebContainer.boot();

await container.mount({
  'index.js': { file: { contents: 'console.log("hello from the container")' } },
});

const proc = await container.spawn('node', ['index.js']);
proc.output.pipeTo(new WritableStream({ write: (chunk) => console.log(chunk) }));
await proc.exit;
```

`boot()` is sandboxed by default: in a browser the container runs in an opaque-origin iframe with no access to the host page's cookies, storage or DOM. `boot({ isolation: 'same-realm' })` opts out and runs guest code in your page's own realm; use it only for code you trust. See [isolation](https://github.com/Dyspel/webcontainer/blob/main/docs/isolation.md).

## What your app has to serve

**1. Cross-origin isolation headers**, on the page that boots the container:

```
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
```

**2. The service worker, from the root of your site.** It is what answers preview URLs (`/_container/<port>/…`) for servers running inside the container. Copy it into your static directory and say where it is before you boot:

```bash
cp node_modules/@dyspel/webcontainer/dist/sw/service-worker.js public/service-worker.js
```

```ts
globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';
```

Without it the container still boots and runs `node` and `npm`; only preview URLs are unavailable.

**3. esbuild-wasm**, which the container uses to run TypeScript and JSX and which in-container bundlers call. A dev server that serves `node_modules` (Vite's does) needs nothing. For a production build, copy the two files and point at them, in production only:

```bash
mkdir -p public/esbuild-wasm
cp node_modules/esbuild-wasm/esm/browser.js node_modules/esbuild-wasm/esbuild.wasm public/esbuild-wasm/
```

```ts
if (import.meta.env.PROD) {
  globalThis.__wc_esbuild_wasm_urls = {
    esmUrl: '/esbuild-wasm/browser.js',
    wasmUrl: '/esbuild-wasm/esbuild.wasm',
  };
}
```

Copy them from the `esbuild-wasm` that this package installed: the two files must be the version it depends on.

The kernel itself needs no setup under Vite, in the dev server or in a production build. Vite 5 is the only bundler this has been tested with.

### Vite

The headers are the only configuration:

```js
// vite.config.js
const headers = {
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Opener-Policy': 'same-origin',
};
export default { server: { headers }, preview: { headers } };
```

Do not add the package to `optimizeDeps.exclude`: its CommonJS dependencies then reach the browser unconverted and the page fails to load.

## Node

```ts
import { bootNode } from '@dyspel/webcontainer/node';

const container = await bootNode();
const proc = await container.spawn('node', ['-e', 'console.log(6 * 7)']);
```

On Node there is no sandbox: the guest runs in the host process's realm. One visible effect is that after a guest script has run, the host's own `console.log` no longer writes to the real stdout. See [NODE.md](https://github.com/Dyspel/webcontainer/blob/main/packages/webcontainer/NODE.md) for preview servers and the server-resident mode.

## Entry points

| Import | For |
| --- | --- |
| `@dyspel/webcontainer` | `WebContainer`, `attachTerminal`, `PersistenceManager`, `precompileKernel` |
| `@dyspel/webcontainer/node` | `bootNode`, `startNodePreviewServer`, `startNodeRpcServer` |
| `@dyspel/webcontainer/remote-client` | a browser client for a container that lives on a server |
| `@dyspel/webcontainer/persistence` | saving and restoring the filesystem |
| `@dyspel/webcontainer/utils` | `reloadPreview`, as in `@webcontainer/api/utils` |
| `@dyspel/webcontainer/connect` | `setupConnect`, as in `@webcontainer/api/connect` |
| `@dyspel/webcontainer/shared-worker-entry` | one container shared by every tab of an origin |

## Documentation

- [API reference](https://github.com/Dyspel/webcontainer/blob/main/docs/API.md)
- [Capability matrix](https://github.com/Dyspel/webcontainer/blob/main/docs/CAPABILITY-MATRIX.md)
- [Isolation and the security model](https://github.com/Dyspel/webcontainer/blob/main/docs/isolation.md)
- [Migrating from `@webcontainer/api`](https://github.com/Dyspel/webcontainer/blob/main/docs/MIGRATION.md)
- [Changelog](https://github.com/Dyspel/webcontainer/blob/main/CHANGELOG.md)

## License

MIT
