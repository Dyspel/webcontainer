/**
 * Bare-subpath resolution via the importee's package.json `exports` field.
 *
 * Background: Vite's `@vitejs/plugin-vue` does `require('vue/compiler-sfc')`.
 * Vue ships its compiler under a subpath entry in its own exports map:
 *
 *   "exports": {
 *     ".":               { … },
 *     "./compiler-sfc":  { "import": { "browser": "./compiler-sfc/index.browser.mjs", … } },
 *     "./server-renderer": { … }
 *   }
 *
 * The kernel's Rust resolver only handles the `.` entry, so a bare
 * `vue/compiler-sfc` request returns notFound even though vue's own
 * package.json says exactly where to look. This walker fills that gap —
 * it's intentionally pure (just `read`, no I/O coupling) so it can be
 * unit-tested without booting the kernel.
 *
 * Resolution order for a matched entry:
 *   browser > development|production > import > module > default > node > require
 *
 * Why `browser` wins: the same package may ship a Node-only build (e.g.
 * vue/compiler-sfc has a `node` condition that pulls in `postcss` +
 * `magic-string`) and a browser-safe build. In WebContainer we're always
 * "browser" — `node`'s build path frequently imports binary native deps
 * we cannot serve.
 *
 * `development` / `production`: Vue and Svelte ship distinct dev-vs-prod
 * builds keyed on these conditions (dev warnings, source maps, hot APIs
 * vs minified production). In a dev-server context we want the dev
 * build; production builds win when the caller opts out.
 */
export type ResolveExportsOptions = {
  /** When true, prefer `development` conditions; otherwise prefer `production`. */
  dev?: boolean;
};

/**
 * Packages whose NODE build must win over their browser build, because the
 * browser build omits Node-only APIs the consumer calls. Each entry names the
 * API and the measurement.
 *
 * react-dom: `./server` is `{ deno, worker, browser, default }` with NO `node`
 * key — the node build IS the default. server.browser.js ships
 * renderToReadableStream; remix's document render calls
 * renderToPipeableStream, so the browser pick 500'd every request
 * (P24b/P26a, docs/repros/P18b-build-output-served.md).
 */
const NODE_BUILD_PREFERRED = new Set(['react-dom']);

function nodeBuildPreferred(pkg: string): boolean {
  return NODE_BUILD_PREFERRED.has(pkg);
}

