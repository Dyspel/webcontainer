/**
 * Fetches npm package metadata and tarballs from the registry.
 * This runs on the JS side because WASM can't make HTTP requests directly.
 */

import type { KernelWasm } from './kernel-bridge.js';
import { formatLock, lockCovers, lockEntry, parseLock, visibleFrom, type Manifest, type Style } from './package-tree.js';

const NPM_REGISTRY = 'https://registry.npmjs.org';

/** Default timeout for fetch requests (30 seconds). */
const FETCH_TIMEOUT_MS = 30_000;

/** Result of resolving dependencies. */
export interface ResolveResult {
  packages: PackageInfo[];
  fetchList: FetchItem[];
}

export interface PackageInfo {
  name: string;
  /** The registry's name for it; differs from `name` for an `npm:` alias. */
  registryName?: string;
  version: string;
  installPath: string;
  tarballUrl: string;
}

export interface FetchItem {
  name: string;
  version: string;
  tarball_url: string;
  integrity: string | null;
}

/**
 * Shrink a list of npm registry package documents down to the
 * fields the WASM resolver actually reads. The raw registry
 * response includes every version's full package.json (readme,
 * maintainers, description, repository, dev-only metadata). For a
 * large tree like Astro's ~600 packages, the combined JSON blew
 * past V8's max string length during `JSON.stringify` and crashed
 * with "Invalid string length". Keeping only name / dist-tags /
 * per-version {dependencies, peerDependencies,
 * optionalDependencies, peerDependenciesMeta, os, cpu, engines,
 * dist.tarball, dist.integrity, dist.shasum} typically cuts the
 * JSON by 10–30× and brings the whole tree comfortably back
 * under the limit.
 */
function trimMetadataForResolver(metadata: unknown[]): unknown[] {
  interface Dist { tarball?: string; integrity?: string; shasum?: string }
  interface Version {
    name?: string;
    version?: string;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, unknown>;
    bin?: string | Record<string, string>;
    scripts?: Record<string, string>;
    main?: string;
    module?: string;
    exports?: unknown;
    type?: string;
    os?: string[];
    cpu?: string[];
    engines?: Record<string, string>;
    dist?: Dist;
  }
  interface RegDoc {
    name?: string;
    'dist-tags'?: Record<string, string>;
    versions?: Record<string, Version>;
  }
  const out: unknown[] = [];
  for (const raw of metadata) {
    if (!raw || typeof raw !== 'object') continue;
    const doc = raw as RegDoc;
    const trimmedVersions: Record<string, Version> = {};
    if (doc.versions) {
      for (const [ver, info] of Object.entries(doc.versions)) {
        if (!info || typeof info !== 'object') continue;
        // Preserve every field the WASM resolver or installer
        // reads. Missing fields break: `bin` → no node_modules/.bin
        // shims → `astro: command not found`. `scripts` → no
        // postinstall discovery. `main`/`module`/`exports`/`type`
        // → wrong entry point picked by node-resolve at runtime.
        const v: Version = {};
        if (info.name) v.name = info.name;
        if (info.version) v.version = info.version;
        if (info.dependencies) v.dependencies = info.dependencies;
        if (info.peerDependencies) v.peerDependencies = info.peerDependencies;
        if (info.optionalDependencies) v.optionalDependencies = info.optionalDependencies;
        if (info.peerDependenciesMeta) v.peerDependenciesMeta = info.peerDependenciesMeta;
        if (info.bin !== undefined) v.bin = info.bin;
        if (info.scripts) v.scripts = info.scripts;
        if (info.main !== undefined) v.main = info.main;
        if (info.module !== undefined) v.module = info.module;
        if (info.exports !== undefined) v.exports = info.exports;
        if (info.type !== undefined) v.type = info.type;
        if (info.os) v.os = info.os;
        if (info.cpu) v.cpu = info.cpu;
        if (info.engines) v.engines = info.engines;
        if (info.dist) {
          const d: Dist = {};
          if (info.dist.tarball) d.tarball = info.dist.tarball;
          if (info.dist.integrity) d.integrity = info.dist.integrity;
          if (info.dist.shasum) d.shasum = info.dist.shasum;
          if (Object.keys(d).length > 0) v.dist = d;
        }
        trimmedVersions[ver] = v;
      }
    }
    out.push({
      name: doc.name,
      'dist-tags': doc['dist-tags'],
      versions: trimmedVersions,
    });
  }
  return out;
}

