# Changelog

Versions of `@dyspel/webcontainer`, the npm package in `packages/webcontainer`.
Prereleases are published under the `next` dist-tag.

## Unreleased

### Fixed

- **`fs.readdir()` options under the default sandboxed boot.** The options
  were dropped on the way into the sandbox: `{ withFileTypes: true }`
  returned plain names, so `entry.isDirectory()` threw, and
  `encoding: 'buffer'` returned strings. Both now behave as documented.
  `boot({ isolation: 'same-realm' })` and the Node host were not affected.

## 0.1.0-rc.1 — 2026-12-14

First published version. A release candidate for 0.1.0:

```bash
npm install @dyspel/webcontainer@next
```

### What is in it

- **`WebContainer` with the shape of `@webcontainer/api`**: `boot`, `mount`,
  `fs`, `spawn`, `on('server-ready')`, `teardown`. The differences are
  listed in [docs/MIGRATION.md](docs/MIGRATION.md).
- **Sandboxed by default.** In a browser, `boot()` runs the container in an
  opaque-origin iframe with no access to the host page's cookies, storage or
  DOM. `boot({ isolation: 'same-realm' })` opts out. See
  [docs/isolation.md](docs/isolation.md).
- **A Rust/WASM kernel**: virtual filesystem, processes, shell, virtual
  networking, and a service worker that answers preview URLs for servers
  running inside the container.
- **A Node.js runtime inside the container**: CommonJS and ES modules, 82%
  of Node 24's built-in module members, `npm install` against the public
  registry, TypeScript and JSX through esbuild-wasm.
- **A Node host**: `@dyspel/webcontainer/node` boots the same runtime in a
  Node process, and `@dyspel/webcontainer/remote-client` drives a
  server-resident container from a browser.

What has been measured, and against what, is in
[docs/CAPABILITY-MATRIX.md](docs/CAPABILITY-MATRIX.md). It is the place to
check before relying on a framework or a Node API.

### Packaging

- The tarball holds `dist/` and `wasm/` only, without source maps or tests.
- The kernel binary and the sandbox runtime bundle are the committed files
  the test suite ran against; publishing does not rebuild the kernel.
- A consumer app needs two response headers, the service worker at its site
  root, and for production builds a copy of esbuild-wasm. The steps are in
  the [package README](packages/webcontainer/README.md).

### Known limits of this candidate

- Tested with Vite 5 as the consumer's bundler; others are untested.
- On Node the guest runs in the host process's realm. After a guest script
  has run, the host's `console.log` no longer reaches the real stdout.
- The limits of the runtime itself are in the
  [README](README.md#known-limitations).