export function resolveBareSubpathViaExports(
  specifier: string,
  fromDir: string,
  read: (path: string) => string,
  options?: ResolveExportsOptions,
): string | null {
  // Bail on non-bare specifiers.
  if (
    specifier.startsWith('.')
    || specifier.startsWith('/')
    || specifier.startsWith('#')
  ) return null;

  // Split `vue/compiler-sfc` into pkg=`vue`, subpath=`./compiler-sfc`.
  // Scoped packages: `@scope/name/sub` → pkg=`@scope/name`, sub=`./sub`.
  const parts = specifier.split('/');
  const pkg = specifier.startsWith('@')
    ? parts.slice(0, 2).join('/')
    : parts[0];
  const sub = parts.slice(specifier.startsWith('@') ? 2 : 1).join('/');
  // Both `vue` (no subpath) and `vue/compiler-sfc` (subpath) need our
  // condition walk — the Rust resolver picks `node`/CJS for both, which
  // pulls in chains we can't evaluate (postcss, magic-string, etc). The
  // `.` entry is the special key Node uses for the bare-package case.
  const subKey = sub ? './' + sub : '.';

  const dev = resolveDevFlag(options);

  // Walk up from `fromDir` looking for a `node_modules/<pkg>/package.json`.
  // Mirrors Node's resolver: at each parent dir X, look in `X/node_modules`,
  // but if X itself ends in `/node_modules` skip the redundant lookup —
  // otherwise we'd ask for `…/node_modules/node_modules/<pkg>` which never
  // exists in a flat npm install. Without that skip, the walker bails before
  // ever reaching the hoisted package one level up.
  let dir = fromDir;
  while (dir && dir !== '/') {
    if (dir.endsWith('/node_modules')) {
      // Step past the `/node_modules` segment in one move so the next
      // iteration's `<parent>/node_modules` lookup is correct.
      dir = dir.slice(0, -'/node_modules'.length);
      continue;
    }
    const pkgJsonPath = `${dir}/node_modules/${pkg}/package.json`;
    let pkgStr: string;
    try {
      pkgStr = read(pkgJsonPath);
    } catch {
      const slash = dir.lastIndexOf('/');
      if (slash <= 0) break;
      dir = dir.slice(0, slash);
      continue;
    }

    let pkg_: { exports?: unknown };
    try {
      pkg_ = JSON.parse(pkgStr) as { exports?: unknown };
    } catch {
      return null;
    }

    const exports_ = pkg_.exports as Record<string, unknown> | undefined;
    if (!exports_) return null;

    let entry: unknown = exports_[subKey];
    let star: string | null = null;
    if (entry === undefined) {
      // No exact key — try Node's pattern-key matching (`./dist/*` etc).
      // Patterns are matched longest-prefix first per Node's spec; ties
      // are broken by longest suffix so `./*.js` beats `./*` for foo.js.
      const matched = matchPatternKey(subKey, exports_);
      if (!matched) return null;
      entry = matched.entry;
      star = matched.star;
    }

    // For the `.` entry we only intervene when the package explicitly
    // distinguishes a `browser` build — otherwise let the Rust resolver
    // pick its usual entry so we don't change behavior for plain CJS
    // packages that have nothing better to offer in a browser realm.
    // Subpath entries always go through the walker: when a caller asks
    // for `pkg/sub` we are the one telling them where it lives.
    if (subKey === '.' && !hasBrowserCondition(entry)) return null;

    // Pick CJS-preferring order when no `browser` condition is present
    // anywhere under the entry — that's the @babel/runtime/helpers/* case
    // where the package only distinguishes `node`/`import`, and `import`
    // points at ESM we don't want to wrap. When `browser` IS present we
    // need import-first order so we recurse into the `import: { browser }`
    // shape (vue/compiler-sfc and friends) and still find the browser
    // build.
    /*
     * P26a — browser-preference is a WORKAROUND, not a correctness choice.
     *
     * Real Node never matches `browser`; guest processes here are Node
     * programs. We prefer browser builds only for packages whose NODE build
     * cannot execute in this runtime (postcss/magic-string chains, native
     * deps). Applying that preference globally is what broke react-dom:
     *
     *   vue/compiler-sfc  "./compiler-sfc": { import: { browser, default } }
     *   react-dom/server  "./server":       { browser, default }
     *
     * Structurally identical, opposite required outcomes — so no ordering can
     * serve both (proven: flipping the global order reddened 7 existing rows).
     * The discriminator has to be the PACKAGE, so it is written down here,
     * enumerable and reasoned, instead of hidden in a global bias.
     */
    const hasBrowser = hasBrowserCondition(entry) && !nodeBuildPreferred(pkg);
    const conditionOrder = hasBrowser
      ? (dev ? CONDITION_ORDER_DEV : CONDITION_ORDER_PROD)
      : (dev ? CONDITION_ORDER_DEV_CJS : CONDITION_ORDER_PROD_CJS);

    const rel = pickConditional(entry, conditionOrder);
    if (!rel) return null;

    const pkgDir = `${dir}/node_modules/${pkg}`;
    const toAbs = (r: string): string =>
      `${pkgDir}/${(star !== null ? r.replace(/\*/g, star) : r).replace(/^\.\//, '')}`;

    /*
     * Existence fallback (P23a). The CJS-preferring order exists for
     * @babel/runtime/helpers, whose require targets are real files. But a
     * DECLARED condition target is not necessarily a SHIPPED file: nitro's
     * dependency tracer copies only what the import graph references, so
     * vue-bundle-renderer's traced copy has dist/runtime.mjs and no
     * dist/runtime.cjs — while its exports map still declares both. Picking
     * `require` there resolved to an absent file and every request 500'd
     * (`H3Error: Cannot find module '../routes/renderer.mjs'`, real cause
     * buried two levels down the chain). Real Node uses the import condition
     * for import() and works.
     *
     * So: keep the preferred pick when its target EXISTS; when it does not,
     * re-pick with the opposite condition order and use that target if it
     * exists instead. Nothing changes for any package that ships what it
     * declares.
     */
    const primary = toAbs(rel);
    const exists = (path: string): boolean => {
      try { read(path); return true; } catch { return false; }
    };
    if (!exists(primary)) {
      const altOrder = hasBrowser
        ? (dev ? CONDITION_ORDER_DEV_CJS : CONDITION_ORDER_PROD_CJS)
        : (dev ? CONDITION_ORDER_DEV : CONDITION_ORDER_PROD);
      const altRel = pickConditional(entry, altOrder);
      if (altRel) {
        const alt = toAbs(altRel);
        if (alt !== primary && exists(alt)) return alt;
      }
    }
    return primary;
  }

  return null;
}

