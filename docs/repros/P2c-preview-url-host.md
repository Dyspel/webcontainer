# P2c — preview URL host format (documented self-host divergence)

**Contract row:** `preview URL 'subdomain'/'localhost'` — status `~`.

## Claim strength

We hand out working preview URLs in three formats (`path`, `subdomain`,
`localhost`). We do **not** reproduce StackBlitz's literal preview host
`{port}--{hash}.webcontainer-api.io`. This is a deployment/infrastructure
divergence, not a code gap — and it is unavoidable for any self-hosted
runtime.

## What StackBlitz does

StackBlitz serves every container preview from a URL shaped like:

```
https://{port}--{hash}.webcontainer-api.io/
```

`webcontainer-api.io` is a wildcard domain **StackBlitz owns**, fronted by
**their edge infrastructure**, which maps the `{hash}` sub-label back to the
specific in-browser container instance and proxies the request into it. The
URL is surfaced through `on('server-ready', (port, url) => …)`.

Two things are required to produce that exact host, and **neither is
something a JavaScript library can provide**:

1. **Ownership of the `webcontainer-api.io` wildcard domain** (or any
   wildcard domain). A self-hoster does not own it.
2. **A cross-origin edge/reverse-proxy** that terminates
   `*.webcontainer-api.io` and routes `{hash}` → the right container. That is
   server-side deployment, external to this package.

## Why we cannot make it `✓`

`buildPreviewUrl()` (`src/preview-url.ts`) runs **inside the page**. It has
`globalThis.location` and a port number — nothing more. It cannot mint a URL
on a domain the deployment does not own, and it cannot stand up the edge
router that would make such a URL resolve. Emitting a
`…webcontainer-api.io` string we cannot actually serve would be a
false-parity lie (exactly the class of thing this repo's credibility pass
removed elsewhere).

This is the **same shape of limitation as StackBlitz's own COOP/COEP
requirement** (see `P2c-coep-host-header.md`): a capability the *host
deployment* must provide, which the container library cannot self-supply.

## What we offer instead (all real, all tested)

`tests/preview-url.test.ts` pins every format:

| format | output | needs |
|--------|--------|-------|
| `path` (default) | `{origin}/_container/{port}/` | nothing — no DNS, works everywhere |
| `subdomain` | `{proto}//{port}.{hostname}[:{port}]` | the deployer runs wildcard-subdomain DNS + a reverse proxy |
| `localhost` | `http://localhost:{port}` | a local port binding |

A self-hoster who *does* own a wildcard domain + proxy uses the `subdomain`
format and points their wildcard at the page; the `{port}.` sub-label is the
self-host analogue of StackBlitz's `{port}--{hash}.` label. The byte-for-byte
`webcontainer-api.io` host is intentionally not synthesized.

## Evidence

- `node_modules/@webcontainer/api/dist/index.d.ts` — `on('server-ready',
  ServerReadyListener)` is the surface that yields the preview URL upstream.
- `src/preview-url.ts` — our three-format builder (shared byte-identically by
  same-realm and isolated modes).
- `tests/preview-url.test.ts` — asserts each format's exact output.
