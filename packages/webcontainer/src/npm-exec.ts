/**
 * `npx`, `npm exec` and `npm create` / `npm init <initializer>`: what to
 * install and which of its binaries to run. The install and the run are in
 * worker-manager.ts; this file is the part with no I/O.
 */
import { parseSpec } from './package-tree.js';

export interface ExecRequest {
  /** Package specs to make available (`-p`, or the command's own package). */
  packages: string[];
  /** The binary to run, or null when none was named. */
  command: string | null;
  args: string[];
  /** `-y` / `--yes`: install without asking. Asking is not possible here either way. */
  yes: boolean;
  /** `--no` / `--no-install`: run only what is installed. */
  noInstall: boolean;
}

/**
 * Parse npx's and `npm exec`'s arguments. Options come before the command;
 * everything from the command on belongs to it. A leading `--` (as in
 * `npm exec -- vite build`) is dropped.
 */
export function parseExecArgs(argv: string[]): ExecRequest {
  const packages: string[] = [];
  let yes = false;
  let noInstall = false;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { i++; break; }
    if (a === '-y' || a === '--yes') yes = true;
    else if (a === '--no' || a === '--no-install' || a === '--yes=false') noInstall = true;
    else if (a === '-p' || a === '--package') { if (argv[i + 1] !== undefined) packages.push(argv[++i]); }
    else if (a.startsWith('--package=')) packages.push(a.slice('--package='.length));
    else if (a === '-q' || a === '--quiet' || a === '--silent' || a === '--ignore-existing') { /* no output to quiet */ }
    else break;
  }
  const rest = argv.slice(i);
  const spec = rest[0] ?? null;
  // `npx vite@5 build`: the command names a package (and version) when no
  // -p was given; its binary is the package's own.
  if (spec !== null && packages.length === 0) {
    return { packages: [spec], command: null, args: rest.slice(1), yes, noInstall };
  }
  return { packages, command: spec, args: rest.slice(1), yes, noInstall };
}

/**
 * npm's initializer names: `vite@latest` → `create-vite@latest`,
 * `@scope` → `@scope/create`, `@scope/app@2` → `@scope/create-app@2`.
 */
export function initializerPackage(initializer: string): string {
  const { name, range } = parseSpec(initializer);
  const version = initializer.indexOf('@', 1) > 0 ? `@${range}` : '';
  if (name.startsWith('@')) {
    const slash = name.indexOf('/');
    if (slash < 0) return `${name}/create${version}`;
    return `${name.slice(0, slash)}/create-${name.slice(slash + 1)}${version}`;
  }
  return `create-${name}${version}`;
}

/**
 * `npm create <initializer> [args]` / `npm init <initializer> [args]` as npx
 * arguments. npm passes everything after the initializer to it, dropping
 * the first `--` (which only stops npm's own option parsing). Null for a
 * plain `npm init`, which writes a package.json.
 */
export function initArgsToExec(args: string[]): string[] | null {
  const at = args.findIndex((a) => !a.startsWith('-'));
  if (at < 0) return null;
  const rest = args.slice(at + 1);
  const dashes = rest.indexOf('--');
  if (dashes >= 0) rest.splice(dashes, 1);
  return ['--yes', initializerPackage(args[at]), ...rest];
}

/**
 * Which of a package's binaries to run, as npm decides: the only one, or
 * the one named like the package (scope dropped), or `wanted` if given.
 */
export function pickBin(manifest: { name?: string; bin?: string | Record<string, string> }, wanted: string | null): string | null {
  const name = manifest.name ?? '';
  const bare = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
  const bin = manifest.bin;
  if (bin === undefined) return null;
  if (typeof bin === 'string') return wanted === null || wanted === bare ? bare : null;
  const names = Object.keys(bin);
  if (wanted !== null) return names.includes(wanted) ? wanted : null;
  if (names.length === 1) return names[0];
  return names.includes(bare) ? bare : null;
}

/** A directory name for one set of package specs. */
export function execCacheKey(packages: string[]): string {
  let h = 5381;
  for (const ch of [...packages].sort().join('\n')) h = ((h << 5) + h + ch.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * The arguments `npm run <script> …` passes on: positionals, and everything
 * after the first `--`. Options before it (`--silent`, `--port=1`) are npm's.
 */
export function scriptArgs(args: string[]): string[] {
  const dashes = args.indexOf('--');
  const before = dashes < 0 ? args : args.slice(0, dashes);
  const after = dashes < 0 ? [] : args.slice(dashes + 1);
  return [...before.filter((a) => !a.startsWith('-')), ...after];
}

/** Quote one argument for sh, as npm does when it appends it to a script. */
export function shellQuote(arg: string): string {
  if (arg !== '' && /^[\w@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** npm's defaults for the config keys tools ask about through execSync. */
const NPM_CONFIG_DEFAULTS: Record<string, (home: string) => string> = {
  registry: () => 'https://registry.npmjs.org/',
  cache: (home) => `${home}/.npm`,
  'user-agent': () => '',
  'save-exact': () => 'false',
  'legacy-peer-deps': () => 'false',
  'node-linker': () => 'undefined',
};

/**
 * The answer to a read-only npm query run through execSync / spawnSync,
 * which cannot run npm itself: `npm config get <keys>` (or `npm get`),
 * `npm -v`, `npm root`, `npm prefix`. Null for anything else. Next's swc
 * download asks `npm config get registry` this way; with no answer it gave
 * up and `next dev` never compiled a page.
 */
export function npmSyncQuery(
  command: string,
  ctx: { cwd: string; home: string; version: string; env?: Record<string, string>; hasPackageJson(dir: string): boolean },
): string | null {
  if (!/^\s*npm(\s+[\w@:./=-]+)*\s*$/.test(command)) return null;
  const words = command.trim().split(/\s+/).slice(1).filter((w) => !w.startsWith('-') || w === '-v' || w === '--version');
  const [sub, ...rest] = words;
  if (sub === '-v' || sub === '--version') return `${ctx.version}\n`;
  const prefix = () => {
    for (let dir = ctx.cwd; dir && dir !== '/'; dir = dir.slice(0, dir.lastIndexOf('/')) || '/') {
      if (ctx.hasPackageJson(dir)) return dir;
    }
    return ctx.cwd;
  };
  if (sub === 'prefix') return `${prefix()}\n`;
  if (sub === 'root') return `${prefix()}/node_modules\n`;
  const keys = sub === 'get' ? rest : sub === 'config' && (rest[0] === 'get' || rest[0] === 'g') ? rest.slice(1) : null;
  if (keys === null || keys.length === 0) return null;
  const value = (key: string) => {
    const fromEnv = ctx.env?.[`npm_config_${key.replace(/-/g, '_')}`];
    if (fromEnv !== undefined) return fromEnv;
    return NPM_CONFIG_DEFAULTS[key]?.(ctx.home) ?? 'undefined';
  };
  if (keys.length === 1) return `${value(keys[0])}\n`;
  return keys.map((k) => `${k}=${value(k)}\n`).join('');
}
