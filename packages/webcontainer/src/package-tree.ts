/**
 * The installed package tree as npm sees it: which copy satisfies which
 * dependency, what is still reachable from the project, and the
 * package-lock.json that records it.
 */

type Deps = Record<string, string>;

/** The package.json fields that decide the tree. */
export interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Deps;
  devDependencies?: Deps;
  optionalDependencies?: Deps;
  peerDependencies?: Deps;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  [key: string]: unknown;
}

/** Installed packages by path (`node_modules/a/node_modules/b`). */
export type Tree = Map<string, Manifest>;

interface Edge { name: string; dev: boolean; optional: boolean; peer: boolean }

export interface Flags { dev?: true; optional?: true; devOptional?: true; peer?: true }

function edgesOf(m: Manifest, root: boolean): Edge[] {
  const edges = new Map<string, Edge>();
  const add = (deps: Deps | undefined, kind: Partial<Edge>) => {
    for (const name of Object.keys(deps ?? {})) edges.set(name, { name, dev: false, optional: false, peer: false, ...kind });
  };
  for (const name of Object.keys(m.peerDependencies ?? {})) {
    add({ [name]: '' }, { peer: true, optional: m.peerDependenciesMeta?.[name]?.optional === true });
  }
  if (root) add(m.devDependencies, { dev: true });
  add(m.dependencies, {});
  add(m.optionalDependencies, { optional: true });
  return [...edges.values()];
}

/** The path of the copy `require(name)` finds from the package at `from` (`''`: the project). */
export function visibleFrom(tree: { has(path: string): boolean }, from: string, name: string): string | null {
  for (let dir = from; ;) {
    const path = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (tree.has(path)) return path;
    if (!dir) return null;
    const i = dir.lastIndexOf('/node_modules/');
    dir = i < 0 ? '' : dir.slice(0, i);
  }
}

/**
 * Every package the project reaches, with npm's lock flags: `dev` when only
 * devDependencies lead to it, `optional` when only optional ones do,
 * `devOptional` when each path is one or the other, `peer` when only peer
 * dependencies do. An optional peer does not keep a package by itself.
 */
export function reachable(root: Manifest, tree: Tree): Map<string, Flags> {
  type Bits = { dev: boolean; optional: boolean; devOptional: boolean; peer: boolean };
  const bits = new Map<string, Bits>();
  const queue: Array<[string, Manifest, Bits]> = [['', root, { dev: false, optional: false, devOptional: false, peer: false }]];
  for (let item = queue.pop(); item; item = queue.pop()) {
    const [path, manifest, from] = item;
    for (const edge of edgesOf(manifest, path === '')) {
      if (edge.peer && edge.optional) continue;
      const to = visibleFrom(tree, path, edge.name);
      if (!to) continue;
      const via: Bits = {
        dev: from.dev || edge.dev,
        optional: from.optional || edge.optional,
        devOptional: from.devOptional || from.dev || from.optional || edge.dev || edge.optional,
        peer: from.peer || edge.peer,
      };
      const had = bits.get(to);
      const now: Bits = had
        ? { dev: had.dev && via.dev, optional: had.optional && via.optional, devOptional: had.devOptional && via.devOptional, peer: had.peer && via.peer }
        : via;
      if (had && had.dev === now.dev && had.optional === now.optional && had.devOptional === now.devOptional && had.peer === now.peer) continue;
      bits.set(to, now);
      queue.push([to, tree.get(to)!, now]);
    }
  }
  const out = new Map<string, Flags>();
  for (const [path, b] of bits) {
    out.set(path, {
      ...(b.dev && { dev: true as const }),
      ...(b.optional && { optional: true as const }),
      ...(b.devOptional && !b.dev && !b.optional && { devOptional: true as const }),
      ...(b.peer && { peer: true as const }),
    });
  }
  return out;
}

/** The indentation and line ending a project's package.json uses; npm writes both files that way. */
export interface Style { indent: string; newline: string }
const DEFAULT_STYLE: Style = { indent: '  ', newline: '\n' };

