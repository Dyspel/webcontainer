# P2c — `auth.*` / `configureAPIKey` need a StackBlitz OAuth peer (self-host divergence)

**Contract rows:** `auth.init` / `auth.loggedIn` / `auth.startAuthFlow` /
`auth.logout` / `auth.on` / `configureAPIKey` — status `~`.

## The divergence

The `auth` API and `configureAPIKey` authenticate the WebContainer client
against **StackBlitz's identity origin over OAuth**. A self-hosted, open
runtime has **no such backend to authenticate against** — there is no peer to
complete the flow — so the methods are honest local stubs: `loggedIn()`
resolves (it used to deadlock — see `tests/auth-loggedin-contract.test.ts`),
`init()` reports `need-auth`, and the rest are no-ops. This is a genuine
self-host divergence, documented per the contract rule.

## Upstream ties these to StackBlitz's origin (primary evidence)

From `node_modules/@webcontainer/api/dist/entities.d.ts`, verbatim:

```ts
export interface AuthInitOptions {
    /**
     * StackBlitz' origin.
     * @default https://stackblitz.com
     */
    editorOrigin?: string;
    /** The client id for this OAuth application. */
    clientId: string;
    /**
     * OAuth scope.
     * @see https://www.rfc-editor.org/rfc/rfc6749#section-3.3
     */
    scope: string;
}
```

- `editorOrigin` defaults to **`https://stackblitz.com`** — the auth flow is
  explicitly against StackBlitz's origin.
- `clientId` + `scope` are **OAuth 2.0** (RFC 6749) parameters — this is an
  OAuth authorization-code flow to a StackBlitz-operated authorization
  server.
- `configureAPIKey(key: string)` (`index.d.ts`) supplies a **StackBlitz API
  key** for their commercial/enterprise entitlement.

None of these have a counterpart in a self-hosted deployment: there is no
`stackblitz.com` authorization server to redirect to, no client registered
with it, and no StackBlitz API to key against.

## Why we cannot make it `✓`

Making `auth.init()` return `authorized` would require standing up an OAuth
authorization server and issuing real tokens — which is (a) not what the
open runtime is, and (b) would be faking a "logged in" state that grants
nothing. The truthful behavior is the current stub: the surface exists and is
type-compatible (`src/parity-typecheck.ts` asserts assignability to the
upstream `AuthAPI`), the deadlock is fixed, and the no-op nature is
documented here.

## Evidence

- `node_modules/@webcontainer/api/dist/entities.d.ts` — `AuthInitOptions`
  (`editorOrigin` default `https://stackblitz.com`, OAuth `clientId`/`scope`).
- `tests/auth-loggedin-contract.test.ts` — `loggedIn()` resolves (races a 1s
  timeout), proving the deadlock fix.
- `src/parity-typecheck.ts` — `AuthAPI` shape assignable both directions
  under `tsc --noEmit`.
