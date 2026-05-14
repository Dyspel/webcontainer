/**
 * npm CLI subcommands that operate on the VFS / registry without going
 * through the package-fetch + dependency-tree install pipeline.
 *
 * Extracted from worker-manager.ts so each command is a pure function
 * with explicit dependencies — makes it easy to test individually and
 * keeps the dispatch table in WorkerManager small.
 *
 * Commands here:
 *   - npm list          (read node_modules tree, print)
 *   - npm prune         (delete node_modules entries not in deps)
 *   - npm init          (write a minimal package.json)
 *   - npm view          (fetch registry metadata)
 *   - npm outdated      (registry latest vs installed)
 *   - npm version       (print or bump version field)
 *
 * NOT here (needs heavier WorkerManager state):
 *   - npm install       (uses PackageFetcher + lifecycle scripts)
 *   - npm uninstall     (uses runScript for prepare hooks)
 *   - npm run           (dispatches arbitrary scripts via runScript)
 *   - npx               (dispatches via execNode)
 */

import type { KernelWasm } from './kernel-bridge.js';
import type { ContainerProcess } from './process.js';

/**
 * The minimum subset of process+kernel state that npm-cli leaf commands
 * need. Pull this out of WorkerManager so each command is independently
 * testable without booting a full WebContainer.
 */
export interface NpmCliCtx {
  kernel: KernelWasm;
  process: ContainerProcess;
  /** Mark the process exit code in the kernel registry. */
  setKernelExit(code: number): void;
}

function readPackageJson(kernel: KernelWasm, cwd: string): Record<string, unknown> {
  const raw = kernel.fs_read_file_utf8(cwd + '/package.json');
  return JSON.parse(raw) as Record<string, unknown>;
}

function writePackageJson(kernel: KernelWasm, cwd: string, pkg: Record<string, unknown>): void {
  kernel.fs_write_file_str(cwd + '/package.json', JSON.stringify(pkg, null, 2) + '\n');
}

function exit(ctx: NpmCliCtx, code: number): void {
  ctx.setKernelExit(code);
  ctx.process.resolveExit(code);
}

/** Walk node_modules collecting package names (handles @scope/pkg). */
function listInstalledNames(kernel: KernelWasm, modulesPath: string): string[] {
  const out: string[] = [];
  let entries: string[] = [];
  try { entries = JSON.parse(kernel.fs_readdir(modulesPath)); } catch { return out; }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    if (entry.startsWith('@')) {
      let sub: string[] = [];
      try { sub = JSON.parse(kernel.fs_readdir(`${modulesPath}/${entry}`)); } catch { /* missing scope dir */ }
      for (const name of sub) out.push(`${entry}/${name}`);
    } else {
      out.push(entry);
    }
  }
  return out;
}

/** `npm list` — print installed top-level packages from node_modules. */
export function execNpmList(ctx: NpmCliCtx, cwd: string): void {
  let pkgName = 'project';
  let pkgVersion = '';
  try {
    const pkg = readPackageJson(ctx.kernel, cwd);
    if (typeof pkg.name === 'string') pkgName = pkg.name;
    if (typeof pkg.version === 'string') pkgVersion = pkg.version;
  } catch { /* missing package.json — show "project" */ }
  ctx.process.pushOutput(`${pkgName}${pkgVersion ? '@' + pkgVersion : ''} ${cwd}\n`);
  const modulesPath = `${cwd}/node_modules`;
  if (!ctx.kernel.fs_exists(modulesPath)) {
    ctx.process.pushOutput('(empty)\n');
    return exit(ctx, 0);
  }
  const pkgs = listInstalledNames(ctx.kernel, modulesPath).sort();
  for (const name of pkgs) {
    let version = '';
    try {
      const pj = JSON.parse(ctx.kernel.fs_read_file_utf8(`${modulesPath}/${name}/package.json`));
      version = typeof pj.version === 'string' ? pj.version : '';
    } catch { /* missing pkg/package.json */ }
    ctx.process.pushOutput(`├── ${name}${version ? '@' + version : ''}\n`);
  }
  exit(ctx, 0);
}

/** `npm prune` — remove node_modules entries not listed in package.json. */
export function execNpmPrune(ctx: NpmCliCtx, cwd: string): void {
  let pkg: Record<string, unknown>;
  try { pkg = readPackageJson(ctx.kernel, cwd); }
  catch {
    ctx.process.pushOutput('npm ERR! Could not read package.json\n');
    return exit(ctx, 1);
  }
  const allowed = new Set<string>([
    ...Object.keys((pkg.dependencies as Record<string, string>) || {}),
    ...Object.keys((pkg.devDependencies as Record<string, string>) || {}),
    ...Object.keys((pkg.optionalDependencies as Record<string, string>) || {}),
    ...Object.keys((pkg.peerDependencies as Record<string, string>) || {}),
  ]);
  const modulesPath = `${cwd}/node_modules`;
  if (!ctx.kernel.fs_exists(modulesPath)) return exit(ctx, 0);
  const installed = listInstalledNames(ctx.kernel, modulesPath);
  let pruned = 0;
  for (const name of installed) {
    if (!allowed.has(name)) {
      try { ctx.kernel.fs_rm(`${modulesPath}/${name}`, true); pruned++; } catch { /* ignore */ }
    }
  }
  ctx.process.pushOutput(`pruned ${pruned} package${pruned === 1 ? '' : 's'}\n`);
  exit(ctx, 0);
}

