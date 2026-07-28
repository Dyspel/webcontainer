# P4 — `require('axios')` returns a namespace, not the callable

Owning layer: kernel-runtime (CJS↔ESM interop / package entry resolution).
Found while building the P4a outbound relay; **not** an outbound-HTTP bug.

## Repro

```
WC_… npx vitest run tests/p4a-outbound-relay.test.ts -t axios
```
Guest, after `npm install axios@1.7.7`:

```js
const axios = require('axios');
axios.get(url);   // TypeError: axios.get is not a function
```

Kernel diagnostic:

```
[diag] evalModule failed in /home/p4a-relay-axios/<eval>:
       TypeError: axios.get is not a function
       at eval (wc:///home/p4a-relay-axios/<eval>:5:15)
```

Working around it with `const axios = m.default ?? m` makes the call succeed,
so the module loads — only its **shape** is wrong.

## Why it matters

Real Node returns the callable `axios` function from `require('axios')`
(axios ships a CJS build). Any package following the
`module.exports = fn` + `exports.default = fn` pattern will mis-shape the
same way, and axios is among the most-required packages on npm — so this
plausibly accounts for a slice of the raw `require()` failures measured in
docs/REQUIRE-PARITY.md (43–57% at scale). This is the B14 pattern again: a
single interop rule with wide blast radius, invisible to the method-surface
parity tables.

## Second symptom (2026-07-27)

With the namespace shape worked around (`m.default ?? m`), the in-container
`npm install axios@1.7.7` returns exit 0 in ~2 s — far too fast to have
fetched anything — and the guest then emits no output at all (not even the
kernel's `[diag]` line). So the package is not merely mis-shaped: it isn't
actually installed/usable in this harness. Both symptoms are captured by the
same P6 investigation; the P4a relay tests skip this case visibly rather
than report a relay failure that isn't one.

## Status

Open. Belongs to **P6 (require-tail floor)** in the chain, not P4 — the P4a
relay tests unwrap the shape explicitly so they test the relay, not this.
Fixing it needs a look at how esbuild-stub/`__esModule` synthesis picks the
entry for dual CJS/ESM packages (see docs/PARITY.md "CJS↔ESM interop").


## PARTIALLY FIXED (P6a, 2026-07-27)

**The require-shape defect is fixed**, and it was a CLASS bug, not an axios
quirk. The exports walker tried the `default` catch-all *before* `require`:

```json
"." : { "browser": { "require": "./dist/browser/axios.cjs",
                     "default": "./index.js" }, ... }
```

`browser` matched correctly, then inside it `default` beat `require` and
returned `./index.js` — axios's ESM entry — so require() produced a module
namespace. Per the exports spec `default` is the fallback and must be tried
LAST; it now is (`worker/builtins/resolve-exports.ts`).

Evidence:
- 27 resolve-exports contracts pass, including the vue/compiler-sfc case
  whose browser build is reachable only through an `import` branch (an
  earlier attempt that reordered `import`/`require` broke 5 of them and was
  reverted).
- Live container probe: `require('axios')` → `typeof = function`,
  `typeof .get = function`. Previously a namespace with `.get` undefined.
- The earlier note here that `npm install axios` was "a no-op in ~2s" was
  WRONG: the install fetches 26 packages and exits 0. Retracted.

## RESOLVED (P6a, 2026-07-27)

The round trip now completes, and the axios case in
`tests/p4a-outbound-relay.test.ts` is a **real assertion in the default
suite** — a real `npm install axios@1.7.7`, a real `require`, a real
`axios.get`, asserting the body only the HOST relay handler can produce.

It took two more fixes after the shape fix, and the diagnosis order matters
because the first one looked sufficient and was not:

**1. Guest `fetch` bypassed the relay.** P4a gave `node:http`/`node:https` a
relay seam, but guest `fetch` was the realm's native fetch, hoisted
unchanged — so the relay covered only half the outbound surface. axios
selects its BROWSER build here, whose adapter never touches `node:http`.
Fixed in `worker/builtins/outbound-fetch.ts` by wrapping fetch rather than
special-casing axios or flipping export conditions: otherwise ky,
supabase-js, openai and every other browser-targeted client would still
bypass the relay. (A relay handler naturally calls `fetch` itself, so this
needed a re-entrancy guard — without it the handler re-entered the wrapper
and blew the stack, which briefly broke the two passing relay cases and made
npm's registry fetches fail as "package not found".)

**2. `XMLHttpRequest` was a no-op stub — the actual blocker.** After fix 1 a
raw `fetch` in the guest reached the relay while `axios.get` still never
settled. A diagnostic showed why:

```
D wrapped=true
D typeof fetch=function XHR=function
D adapter=["xhr","http","fetch"]
D rawfetch=RELAYED:GET:/api      <- fetch works through the relay
D timeout-reached                <- axios.get never settled
```

axios's default adapter order is `["xhr", "http", "fetch"]`, so it picked
XHR — and the guest's `XMLHttpRequest` had `open()`/`send()` as no-ops that
fired no events. **A stub that hangs is worse than an absent global**: a
client that feature-detects would have fallen back to fetch had it found
none. Replaced by `worker/builtins/xhr.ts`, a real implementation over the
relay-aware fetch. Synchronous mode throws rather than reintroducing a
silent hang, since no browser-realm primitive can block on a fetch.

Locked in the default suite by three tests: the axios end-to-end case, a
direct `XMLHttpRequest` relay case (the class, independent of axios's adapter
selection), and the sync-mode throw.

### What this cost, and the general lesson

The original title of this file — "require('axios') returns a namespace" —
named only the first of three independent defects stacked behind one
symptom. Each looked like the whole problem while it was the visible one, and
the first two fixes each left the observable behaviour ("axios.get never
settles") completely unchanged. Only an instrumented probe that printed the
adapter list and the raw-fetch result separated them. A method-surface parity
table would have shown `XMLHttpRequest: present` throughout.
