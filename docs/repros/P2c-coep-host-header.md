# P2c — `BootOptions.coep` is a host-served HTTP header (shared limitation)

**Contract row:** `coep ('require-corp'|'credentialless'|'none')` — status `~`.

## The limitation

`coep` is accepted for type-parity, but the container **cannot enforce it**.
COEP (`Cross-Origin-Embedder-Policy`) is an **HTTP response header on the
top-level document**. Only the server that serves the embedding page can set
response headers; code running *inside* the already-loaded page cannot
retroactively change the document's COOP/COEP. This is identical for
StackBlitz — it is a shared limitation, not a self-host-only gap.

## Upstream says the same thing

From the vendored `@webcontainer/api` type definitions
(`node_modules/@webcontainer/api/dist/index.d.ts`), verbatim:

```ts
/**
 * The value of the COEP header used to load your application.
 *
 * Choosing 'none' will result in no cross-origin isolation headers being used.
 * This will only work on Chromium-based browsers as long as an Origin Trial is
 * supported.
 *
 * This value is fixed the first time a WebContainer is booted, and cannot be
 * changed in successive reboots.
 *
 * For more info about cross-origin isolation, see our docs.
 */
coep?: 'require-corp' | 'credentialless' | 'none';
```

"the COEP header used to **load your application**" — i.e. the header on the
page the deployer serves. StackBlitz's own quickstart requires the embedding
host to send:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp   (or credentialless)
```

so that `SharedArrayBuffer` / cross-origin isolation is available. Without
those host headers, neither StackBlitz nor this runtime gets a
cross-origin-isolated context — the value passed to `boot({ coep })` cannot
substitute for them.

## What we do with the option

We accept and record the value (so a consumer's `boot({ coep })` type-checks
and round-trips), and our SharedArrayBuffer support is proven **when the host
serves the headers** — `tests/sab-availability.test.ts` (5 cases) covers the
`SharedArrayBuffer` + `Atomics` surface that COOP/COEP unlocks. The header
emission itself belongs to the deployment, cited above, and is out of scope
for an in-page library on both runtimes.