/** `npm init` — write a minimal package.json when one doesn't exist. */
export function execNpmInit(ctx: NpmCliCtx, args: string[], cwd: string): void {
  const pkgPath = `${cwd}/package.json`;
  if (ctx.kernel.fs_exists(pkgPath) && !args.includes('-y') && !args.includes('--yes')) {
    ctx.process.pushOutput('npm WARN: package.json already exists. Use -y to overwrite.\n');
    return exit(ctx, 1);
  }
  const name = cwd.split('/').filter(Boolean).pop() || 'project';
  const pkg = {
    name,
    version: '1.0.0',
    description: '',
    main: 'index.js',
    scripts: { test: 'echo "Error: no test specified" && exit 1' },
    license: 'ISC',
  };
  writePackageJson(ctx.kernel, cwd, pkg);
  ctx.process.pushOutput(`Wrote to ${pkgPath}\n\n${JSON.stringify(pkg, null, 2)}\n`);
  exit(ctx, 0);
}

/** `npm view <pkg> [field]` — fetch registry metadata for a package. */
export function execNpmView(ctx: NpmCliCtx, args: string[]): void {
  const spec = args[0];
  if (!spec) {
    ctx.process.pushOutput('npm ERR! Usage: npm view <package> [field]\n');
    return exit(ctx, 1);
  }
  const field = args[1];
  fetch(`https://registry.npmjs.org/${encodeURIComponent(spec)}`)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((data: Record<string, unknown>) => {
      if (field) {
        const val = data[field];
        ctx.process.pushOutput(
          (typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val ?? '')) + '\n',
        );
      } else {
        const name = data.name as string | undefined;
        const distTags = (data['dist-tags'] as Record<string, string> | undefined) ?? {};
        const latest = distTags.latest;
        const description = (data.description as string | undefined) ?? '';
        const versions = Object.keys((data.versions as Record<string, unknown> | undefined) ?? {});
        ctx.process.pushOutput(`${name}@${latest} | ${description}\n`);
        ctx.process.pushOutput(`versions: ${versions.length}\n`);
      }
      exit(ctx, 0);
    })
    .catch((err: unknown) => {
      ctx.process.pushOutput(`npm ERR! ${err instanceof Error ? err.message : String(err)}\n`);
      exit(ctx, 1);
    });
}

/** `npm outdated` — compare installed versions against registry latest. */
export function execNpmOutdated(ctx: NpmCliCtx, cwd: string): void {
  let pkg: Record<string, unknown>;
  try { pkg = readPackageJson(ctx.kernel, cwd); }
  catch {
    ctx.process.pushOutput('npm ERR! Could not read package.json\n');
    return exit(ctx, 1);
  }
  const deps: Record<string, string> = {
    ...((pkg.dependencies as Record<string, string>) || {}),
    ...((pkg.devDependencies as Record<string, string>) || {}),
  };
  const names = Object.keys(deps);
  if (names.length === 0) return exit(ctx, 0);
  ctx.process.pushOutput('Package           Current   Wanted    Latest\n');
  Promise.allSettled(names.map(async (name) => {
    const latest = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { version?: string }) => d.version ?? '');
    let current = '';
    try {
      const pj = JSON.parse(ctx.kernel.fs_read_file_utf8(`${cwd}/node_modules/${name}/package.json`));
      current = typeof pj.version === 'string' ? pj.version : '';
    } catch { /* not installed */ }
    const wanted = deps[name].replace(/^[\^~]/, '');
    if (current !== latest) {
      ctx.process.pushOutput(`${name.padEnd(18)}${(current || '-').padEnd(10)}${wanted.padEnd(10)}${latest}\n`);
    }
  })).then(() => exit(ctx, 0));
}

/** `npm version [major|minor|patch|x.y.z]` — print or bump version. */
export function execNpmVersion(ctx: NpmCliCtx, args: string[], cwd: string): void {
  let pkg: Record<string, unknown>;
  try { pkg = readPackageJson(ctx.kernel, cwd); }
  catch {
    ctx.process.pushOutput('npm ERR! Could not read package.json\n');
    return exit(ctx, 1);
  }
  const current = (pkg.version as string) || '0.0.0';
  if (args.length === 0) {
    ctx.process.pushOutput(`v${current}\n`);
    return exit(ctx, 0);
  }
  const bumpKind = args[0];
  const parts = current.split('.').map((x) => parseInt(x, 10) || 0);
  while (parts.length < 3) parts.push(0);
  let next: string;
  if (bumpKind === 'major') { parts[0]++; parts[1] = 0; parts[2] = 0; next = parts.join('.'); }
  else if (bumpKind === 'minor') { parts[1]++; parts[2] = 0; next = parts.join('.'); }
  else if (bumpKind === 'patch') { parts[2]++; next = parts.join('.'); }
  else if (/^\d+\.\d+\.\d+/.test(bumpKind)) { next = bumpKind; }
  else {
    ctx.process.pushOutput(`npm ERR! Invalid version: ${bumpKind}\n`);
    return exit(ctx, 1);
  }
  pkg.version = next;
  writePackageJson(ctx.kernel, cwd, pkg);
  ctx.process.pushOutput(`v${next}\n`);
  exit(ctx, 0);
}