/**
 * Find a pattern entry (`"./dist/*"` etc.) in an exports map matching
 * `subKey`. Returns the matched entry and the captured `*` substring.
 *
 * Spec: Node matches longest base (chars before `*`) first; in case of
 * a tie, longest suffix wins. This is what `tsc`'s exports-pattern
 * resolver and the Node ESM loader both do, so packages that publish
 * overlapping patterns (e.g. `"./*"` plus `"./dist/*"`) get the more
 * specific one chosen.
 */
function matchPatternKey(
  subKey: string,
  exports_: Record<string, unknown>,
): { entry: unknown; star: string } | null {
  const patternKeys = Object.keys(exports_).filter(
    (k) => k.includes('*') && k.split('*').length === 2,
  );
  patternKeys.sort((a, b) => {
    const [aPre, aSuf] = a.split('*');
    const [bPre, bSuf] = b.split('*');
    if (bPre.length !== aPre.length) return bPre.length - aPre.length;
    return bSuf.length - aSuf.length;
  });
  for (const key of patternKeys) {
    const [prefix, suffix] = key.split('*');
    if (
      subKey.startsWith(prefix)
      && subKey.endsWith(suffix)
      && subKey.length >= prefix.length + suffix.length
    ) {
      const star = subKey.slice(prefix.length, subKey.length - suffix.length);
      return { entry: exports_[key], star };
    }
  }
  return null;
}

/**
 * Resolve a `#`-prefixed subpath import against a package.json `imports` map.
 *
 * P29a. `@wisemen/nestjs-nats` publishes `{"#src/*": "./dist/*"}` and failed
 * with `Cannot find module '#src/cloud-event/cloud-event.js'`: the resolver
 * matched `imports` keys EXACTLY, so a pattern key never matched anything.
 * Node's algorithm is the same one already implemented here for `exports` —
 * longest-base-then-longest-suffix pattern selection plus conditional
 * resolution — so this reuses `matchPatternKey`/`pickConditional` rather than
 * growing a second, subtly different copy.
 *
 * Returns a package-relative target (e.g. `./dist/x.js`), or null.
 */
export function resolveSubpathImports(
  specifier: string,
  imports: unknown,
  conditions: readonly string[] = ['node', 'require', 'default'],
): string | null {
  if (!specifier.startsWith('#') || !imports || typeof imports !== 'object') return null;
  const map = imports as Record<string, unknown>;

  // Exact key wins over any pattern, as in Node.
  if (Object.prototype.hasOwnProperty.call(map, specifier)) {
    const picked = typeof map[specifier] === 'string'
      ? (map[specifier] as string)
      : pickConditional(map[specifier], conditions);
    return picked ?? null;
  }

  const m = matchPatternKey(specifier, map);
  if (!m) return null;
  const target = typeof m.entry === 'string'
    ? m.entry
    : pickConditional(m.entry, conditions);
  if (typeof target !== 'string') return null;
  // Substitute the captured `*`. Node replaces every occurrence in the target.
  return target.includes('*') ? target.split('*').join(m.star) : target;
}

/**
 * True if the conditional-exports tree under `entry` contains a `browser`
 * condition at any depth. Used to gate the `.`-entry override so we only
 * pick a browser build when the package author explicitly published one.
 */
function hasBrowserCondition(entry: unknown): boolean {
  if (Array.isArray(entry)) return entry.some(hasBrowserCondition);
  if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    if ('browser' in obj) return true;
    for (const v of Object.values(obj)) {
      if (hasBrowserCondition(v)) return true;
    }
  }
  return false;
}

/**
 * Recursively pick a string entry from a conditional-exports object.
 * Mirrors Node's resolver preference order with one deviation: we put
 * `browser` first because WebContainer is always a browser target.
 *
 * Accepts string, object, or array (Node's fallback-array shape).
 */
function pickConditional(entry: unknown, order: readonly string[]): string | null {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const r = pickConditional(item, order);
      if (r) return r;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    for (const key of order) {
      if (key in obj) {
        const r = pickConditional(obj[key], order);
        if (r) return r;
      }
    }
  }
  return null;
}

