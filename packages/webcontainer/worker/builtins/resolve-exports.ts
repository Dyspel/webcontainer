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
 *   browser > import > default > node > require > <string>
 *
 * Why `browser` wins: the same package may ship a Node-only build (e.g.
 * vue/compiler-sfc has a `node` condition that pulls in `postcss` +
 * `magic-string`) and a browser-safe build. In WebContainer we're always
 * "browser" — `node`'s build path frequently imports binary native deps
 * we cannot serve.
 */
export function resolveBareSubpathViaExports(
  specifier: string,
  fromDir: string,
  read: (path: string) => string,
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
    const entry = exports_[subKey];
    if (entry === undefined) return null;

    // For the `.` entry we only intervene when the package explicitly
    // distinguishes a `browser` build — otherwise let the Rust resolver
    // pick its usual entry so we don't change behavior for plain CJS
    // packages that have nothing better to offer in a browser realm.
    // Subpath entries always go through the walker: when a caller asks
    // for `pkg/sub` we are the one telling them where it lives.
    if (subKey === '.' && !hasBrowserCondition(entry)) return null;

    const rel = pickConditional(entry);
    if (!rel) return null;

    const pkgDir = `${dir}/node_modules/${pkg}`;
    return `${pkgDir}/${rel.replace(/^\.\//, '')}`;
  }

  return null;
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
function pickConditional(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const r = pickConditional(item);
      if (r) return r;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    const obj = entry as Record<string, unknown>;
    for (const key of CONDITION_ORDER) {
      if (key in obj) {
        const r = pickConditional(obj[key]);
        if (r) return r;
      }
    }
  }
  return null;
}

const CONDITION_ORDER = [
  'browser',
  'import',
  'module',
  'default',
  'node',
  'require',
];