/**
 * The versions package-lock.json records, per package name. Reads lockfile
 * v2/v3 (`packages`, keyed by install path) and v1 (nested `dependencies`).
 * Only registry entries count: a `link`, a git or a file dependency has no
 * registry version to pin.
 *
 * An alias (`"wrap-ansi-cjs": "npm:wrap-ansi@^7.0.0"`) is installed under
 * its alias path but is a version of the real package, so it pins the real
 * name: v2/v3 record that name in the entry's `name`, v1 in a version of the
 * form `npm:wrap-ansi@7.0.0`. Filed under the alias, the real package's pins
 * lacked the aliased version, the alias's range could not be met, and the
 * whole lock was dropped as stale.
 */
export function lockedVersions(lockJson: string | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (!lockJson) return out;
  let lock: {
    packages?: Record<string, { name?: string; version?: string; link?: boolean; resolved?: string }>;
    dependencies?: Record<string, unknown>;
  };
  try { lock = JSON.parse(lockJson); } catch { return out; }
  const add = (name: string, version: unknown, resolved: unknown) => {
    const alias = typeof version === 'string' ? /^npm:((?:@[^/]+\/)?[^@]+)@(.+)$/.exec(version) : null;
    if (alias) [, name, version] = alias;
    if (!name || typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) return;
    if (typeof resolved === 'string' && !/^https?:/.test(resolved)) return;
    let set = out.get(name);
    if (!set) { set = new Set(); out.set(name, set); }
    set.add(version);
  };
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path || !entry || entry.link) continue;
      const i = path.lastIndexOf('node_modules/');
      if (i < 0) continue;
      const real = typeof entry.name === 'string' && entry.name ? entry.name : path.slice(i + 'node_modules/'.length);
      add(real, entry.version, entry.resolved);
    }
    return out;
  }
  const walk = (deps: Record<string, unknown> | undefined) => {
    if (!deps) return;
    for (const [name, raw] of Object.entries(deps)) {
      const e = raw as { version?: string; resolved?: string; dependencies?: Record<string, unknown> };
      add(name, e?.version, e?.resolved);
      walk(e?.dependencies);
    }
  };
  walk(lock.dependencies);
  return out;
}

