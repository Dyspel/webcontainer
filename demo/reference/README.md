# Demos

This directory hosts every browser-side WebContainer demo behind a single Vite
dev server on port `5199`. From the project root you can run them via the
`@dyspel/webcontainer` package script:

```bash
cd packages/webcontainer
npm run demo:start     # delegates to `cd ../../demo/reference && npm start`
```

Or from this directory directly:

```bash
cd demo
npm install            # one-time
npm start              # opens index.html (the landing page below)
```

Each demo also has its own `npm run start:<name>` script that boots Vite and
auto-opens the right URL via Vite's `--open` flag.

## Running the demos

| Command | What it shows |
|---------|---------------|
| `npm start` / `npm run start:index` | Landing page that links to every demo (this list, with descriptions). |
| `npm run start:playground` | Interactive multi-framework REPL: pick a scaffold, edit files, hit save, see output. |
| **Framework dev-server boots** | |
| `npm run start:astro` | Boot the Astro dev server inside the WebContainer and prove it serves a page. |
| `npm run start:nuxt` | Boot the Nuxt dev server inside the WebContainer and prove it serves a page. |
| `npm run start:qwik` | Boot the Qwik dev server inside the WebContainer and prove it serves a page. |
| `npm run start:remix` | Boot the Remix dev server inside the WebContainer and prove it serves a page. |
| `npm run start:sveltekit` | Boot the SvelteKit dev server inside the WebContainer and prove it serves a page. |
| `npm run start:vite-dev-server` | Boot a bare Vite dev server inside the WebContainer and prove it serves a page. |
| **Vite template boots** | |
| `npm run start:vite-react` | Boot the `vite-react-ts` template, GET `/`, and apply an HMR edit. |
| `npm run start:vite-vue` | Boot the `vite-vue-ts` template, GET `/`, and apply an HMR edit. |
| `npm run start:vite-svelte` | Boot the `vite-svelte-ts` template, GET `/`, and apply an HMR edit. |
| `npm run start:vite-solid` | Boot the `vite-solid-ts` template, GET `/`, and apply an HMR edit. |
| `npm run start:vite-preact` | Boot the `vite-preact-ts` template, GET `/`, and apply an HMR edit. |
| **Real apps** | |
| `npm run start:realapp` | Production-style app end-to-end: render, navigate, edit a source file, validate HMR. |
| `npm run start:redswan` | RedSwan end-to-end: Vite + React 19 + react-router + ethers + framer-motion, headless harness. |
| `npm run start:redswan-preview` | RedSwan live preview tab — boot the same stack and interact with it in an iframe. |
| **Kernel feature demos** | |
| `npm run start:browser-boot` | Minimal smoke test that boots the WASM kernel and runs a couple of shell commands. |
| `npm run start:persistence` | Snapshot the VFS to IndexedDB, reload the page, and prove the kernel restored. |
| `npm run start:integrated` | Full integration demo wiring kernel + host + service-worker + a real production app. |
| `npm run start:shared-worker` | Open multiple tabs sharing a single kernel via SharedWorker; observe cross-tab events. |
| `npm run start:vite-hmr` | End-to-end Vite HMR proof: kernel boot, dev-server start, file edit, HMR patch confirmed. |
| `npm run start:vite-boot` | Tiny harness that just boots a Vite dev server inside the kernel and reports timing. |
| **Parity comparison** | |
| `npm run start:sb-side-by-side` | Head-to-head: real StackBlitz `@webcontainer/api` vs `@dyspel/webcontainer` side by side. |

## Notes

- Every script reuses the same Vite config (`vite.config.js`) and the same
  port `5199`. If that port is taken, Vite will pick the next free one and
  print the URL — the `--open` flag still respects the chosen port.
- The CI parity workflow spawns Vite separately on an ephemeral port
  (`npx vite --port 0`) and is unaffected by these scripts.
- To disable browser auto-launch (e.g. on a headless server) set
  `BROWSER=none`: `BROWSER=none npm run start:realapp`.