export function styleOf(json: string): Style {
  if (/^\s*\{\s*\}\s*$/.test(json)) return DEFAULT_STYLE;
  const m = /^\s*\{((?:\r?\n)+)([ \t]+)/.exec(json);
  return m ? { newline: m[1], indent: m[2] } : { newline: '', indent: '' };
}

/** The lockfile follows package.json, except that npm never writes it on one line. */
export function lockStyleOf(json: string): Style {
  const style = styleOf(json);
  return style.indent ? style : DEFAULT_STYLE;
}

export function print(value: unknown, { indent, newline }: Style): string {
  return (JSON.stringify(value, null, indent) + '\n').replace(/\n/g, newline);
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const KEY_ORDER = ['name', 'version', 'lockfileVersion', 'resolved', 'integrity', 'requires', 'packages', 'dependencies'];

/** npm's key order: plain values before objects, then KEY_ORDER, then by name. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  const rank = (k: string) => { const i = KEY_ORDER.indexOf(k); return i < 0 ? KEY_ORDER.length : i; };
  return Object.fromEntries(Object.entries(value)
    .sort(([a, av], [b, bv]) => Number(isObject(av)) - Number(isObject(bv)) || rank(a) - rank(b) || a.localeCompare(b, 'en'))
    .map(([k, v]) => [k, sorted(v)]));
}

/** The lock entry for one installed version, from its registry manifest. */
export function lockEntry(installedAs: string, m: Manifest): Record<string, unknown> {
  const e: Record<string, unknown> = {};
  if (m.name && m.name !== installedAs) e.name = m.name;
  const dist = m.dist as { tarball?: string; integrity?: string } | undefined;
  e.version = m.version;
  if (dist?.tarball) e.resolved = dist.tarball;
  if (dist?.integrity) e.integrity = dist.integrity;
  for (const key of ['peerDependencies', 'peerDependenciesMeta', 'optionalDependencies', 'bundleDependencies', 'engines', 'os', 'cpu', 'libc', 'deprecated']) {
    const v = m[key];
    if (v && (typeof v !== 'object' || Object.keys(v).length > 0)) e[key] = v;
  }
  const deps = Object.entries(m.dependencies ?? {}).filter(([name]) => !(name in (m.optionalDependencies ?? {})));
  if (deps.length > 0) e.dependencies = Object.fromEntries(deps);
  const license = isObject(m.license) ? m.license.type : m.license;
  if (typeof license === 'string' && license) e.license = license;
  const fund = (f: unknown) => (typeof f === 'string' ? { url: f } : f);
  if (m.funding) e.funding = Array.isArray(m.funding) ? m.funding.map(fund) : fund(m.funding);
  const scripts = isObject(m.scripts) ? m.scripts : {};
  if (m.hasInstallScript || scripts.preinstall || scripts.install || scripts.postinstall) e.hasInstallScript = true;
  const bin = typeof m.bin === 'string' ? { [(m.name ?? installedAs).split('/').pop()!]: m.bin } : m.bin;
  if (isObject(bin) && Object.keys(bin).length > 0) {
    e.bin = Object.fromEntries(Object.entries(bin).map(([k, v]) => [k, String(v).replace(/^\.?\//, '')]));
  }
  return e;
}

export interface Lock {
  name?: string; version?: string; lockfileVersion?: number; requires?: boolean;
  packages: Record<string, Record<string, unknown>>;
}

const ROOT_KEYS = ['name', 'version', 'license', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'bin', 'engines', 'workspaces'];

/** package-lock.json (v3) for a project whose packages are `entries`, by path. Unreachable ones are left out. */
export function formatLock(
  root: Manifest, entries: Map<string, Record<string, unknown>>, fallbackName: string, style: Style = DEFAULT_STYLE,
): string {
  const flags = reachable(root, entries as Tree);
  const rootEntry: Record<string, unknown> = {};
  for (const key of ROOT_KEYS) {
    const v = root[key];
    if (v && (typeof v !== 'object' || Object.keys(v).length > 0)) rootEntry[key] = v;
  }
  const packages: Array<[string, unknown]> = [['', sorted(rootEntry)]];
  for (const path of [...flags.keys()].sort((a, b) => a.localeCompare(b, 'en'))) {
    const { dev: _d, optional: _o, devOptional: _do, peer: _p, extraneous: _e, ...entry } = entries.get(path)!;
    packages.push([path, sorted({ ...entry, ...flags.get(path) })]);
  }
  return print({
    name: root.name ?? fallbackName,
    ...(root.version && { version: root.version }),
    lockfileVersion: 3,
    requires: true,
    packages: Object.fromEntries(packages),
  }, style);
}

/** The packages of a v2/v3 lockfile, without the project's own entry; null when there is nothing to reuse. */
export function parseLock(json: string | undefined): Lock | null {
  if (!json) return null;
  try {
    const lock = JSON.parse(json) as Lock;
    return isObject(lock.packages) ? lock : null;
  } catch { return null; }
}

/** Whether a lock already records this project's dependencies and every one of `installed` (`name@version`). */
export function lockCovers(lock: Lock | null, root: Manifest, installed: Iterable<string>): boolean {
  if (!lock) return false;
  const own = lock.packages[''] ?? {};
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    if (JSON.stringify(sorted(own[key] ?? {})) !== JSON.stringify(sorted(root[key] ?? {}))) return false;
  }
  const has = new Set(Object.entries(lock.packages).map(([path, e]) => `${path.slice(path.lastIndexOf('node_modules/') + 13)}@${e.version}`));
  for (const id of installed) if (!has.has(id)) return false;
  return true;
}

// ── saving to package.json ────────────────────────────────────────────────

export type SaveField = 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies';

export interface InstallArgs {
  packages: string[];
  field?: SaveField;
  exact: boolean;
  save: boolean;
  lockfile: boolean;
  ignoreScripts: boolean;
}

const FIELD_FLAGS: Record<string, SaveField> = {
  '-D': 'devDependencies', '--save-dev': 'devDependencies', '-O': 'optionalDependencies', '--save-optional': 'optionalDependencies',
  '-P': 'dependencies', '--save-prod': 'dependencies', '--save-peer': 'peerDependencies',
};
/** npm options whose value is the next word, which is not a package. */
const VALUE_FLAGS = new Set(['--registry', '--prefix', '-C', '--omit', '--include', '--loglevel', '--cache', '--tag', '--workspace', '-w', '--save-prefix', '--userconfig', '--install-strategy', '--before']);

export function parseInstallArgs(args: string[]): InstallArgs {
  const out: InstallArgs = { packages: [], exact: false, save: true, lockfile: true, ignoreScripts: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) out.packages.push(a);
    else if (VALUE_FLAGS.has(a)) i++;
    else if (FIELD_FLAGS[a]) out.field = FIELD_FLAGS[a];
    else if (a === '-E' || a === '--save-exact') out.exact = true;
    else if (a === '--no-save' || a === '--save=false') out.save = false;
    else if (a === '--no-package-lock' || a === '--package-lock=false') out.lockfile = false;
    else if (a === '--ignore-scripts') out.ignoreScripts = true;
  }
  return out;
}

export interface Spec { name: string; target: string | null; range: string }

/** `name`, `name@range`, `name@npm:target@range`. A bare name asks for the `latest` tag. */
export function parseSpec(spec: string): Spec {
  const split = (s: string): [string, string] => {
    const at = s.indexOf('@', 1);
    return at > 0 ? [s.slice(0, at), s.slice(at + 1) || 'latest'] : [s, 'latest'];
  };
  const [name, range] = split(spec);
  if (!range.startsWith('npm:')) return { name, target: null, range };
  const [target, targetRange] = split(range.slice(4));
  return { name, target, range: targetRange };
}

const requested = (s: Spec) => (s.target ? `npm:${s.target}@${s.range}` : s.range);

/**
 * The range npm saves for `asked` when it installed `version`: `^version`
 * for a tag, a version, or a range that allows everything `^version` does;
 * otherwise the range as it was written.
 */
export function savedRange(asked: string, version: string, exact: boolean): string {
  if (exact) return version;
  const caret = `^${version}`;
  const major = Number(version.split('.')[0]);
  const minor = Number(version.split('.')[1]);
  const part = (r: string): boolean => {
    if (/^v?\d+\.\d+\.\d+(?:[-+].*)?$/.test(r) || /^[a-z][\w.-]*$/i.test(r)) return true; // a version or a tag
    if (r === '*' || r === '' || /^>=\s*v?[\d.]+$/.test(r) || /^>\s*v?\d+\.\d+\.\d+$/.test(r)) return true;
    let m = /^\^\s*v?(\d+)/.exec(r) ?? /^[~=]?\s*v?(\d+)(?:\.[x*]){0,2}$/i.exec(r);
    if (m) return Number(m[1]) === major;
    m = /^(?:~\s*)?v?0\.(\d+)(?:\.(?:\d+|[x*]))?$/i.exec(r);
    return !!m && major === 0 && minor > 0 && Number(m[1]) === minor;
  };
  return asked.split('||').some((r) => part(r.trim())) ? caret : asked;
}

const FIELDS: SaveField[] = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * Add `specs` to a copy of package.json. Before the install `versions` is
 * absent and the ranges are the ones asked for; after it, they are the ones
 * npm saves. Without a flag a listed package stays in its field; moving it
 * removes it from the others, except that a peer dependency stays one.
 */
export function withSpecs(pkg: Manifest, specs: Spec[], args: InstallArgs, versions?: Map<string, string>): Manifest {
  const out: Manifest = { ...pkg };
  for (const spec of specs) {
    const listed = FIELDS.filter((f) => out[f] && spec.name in (out[f] as Deps));
    const field = args.field ?? listed[0] ?? 'dependencies';
    const version = versions?.get(spec.name);
    const range = version ? savedRange(spec.range, version, args.exact) : spec.range;
    for (const f of listed) {
      if (f === field || f === 'peerDependencies') continue;
      const { [spec.name]: _moved, ...rest } = out[f] as Deps;
      if (Object.keys(rest).length > 0) out[f] = rest; else delete out[f];
    }
    const deps = { ...(out[field] as Deps | undefined), [spec.name]: requested({ ...spec, range }) };
    out[field] = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b, 'en')));
  }
  return out;
}
