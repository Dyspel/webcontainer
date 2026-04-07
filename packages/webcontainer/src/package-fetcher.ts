/**
 * Fetches npm package metadata and tarballs from the registry.
 * This runs on the JS side because WASM can't make HTTP requests directly.
 */

import type { KernelWasm } from './kernel-bridge.js';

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
    onProgress?: (msg: string) => void
  ): Promise<{ total: number; installed: number; message: string }> {
    const packageJson = JSON.parse(packageJsonStr);
    const allDeps: Record<string, string> = {
      ...packageJson.dependencies,
      ...packageJson.devDependencies,
    };

    const depNames = Object.keys(allDeps);
    if (depNames.length === 0) {
      return { total: 0, installed: 0, message: 'up to date' };
    }

    // Step 1: Fetch metadata for all direct dependencies
    onProgress?.(`Resolving ${depNames.length} dependencies...`);
    const metadata = await this.fetchAllMetadata(depNames, onProgress);

    // Step 2: Resolve in WASM
    onProgress?.('Building dependency tree...');
    const metadataJson = JSON.stringify(metadata);
    const resolveResultJson = this.kernel.npm_resolve(
      packageJsonStr,
      metadataJson
    );
    let resolveResult: ResolveResult;
    try {
      resolveResult = JSON.parse(resolveResultJson);
    } catch {
      throw new Error('Failed to parse dependency resolution result');
    }

    onProgress?.(
      `Resolved ${resolveResult.packages.length} packages, need to fetch ${resolveResult.fetchList.length} tarballs`
    );

    // Step 3: Fetch tarballs
    const tarballs = await this.fetchTarballs(
      resolveResult.fetchList,
      onProgress
    );

    // Step 4: Install via WASM
    onProgress?.('Installing packages...');
    const reportJson = this.kernel.npm_install(
      resolveResultJson,
      JSON.stringify(tarballs)
    );

    try {
      return JSON.parse(reportJson);
    } catch {
      throw new Error('Failed to parse install result');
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
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      throw new Error(
        `Failed to fetch metadata for '${name}': ${response.status} ${response.statusText}`
      );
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
    onProgress?: (msg: string) => void
  ): Promise<unknown[]> {
    const allMetadata: unknown[] = [];
    const fetched = new Set<string>();
    const queue = [...names];

    while (queue.length > 0) {
      // Fetch in batches for parallelism
      const batch = queue.splice(0, 8);
      const newNames = batch.filter((n) => !fetched.has(n));
      if (newNames.length === 0) continue;

      onProgress?.(`Fetching metadata: ${newNames.join(', ')}`);

      const results = await Promise.all(
        newNames.map(async (name) => {
          try {
            return await this.fetchMetadata(name);
          } catch {
            // Package not found — skip it
            return null;
          }
        })
      );

      for (let i = 0; i < newNames.length; i++) {
        fetched.add(newNames[i]);
        const meta = results[i];
        if (!meta) continue;

        allMetadata.push(meta);

        // Discover transitive dependencies from the latest version
        const m = meta as {
          'dist-tags'?: Record<string, string>;
          versions?: Record<
            string,
            { dependencies?: Record<string, string> }
          >;
        };
        const latest = m['dist-tags']?.latest;
        if (latest && m.versions?.[latest]?.dependencies) {
          for (const dep of Object.keys(
            m.versions[latest].dependencies!
          )) {
            if (!fetched.has(dep)) {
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

    // Fetch in parallel batches
    const batchSize = 4;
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