/**
 * Resolve the dev/prod flag. Explicit option wins; otherwise inspect
 * `process.env` if it's reachable (worker realms have it). Default: prod,
 * because most WebContainer consumers are previewing a built site.
 */
function resolveDevFlag(options?: ResolveExportsOptions): boolean {
  if (options && typeof options.dev === 'boolean') return options.dev;
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    if (env) {
      if (env.WC_RESOLVE_DEV === '1' || env.WC_RESOLVE_DEV === 'true') return true;
      if (env.WC_RESOLVE_DEV === '0' || env.WC_RESOLVE_DEV === 'false') return false;
      if (env.NODE_ENV === 'development') return true;
    }
  } catch {
    // fall through
  }
  return false;
}

// `default` is the exports-spec CATCH-ALL and must be tried LAST. Having it
// ahead of `require`/`node` silently shadowed more specific branches:
//
//   axios: { browser: { require: './dist/browser/axios.cjs',
//                       default: './index.js' }, ... }
//
// `browser` matched correctly, then INSIDE it `default` won over `require`
// and handed back ./index.js — axios's ESM entry. require('axios') therefore
// produced a module namespace whose callable sat under `.default`, so
// `axios.get` was undefined (docs/repros/P4-axios-require-shape.md). The
// shape is generic to dual-published packages, so this misresolved a class
// of them, not just axios.
//
// `import` deliberately stays ahead of `require` here: a package whose
// browser build is reachable only through an `import` branch
// (vue/compiler-sfc: { node: …, import: { browser: … } }) must still find it.
// P8a POLICY REVERSAL (2026-07-29): `browser` moved from FIRST to
// second-to-last. The browser-first rule broke Astro entirely, and the break
// was invisible for months because an error-stub patch (L8an) converted it to
// a green 200: @astrojs/compiler ships
//   { browser: dist/browser/index.js, import: dist/node/index.js, ... }
// and its browser build requires an explicit initialize(wasmURL) call the
// node build performs automatically. Browser-first handed Astro's dev server
// — a Node program — the uninitialized browser compiler, so EVERY .astro
// compile threw "You need to call \"initialize\" before calling this".
//
// The parity argument is decisive: real Node never matches `browser`, and
// real StackBlitz resolves node builds for in-container processes (Astro
// works there). Guest processes here ARE Node programs. `browser` stays in
// the order at all — ahead of `default` — only so a package shipping NOTHING
// but a browser build still resolves, which is more grace than real Node
// gives.
//
// P26a: `browser` sits AFTER `default`, not before it.
//
// The paragraph above already established the parity argument — real Node
// never matches `browser`, and guest processes here ARE Node programs — but
// left `browser` ahead of `default` as "grace" for packages shipping nothing
// else. That grace was not free: react-dom@18 declares
//     "./server": { "deno": …, "worker": …, "browser": "./server.browser.js",
//                   "default": "./server.node.js" }
// with NO `node` key at all — the node build IS the default. Browser-ahead-of
// -default therefore handed remix's document render server.browser.js, which
// ships renderToReadableStream and not the renderToPipeableStream it calls.
//
// Ordering `browser` last preserves BOTH intents exactly: when a package has
// a `default`, we take it (real-Node parity); when it ships only a browser
// build, `browser` is still reachable and still resolves (the grace). No
// per-runtime condition plumbing is needed to get this right — the ordering
// alone expresses "match what Node matches, then be generous".
const CONDITION_ORDER_DEV = [
  'development',
  'import',
  'module',
  'node',
  'require',
  'browser',
  'default',
];

const CONDITION_ORDER_PROD = [
  'production',
  'import',
  'module',
  'node',
  'require',
  'browser',
  'default',
];

// CJS-only fallback orders: used when the matched entry has no `browser`
// condition anywhere. Putting `require`/`node` before `import` makes the
// walker pick the CJS sibling for @babel/runtime/helpers/* and similar
// packages, instead of returning ESM that needs default-wrapping (which
// breaks `var fn = require('...'); fn(...)` callers).
const CONDITION_ORDER_DEV_CJS = [
  'development',
  'require',
  'node',
  'module',
  'import',
  'default',
];

const CONDITION_ORDER_PROD_CJS = [
  'production',
  'require',
  'node',
  'module',
  'import',
  'default',
];