/** The package an entry asks the registry for: `npm:other@range` is an alias for `other`. */
function registryName(name: string, range: unknown): string {
  return /^npm:((?:@[^/]+\/)?[^@]+)/.exec(typeof range === 'string' ? range : '')?.[1] ?? name;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/**
 * Narrow each locked package's registry versions to the ones the lock
 * records, so the resolver can only pick those. Packages the lock does not
 * mention (a newly added one) keep every version. A locked version the
 * registry no longer lists leaves that package unpinned rather than
 * unresolvable.
 */
function pinToLock(metadata: unknown[], pins: Map<string, Set<string>>): unknown[] {
  if (pins.size === 0) return metadata;
  return metadata.map((raw) => {
    const doc = raw as { name?: string; 'dist-tags'?: Record<string, string>; versions?: Record<string, unknown> };
    const keep = doc?.name ? pins.get(doc.name) : undefined;
    if (!keep || !doc.versions) return raw;
    const versions: Record<string, unknown> = {};
    for (const v of keep) if (doc.versions[v]) versions[v] = doc.versions[v];
    const kept = Object.keys(versions);
    if (kept.length === 0) return raw;
    const tags = { ...(doc['dist-tags'] ?? {}) };
    if (!versions[tags.latest ?? '']) tags.latest = kept.sort(compareVersions)[kept.length - 1];
    return { ...doc, 'dist-tags': tags, versions };
  });
}

/**
 * PackageFetcher handles the JS-side of npm package management.
 * It fetches registry metadata, passes it to the WASM resolver,
 * downloads tarballs, and triggers installation.
 */
export class PackageFetcher {
  private kernel: KernelWasm;
  private metadataCache = new Map<string, unknown>();

  constructor(kernel: KernelWasm) {
    this.kernel = kernel;
  }

  /**
   * Full npm install flow:
   * 1. Read package.json from VFS
   * 2. Fetch metadata for all dependencies from registry
   * 3. Resolve dependency tree (WASM)
   * 4. Download tarballs
   * 5. Install into VFS (WASM)
   */
  async install(
    packageJsonStr: string,
    onProgress?: (msg: string) => void,
    opts: { ignoreScripts?: boolean; projectRoot?: string; lockfile?: string; unpin?: string[] } = {}
  ): Promise<{ total: number; installed: number; message: string; packages?: PackageInfo[] }> {
    const packageJson = JSON.parse(packageJsonStr);
    // npm 7+ installs the project's own peerDependencies too.
    const peers = Object.entries((packageJson.peerDependencies ?? {}) as Record<string, string>)
      .filter(([name]) => !packageJson.peerDependenciesMeta?.[name]?.optional);
    const allDeps: Record<string, string> = {
      ...Object.fromEntries(peers),
      ...packageJson.devDependencies,
      ...packageJson.dependencies,
      ...packageJson.optionalDependencies,
    };
    packageJsonStr = JSON.stringify({
      ...packageJson,
      dependencies: { ...Object.fromEntries(peers), ...packageJson.devDependencies, ...packageJson.dependencies },
      devDependencies: {},
    });

    const depNames = [...new Set(Object.entries(allDeps).map(([name, range]) => registryName(name, range)))];
    if (depNames.length === 0) {
      return { total: 0, installed: 0, message: 'up to date' };
    }

    // Step 1: Fetch metadata for all direct dependencies
    onProgress?.(`Resolving ${depNames.length} dependencies...`);
    const metadata = await this.fetchAllMetadata(depNames, onProgress);

    // Step 2: Resolve in WASM — retry up to 3 times if transitive
    // deps are missing (the initial metadata crawl may not discover all
    // packages the resolver needs, especially across version ranges).
    // package-lock.json pins every package it records to its locked version,
    // as npm does while the lock still satisfies package.json. When it does
    // not (a range changed, a dependency was added that needs a newer one),
    // the lock is stale: drop the pins and resolve from package.json.
    let pins = lockedVersions(opts.lockfile);
    for (const name of opts.unpin ?? []) pins.delete(name);
    if (pins.size > 0) onProgress?.(`Using package-lock.json (${pins.size} locked packages)`);

    let resolveResult: ResolveResult;
    // Large dep trees (Astro, Next, Nuxt) can miss many packages
    // on the initial crawl; each iteration only surfaces the *next*
    // undiscovered package, so a tree that reveals 15 new packages
    // one-at-a-time needs 15 retries. Old limit was 4 — bumped to
    // give heavy frameworks enough headroom. We still bail if a
    // fetch genuinely fails or the resolver throws a non-missing
    // error, so this isn't an infinite loop.
    // Heavy dep trees (noma-frontend: ~60 direct deps, wagmi +
    // viem + @web3modal + uniswap + chakra pull ~1000 transitive)
    // genuinely need more attempts. Each "attempt" now expands the
    // FULL transitive subtree of the named missing package via
    // BFS, but the Rust resolver still surfaces one new missing
    // package per round (not one per tree), so dozens of rounds
    // are unavoidable until convergence. 200 is a hard ceiling
    // against genuine infinite loops while accommodating any
    // real-world graph we've seen.
    const MAX_RESOLVE_ATTEMPTS = 200;
    for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
      onProgress?.('Building dependency tree...');
      // Registry docs ship the entire versions-history with every
      // version's full package.json (description, readme, maintainers,
      // repository, devDependencies, …). For a heavy dep tree like
      // Astro's (~600 transitive deps), the combined JSON can exceed
      // V8's max string length (~512MB) and crash with "Invalid string
      // length". Strip each metadata entry down to what the resolver
      // actually reads: name, dist-tags, and a version map keyed by
      // version with only runtime fields.
      const trimmedMetadata = pinToLock(trimMetadataForResolver(metadata), pins);
      const metadataJson = JSON.stringify(trimmedMetadata);
      let resolveResultJson: string;
      try {
        resolveResultJson = this.kernel.npm_resolve(
          packageJsonStr,
          metadataJson
        );
        resolveResult = JSON.parse(resolveResultJson);
        break; // success
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Check if the error is "Package 'X' not found in registry"
        const missingMatch = msg.match(/Package '([^']+)' not found/);
        if (missingMatch && attempt < MAX_RESOLVE_ATTEMPTS - 1) {
          const missingPkg = missingMatch[1];
          onProgress?.(`Fetching missing dependency: ${missingPkg}`);
          try {
            // Expand transitively using the BFS crawler — each outer
            // resolver attempt can then surface a genuinely-new
            // missing package rather than another 1-hop-deeper
            // transitive we could have fetched in this round. Heavy
            // graphs (noma-frontend ~60 direct deps, 1000+
            // transitive) were hitting the 40-attempt cap when each
            // round only fetched the named package + its immediate
            // deps; the BFS consolidates N levels into one round.
            //
            // Pre-seed `fetched` with every name already in metadata
            // so fetchAllMetadata doesn't re-fetch (cache-hit is
            // cheap but still unnecessary roundtrips through the
            // fetched-set bookkeeping).
            const knownNames = new Set<string>(
              metadata.map((m) => (m as { name?: string } | null)?.name).filter((n): n is string => !!n),
            );
            const newMetas = await this.fetchAllMetadata(
              [missingPkg],
              onProgress,
              knownNames,
            );
            if (!newMetas.some((m) => (m as { name?: string } | null)?.name === missingPkg)) {
              throw new Error('the registry has no such package');
            }
            for (const m of newMetas) {
              const n = (m as { name?: string } | null)?.name;
              if (n && !knownNames.has(n)) metadata.push(m);
            }
            continue; // retry resolve
          } catch (fetchErr) {
            // Preserve the ORIGINAL fetch error so we can see WHICH
            // transitive package failed (network / 404 / etc) rather
            // than masking it as the resolver's "not found" message.
            const fetchMsg = fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
            throw new Error(`${msg} — while expanding transitive deps: ${fetchMsg}`);
          }
        }
        if (pins.size > 0) {
          onProgress?.(`package-lock.json does not satisfy package.json (${msg}); resolving from package.json`);
          pins = new Map();
          continue;
        }
        throw new Error(msg);
      }
    }
    resolveResult = resolveResult!;

    // Companions: a package whose native part cannot load here gets the
    // wasm build of the same version installed beside it, as the project's
    // own dependency so it is found from everywhere. Each is published in
    // lockstep with its package. The lockfile leaves them out (nothing in
    // the project's manifests reaches them), so it stays what npm writes.
    //  - rollup: its native parser is a .node binary; without a real parser
    //    `vite build` / rollup production builds fail ("Unknown node type").
    //    @rollup/wasm-node returns the real AST buffer, and node-runtime
    //    routes the native binding to it (B7).
    //  - next: Next looks for @next/swc-wasm-nodejs first under
    //    process.versions.webcontainer. Missing, it downloads it at the first
    //    `next dev` (then both native Linux builds, hundreds of MB), and the
    //    copy it unpacks into node_modules/next/wasm is too big to compile on
    //    a browser's main thread. Installed, it is precompiled like any other.
    // Non-fatal: on any failure the install goes on without them.
    for (const [host, companion] of [['rollup', '@rollup/wasm-node'], ['next', '@next/swc-wasm-nodejs']] as const) {
      const hostPkg = resolveResult.packages.find((p) => p.name === host);
      if (!hostPkg || resolveResult.packages.some((p) => p.name === companion)) continue;
      try {
        onProgress?.(`Provisioning ${companion}@${hostPkg.version} (the container's build of ${host})...`);
        const augmented = {
          ...packageJson,
          dependencies: { ...JSON.parse(packageJsonStr).dependencies, [companion]: hostPkg.version },
          devDependencies: {},
        };
        const extra = await this.fetchAllMetadata([companion], onProgress);
        metadata.push(...extra);
        const merged = pinToLock(trimMetadataForResolver(metadata), pins);
        const augResolve = JSON.parse(this.kernel.npm_resolve(JSON.stringify(augmented), JSON.stringify(merged))) as ResolveResult;
        if (augResolve.packages.some((p) => p.name === companion)) {
          resolveResult = augResolve;
          packageJsonStr = JSON.stringify(augmented);
        }
      } catch (err) {
        onProgress?.(`${companion} provisioning skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const resolveResultJson = JSON.stringify({
      packages: resolveResult.packages,
      fetchList: resolveResult.fetchList,
    });

    onProgress?.(
      `Resolved ${resolveResult.packages.length} packages, need to fetch ${resolveResult.fetchList.length} tarballs`
    );

    // Step 3: Fetch tarballs
    const tarballs = await this.fetchTarballs(
      resolveResult.fetchList,
      onProgress
    );

    // Step 4: Install via WASM — pass the cwd so sub-project installs
    // land their node_modules at the right directory instead of
    // pooling into the kernel's default workdir.
    onProgress?.('Installing packages...');
    const reportJson = this.kernel.npm_install(
      resolveResultJson,
      JSON.stringify(tarballs),
      opts.projectRoot
    );

    let report: { total: number; installed: number; message: string };
    try {
      report = JSON.parse(reportJson);
    } catch {
      throw new Error('Failed to parse install result');
    }

    // Step 5: Run lifecycle scripts (postinstall) for installed packages
    // (unless --ignore-scripts was passed — matches npm semantics).
    if (opts.ignoreScripts) {
      onProgress?.('Skipping package lifecycle scripts (--ignore-scripts)');
    } else {
      await this.runLifecycleScripts(resolveResult.packages, onProgress);
    }

    return { ...report, packages: resolveResult.packages };
  }

  /**
   * package-lock.json for what was just installed, or null when `previous`
   * already records it.
   *
   * The container installs no native platform packages, but the lock lists
   * them, as npm's does on every platform: npm does not add an optional
   * dependency the lock lacks, so on the developer's machine `npm install`
   * would leave rollup or esbuild without its binary (npm/cli#4828).
   */
  async lockfile(
    root: Manifest, installed: PackageInfo[], previous: string | undefined, fallbackName: string, style?: Style,
  ): Promise<string | null> {
    const old = parseLock(previous);
    const manifests = new Map<string, Manifest>();
    const entries = new Map<string, Record<string, unknown>>();
    const add = (path: string, installedAs: string, manifest: Manifest) => {
      manifests.set(path, manifest);
      const before = old?.packages[path];
      entries.set(path, before?.version === manifest.version && before?.resolved ? before : lockEntry(installedAs, manifest));
    };
    for (const p of installed) {
      const name = p.registryName ?? p.name;
      const doc = (await this.fetchMetadata(name)) as { versions?: Record<string, Manifest> };
      const manifest = doc.versions?.[p.version];
      if (!manifest) throw new Error(`no registry manifest for ${name}@${p.version}`);
      add(p.installPath, p.name, { ...manifest, name });
    }
    // Only what the project reaches: the install may have added
    // @rollup/wasm-node for the container's own use.
    const wanted = JSON.parse(formatLock(root, entries, fallbackName)) as { packages: Record<string, unknown> };
    for (const path of entries.keys()) if (!(path in wanted.packages)) { entries.delete(path); manifests.delete(path); }
    if (lockCovers(old, root, [...entries].map(([path, e]) => `${path.slice(path.lastIndexOf('node_modules/') + 13)}@${e.version}`))) return null;

    // Two versions of esbuild each bring their own platform packages.
    const satisfied = (from: string, name: string, range: string): boolean => {
      const path = visibleFrom(entries, from, name);
      return path !== null && (!/^\d+\.\d+\.\d+/.test(range) || entries.get(path)!.version === range);
    };
    let frontier: string[] = ['', ...entries.keys()];
    while (frontier.length > 0) {
      const missing = new Map<string, { from: string; name: string; range: string }>();
      for (const from of frontier) {
        const m = from === '' ? root : manifests.get(from)!;
        const optional = Object.entries(m.optionalDependencies ?? {});
        // A platform package's own dependencies are installed with it.
        const own = manifests.has(from) && !installed.some((p) => p.installPath === from) ? Object.entries(m.dependencies ?? {}) : [];
        for (const [name, range] of [...optional, ...own]) {
          if (!satisfied(from, name, range)) missing.set(`${from}|${name}`, { from, name, range });
        }
      }
      frontier = [];
      const todo = [...missing.values()];
      for (let i = 0; i < todo.length; i += 16) {
        const batch = todo.slice(i, i + 16);
        const found = await Promise.all(batch.map(({ name, range }) => this.manifestFor(name, range)));
        batch.forEach(({ from, name, range }, j) => {
          const manifest = found[j];
          if (satisfied(from, name, range)) return;
          const top = `node_modules/${name}`;
          const path = !entries.has(top) ? top : `${from}/node_modules/${name}`;
          if (entries.has(path)) return;
          // npm records an optional package it cannot find, without a version.
          if (!manifest) { entries.set(path, {}); return; }
          add(path, name, manifest);
          frontier.push(path);
        });
      }
    }
    return formatLock(root, entries, fallbackName, style);
  }

  /** The registry manifest `range` selects, or null when the package or version does not exist. */
  private async manifestFor(name: string, range: string): Promise<Manifest | null> {
    const alias = /^npm:((?:@[^/]+\/)?[^@]+)(?:@(.+))?$/.exec(range);
    const real = alias ? alias[1] : name;
    const want = alias ? alias[2] ?? 'latest' : range;
    if (/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(want) && !this.metadataCache.has(real)) {
      // One version's manifest is a few KB; the whole document can be megabytes.
      try {
        const res = await fetch(`${NPM_REGISTRY}/${encodeURIComponent(real)}/${want}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (res.ok) return (await res.json()) as Manifest;
        if (res.status === 404) return null;
      } catch { /* a browser cannot see a 404 here; the document below settles it */ }
    }
    let doc: { versions?: Record<string, Manifest> };
    try {
      doc = (await this.fetchMetadata(real)) as typeof doc;
    } catch (err) {
      if ((err as { httpStatus?: number }).httpStatus === 404) return null;
      throw err;
    }
    // The kernel's semver picks the version; dependencies are not its business here.
    const versions = Object.fromEntries(Object.entries(doc.versions ?? {}).map(([v, m]) => [v, { name: real, version: v, dist: m.dist }]));
    try {
      const picked = JSON.parse(this.kernel.npm_resolve(
        JSON.stringify({ dependencies: { [real]: want } }),
        JSON.stringify([{ name: real, 'dist-tags': (doc as Record<string, unknown>)['dist-tags'], versions }]),
      )) as ResolveResult;
      return doc.versions?.[picked.packages[0].version] ?? null;
    } catch { return null; }
  }

  /**
   * Scan installed packages for lifecycle scripts (postinstall, install,
   * prepare) and execute them. Runs synchronously via shell_execute for
   * simple scripts, or skips with a warning for scripts that can't run
   * in the container (e.g., node-gyp native builds).
   */
  private async runLifecycleScripts(
    packages: PackageInfo[],
    onProgress?: (msg: string) => void
  ): Promise<void> {
    for (const pkg of packages) {
      const pkgJsonPath = `${pkg.installPath}/package.json`;
      let pkgJsonStr: string;
      try {
        pkgJsonStr = this.kernel.fs_read_file_utf8(pkgJsonPath);
      } catch {
        continue; // Package doesn't have a package.json (shouldn't happen)
      }

      let pkgJson: { scripts?: Record<string, string> };
      try {
        pkgJson = JSON.parse(pkgJsonStr);
      } catch {
        continue;
      }

      const scripts = pkgJson.scripts;
      if (!scripts) continue;

      // Run in order: preinstall → install → postinstall
      for (const lifecycle of ['preinstall', 'install', 'postinstall']) {
        const script = scripts[lifecycle];
        if (!script) continue;

        // Skip native build commands that can't work in the container
        if (script.includes('node-gyp') || script.includes('prebuild') ||
            script.includes('cmake') || script.includes('make ')) {
          onProgress?.(
            `Skipping ${pkg.name} ${lifecycle}: native build not supported in WebContainer`
          );
          continue;
        }
        // Scripts that invoke `node`/`npm`/`npx` can't run through
        // the Rust shell_execute path — those commands are routed
        // via JS dispatch (worker-manager.dispatch), which
        // package-fetcher has no access to from here. In practice
        // every popular postinstall that matches this pattern is a
        // platform-binary downloader (esbuild, sharp, @swc/core,
        // @napi-rs/*) which is either unneeded in the browser
        // (esbuild-wasm stub takes over) or impossible to satisfy.
        // Skip with a clear warning rather than print a noisy
        // "node: command not found" through the Rust shell.
        if (/^\s*(?:node|npm|npx|pnpm|yarn)(\s|$)/.test(script)) {
          onProgress?.(
            `Skipping ${pkg.name} ${lifecycle}: invokes node/npm, assumed platform-binary download`
          );
          continue;
        }

        onProgress?.(`Running ${pkg.name} ${lifecycle}...`);
        try {
          const resultJson = this.kernel.shell_execute(
            script,
            pkg.installPath
          );
          const result = JSON.parse(resultJson) as {
            stdout: string;
            stderr?: string;
            exitCode: number;
          };
          const said = `${result.stdout}${result.stderr ?? ''}`.trim();
          if (result.exitCode !== 0 && said) {
            onProgress?.(`  ${lifecycle} warning: ${said}`);
          }
        } catch (err) {
          onProgress?.(
            `  ${lifecycle} failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
  }

  /**
   * Fetch package metadata from the npm registry.
   */
  async fetchMetadata(name: string): Promise<unknown> {
    if (this.metadataCache.has(name)) {
      return this.metadataCache.get(name)!;
    }

    const url = `${NPM_REGISTRY}/${encodeURIComponent(name)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch (fetchErr) {
      /*
       * Browser CORS-blindness (P13c, measured 2026-07-31): the npm registry
       * sends `access-control-allow-origin: *` on 200s but NOT on 404s, so in
       * a browser realm a cross-origin fetch of a genuinely-absent package
       * REJECTS with TypeError and the status is unobservable. The crawler's
       * `status === 404` skip therefore never fired, and any dependency graph
       * that merely MENTIONS an unpublished package (astro's does, via a
       * non-selected version of @swc/helpers requiring @swc/legacy-helpers)
       * hard-failed the whole install.
       *
       * If the embedder installed an outbound relay (`setOutboundHandler`),
       * retry through it: the relay fetches where CORS does not apply, so the
       * real status becomes observable and the existing 404 skip works as
       * designed. WITHOUT a relay the error is rethrown unchanged — absence
       * must never be inferred from an unobservable transport failure; that
       * is the incomplete-tree guarantee locked by
       * tests/regression-npm-partial-install.test.ts.
       *
       * AbortError is our own timeout, not CORS-blindness — rethrow.
       */
      if ((fetchErr as { name?: string } | null)?.name === 'AbortError') throw fetchErr;
      const relay = (globalThis as {
        __wc_outboundFetch?: (req: { url: string; method: string; headers: Record<string, string> }) =>
          Promise<{ status: number; statusText?: string; body?: Uint8Array }>;
      }).__wc_outboundFetch;
      if (typeof relay !== 'function') throw fetchErr;
      const relayed = await relay({ url, method: 'GET', headers: { Accept: 'application/json' } });
      if (relayed.status < 200 || relayed.status >= 300) {
        const err = new Error(
          `Failed to fetch metadata for '${name}' (via outbound relay): ${relayed.status} ${relayed.statusText ?? ''}`
        ) as Error & { httpStatus?: number };
        err.httpStatus = relayed.status;
        throw err;
      }
      const text = new TextDecoder().decode(relayed.body ?? new Uint8Array());
      const relayedData = JSON.parse(text) as unknown;
      this.metadataCache.set(name, relayedData);
      return relayedData;
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      // Tag the status so the crawler can tell "this package does not exist"
      // (404 — legitimately skippable) from "the registry did not answer"
      // (429/5xx/network — must NOT be treated as absence).
      const err = new Error(
        `Failed to fetch metadata for '${name}': ${response.status} ${response.statusText}`
      ) as Error & { httpStatus?: number };
      err.httpStatus = response.status;
      throw err;
    }

    const data = await response.json();
    this.metadataCache.set(name, data);
    return data;
  }

  /**
   * Fetch metadata for multiple packages, discovering transitive deps.
   */
  private async fetchAllMetadata(
    names: string[],
    onProgress?: (msg: string) => void,
    alreadyFetched?: Set<string>,
  ): Promise<unknown[]> {
    const allMetadata: unknown[] = [];
    // Clone the caller's known-set so we don't mutate it, and seed
    // the crawl so we skip BFS re-discovery for packages that were
    // fetched in an earlier resolver round.
    const fetched = new Set<string>(alreadyFetched ?? []);
    const queue = names.filter((n) => !fetched.has(n));
    /*
     * Who asked for each package.
     *
     * P13c: astro's build could not provision its rollup parser because this
     * fetcher refused the whole install over '@swc/legacy-helpers' — a name the
     * fixture never declares (every package.json in it was grepped) and that
     * the kernel never synthesises (crates/ and worker/ were grepped). The
     * error named the package but not who required it, which is the difference
     * between a fixture pin and a resolver bug — opposite fixes.
     *
     * Note the crawl below walks the last TEN versions of every package and
     * queues the union of their dependencies, so a name can enter here from a
     * version that will never be selected. Recording the parent makes that
     * visible instead of leaving it to be guessed.
     */
    const requiredBy = new Map<string, string>();
    for (const n of names) requiredBy.set(n, '<root>');

    while (queue.length > 0) {
      // Fetch in batches for parallelism. Keep the concurrency
      // reasonable (16) so we don't get throttled by npm's registry
      // CDN; small batches leave a lot of TCP/TLS overhead on the
      // table for typical 100-package trees.
      const batch = queue.splice(0, 16);
      // Dedupe WITHIN the batch — the transitive crawl below pushes
      // one `queue.push(dep)` per dependency appearance across
      // recentVersions, so "is-relative" can land in the queue 12×
      // if it's a dep of 12 versions of the parent. Without this,
      // each duplicate fetched the same tarball and — critically —
      // pushed a full metadata entry into allMetadata, bloating the
      // JSON sent to the Rust resolver past V8's ~512MB string
      // limit on heavy graphs (noma-frontend hit this with
      // `npm ERR! Invalid string length`).
      const newNames = [...new Set(batch.filter((n) => !fetched.has(n)))];
      if (newNames.length === 0) continue;

      onProgress?.(`Fetching metadata: ${newNames.join(', ')}`);

      /*
       * A bare `catch { return null }` used to sit here, commented "Package
       * not found — skip it". It swallowed EVERY failure — 429 rate-limits,
       * 5xx, timeouts, connection resets — as if the package did not exist,
       * and the caller then marked the name `fetched` so it was never
       * retried. The resolver built a tree without that package, `npm
       * install` exited 0, and the gap only surfaced much later as
       * `Cannot find module` at require time.
       *
       * That is how three gated rows failed together on 2026-07-28 while
       * reporting "npm install ok": concurrent installs put enough pressure
       * on the registry that a transitive dep of @vitejs/plugin-react
       * (@rolldown/pluginutils) came back non-200 once, and the install
       * silently shipped an incomplete node_modules.
       *
       * Now: 404 means genuinely absent and is skipped as before. Anything
       * else is retried with backoff and, if it still fails, THROWN — a
       * failed install must fail, not succeed with a hole in it.
       */
      const results = await Promise.all(
        newNames.map(async (name) => {
          const MAX_TRIES = 3;
          let lastErr: unknown;
          for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
            try {
              return await this.fetchMetadata(name);
            } catch (err) {
              const status = (err as { httpStatus?: number } | null)?.httpStatus;
              if (status === 404) return null; // genuinely absent
              lastErr = err;
              if (attempt < MAX_TRIES - 1) {
                await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
              }
            }
          }
          const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
          throw new Error(
            `npm: could not fetch metadata for '${name}' after ${MAX_TRIES} attempts — ${msg}. ` +
            `Required by: ${requiredBy.get(name) ?? '<unknown>'}. ` +
            'Refusing to continue: proceeding would install an incomplete dependency tree.',
          );
        })
      );

      for (let i = 0; i < newNames.length; i++) {
        fetched.add(newNames[i]);
        const meta = results[i];
        if (!meta) continue;

        allMetadata.push(meta);

        // Discover transitive deps from recent versions.
        // Checking ALL versions is too slow for large packages (hundreds
        // of versions × many deps = thousands of metadata fetches).
        // Check the latest version and the last few patch versions.
        const m = meta as {
          'dist-tags'?: Record<string, string>;
          versions?: Record<
            string,
            { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
          >;
        };
        if (m.versions) {
          const allVersions = Object.keys(m.versions);
          // Check at most the latest 10 versions to discover deps
          const recentVersions = allVersions.slice(-10);
          const latestTag = m['dist-tags']?.latest;
          if (latestTag && !recentVersions.includes(latestTag)) {
            recentVersions.push(latestTag);
          }
          // Collect dep names ACROSS versions into a local Set first
          // so `is-relative` (declared in 12 different patch releases)
          // only gets queued once. Without this the queue bloats by
          // O(recentVersions) per transitive package — amplifying the
          // batch-dedupe bug above on heavy graphs.
          const versionDeps = new Set<string>();
          for (const ver of recentVersions) {
            const vinfo = m.versions[ver];
            if (vinfo?.dependencies) {
              for (const [dep, range] of Object.entries(vinfo.dependencies)) {
                versionDeps.add(registryName(dep, range));
              }
            }
            // The WASI build among a package's optional platform bindings
            // (rolldown → @rolldown/binding-wasm32-wasi) is the one binding
            // the container can load; the resolver installs it when its
            // `cpu` is wasm32 (crates/package resolver.rs is_wasm_optional).
            // Native bindings are not fetched at all.
            if (vinfo?.optionalDependencies) {
              for (const dep of Object.keys(vinfo.optionalDependencies)) {
                if (dep.includes('wasm32')) versionDeps.add(dep);
              }
            }
          }
          for (const dep of versionDeps) {
            if (!fetched.has(dep)) {
              if (!requiredBy.has(dep)) requiredBy.set(dep, newNames[i]);
              queue.push(dep);
            }
          }
        }
      }
    }

    return allMetadata;
  }

  /**
   * Fetch and base64-encode tarballs.
   */
  private async fetchTarballs(
    fetchList: FetchItem[],
    onProgress?: (msg: string) => void
  ): Promise<Record<string, string>> {
    const tarballs: Record<string, string> = {};

    // Fetch in parallel batches. 16 keeps the registry from rate-
    // limiting us while still amortising TLS handshake cost across
    // more in-flight requests — previously capped at 4, which left
    // a typical Vite install stuck on network latency for ~20 s.
    const batchSize = 16;
    for (let i = 0; i < fetchList.length; i += batchSize) {
      const batch = fetchList.slice(i, i + batchSize);
      onProgress?.(
        `Downloading ${i + 1}-${Math.min(i + batchSize, fetchList.length)} of ${fetchList.length}...`
      );

      await Promise.all(
        batch.map(async (item) => {
          try {
            const tController = new AbortController();
            const tTimeout = setTimeout(() => tController.abort(), FETCH_TIMEOUT_MS);
            let response: Response;
            try {
              response = await fetch(item.tarball_url, { signal: tController.signal });
            } finally {
              clearTimeout(tTimeout);
            }
            if (!response.ok) {
              throw new Error(`HTTP ${response.status}`);
            }
            const buffer = await response.arrayBuffer();
            const key = `${item.name}@${item.version}`;
            tarballs[key] = arrayBufferToBase64(buffer);
          } catch (err) {
            onProgress?.(
              `Warning: Failed to fetch ${item.name}@${item.version}: ${err}`
            );
          }
        })
      );
    }

    return tarballs;
  }
}

/** Convert an ArrayBuffer to a base64 string. */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  // Process in chunks to avoid call stack overflow and O(n^2) string concat
  const CHUNK_SIZE = 8192;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    chunks.push(String.fromCharCode(...chunk));
  }
  return btoa(chunks.join(''));
}
