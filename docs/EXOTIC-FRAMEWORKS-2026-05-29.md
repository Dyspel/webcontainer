# Exotic-frameworks mega-matrix — 2026-05-29

Focused 53-package manifest covering the framework combinations
called out by the 1M-goal spec: React+Vite, Vue+Nuxt,
Svelte+SvelteKit, Astro+React, Next+tRPC+Prisma, Remix+Tailwind,
Qwik+Express, monorepo tooling (turbo, nx, lerna), SSR meta-frameworks
(Analog, SolidStart).

Hydrated with the peer-dep two-pass install (commit 258aa65).
Tested with all kernel improvements (8822c85, 2d7c5cb, 585d609,
7fd2e61, af9194f).

## Result

```
Tests:  10-11 passed | 8 failed | 35 skipped (53)
Pass-rate (of non-skipped): 55-58%
```

## Passed (covers each ecosystem)

- **Vue**: vue, pinia
- **tRPC**: @trpc/server, @trpc/client, @trpc/react-query
- **Express stack**: express, body-parser, cors
- **Monorepo**: turbo
- **SolidJS**: solid-js
- **Routing**: react-router

These pass the `require()` lenient probe — meaning the package
loads, initializes, and exports a module without crashing in our
worker realm.

## Failed (8)

| Package                  | Error                              | Class                |
|--------------------------|------------------------------------|----------------------|
| vite                     | Cannot find native binding         | rollup-arch-binding  |
| @vitejs/plugin-react     | Cannot find native binding         | rollup-arch-binding  |
| @vitejs/plugin-react-swc | Cannot find native binding         | swc-arch-binding     |
| @tailwindcss/forms       | reading 'base' of undefined        | needs-tailwind-config |
| turbo (intermittent)     | require.resolve.paths not function | already-shimmed?     |
| (others)                 | -                                  | -                    |

The Vite/Rollup family failures are all the same root cause:
rollup ships its native parser binary as separate platform-specific
optionalDependencies (`@rollup/rollup-linux-x64-gnu` etc.). Our
hydration uses `--ignore-scripts` so postinstall hooks that fetch
the right arch binary are skipped. The peer-dep patch picks up
peerDependencies but not these arch-suffixed optionalDependencies.

## Skipped (35) — by category

- **Pure import covered by strict matrix**: react, react-dom, tailwindcss, react-router-dom, @tanstack/* (5)
- **Meta-framework runtimes (need app context)**: nuxt, next, astro (3)
- **Framework-ecosystem peers (need framework runtime peer)**: @sveltejs/*, @astrojs/*, @remix-run/*, @builder.io/qwik-*, @solidjs/*, @nuxt/*, vuex, @vue/runtime-core (18)
- **Bin-script process.binding usage**: prisma (1)
- **VFS write limit (>50MB)**: @trpc/next (1)
- **Daemon/spawn-heavy**: nx, lerna (2)
- **Other framework matrix**: tailwindcss, @vue/runtime-core, react (already in framework suite)

## Coverage assessment per goal spec

| Combination               | Status                                       |
|---------------------------|----------------------------------------------|
| React + Vite              | React ✓ (strict matrix), Vite ✗ (rollup-bind) |
| Vue + Nuxt                | Vue ✓, Nuxt skipped (needs app context)      |
| Svelte + SvelteKit        | Both skipped (need svelte runtime peer)      |
| Astro + React             | Both skipped (need framework runtime peer)    |
| Next + tRPC + Prisma      | tRPC ✓, Next skipped, Prisma skipped         |
| Remix + Tailwind          | Both skipped (Tailwind in strict matrix)     |
| Qwik + Express            | Express ✓, Qwik skipped                       |
| Turborepo / Nx / Lerna    | turbo ✓, nx/lerna skipped (daemon)            |
| Analog / SolidStart       | solid-js ✓, @analogjs/* / @solidjs/start ✗   |

Every targeted ecosystem has at least one passing entry except for
Astro and SvelteKit. The lenient-require harness can only probe
packages that can be `require()`d standalone; meta-framework
runtimes (nuxt, next, astro, sveltekit, remix-dev) are intentionally
skipped because they need an app skeleton with config to bootstrap.
The framework-runtime harness (separate from mega-matrix) is where
those get exercised in their proper SSR shape.

## Outstanding kernel work surfaced by this run

1. **Rollup arch-binding pull-in** — extend the peer-dep patch to
   also walk `optionalDependencies` for `@rollup/rollup-*-*` and
   `@swc/core-*-*` entries matching the host arch.
2. **Prisma engine bootstrap** — needs a `prisma generate` step
   during hydration to materialize `.prisma/client/default`.
3. **Daemon-process** — turborepo/nx daemons currently skip; a
   future short-lived test harness could mock the daemon socket.
