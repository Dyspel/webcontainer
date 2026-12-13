/**
 * Per-module scoping of browser-only globals (P35).
 *
 * The runtime keeps `window === globalThis`, a stub `document` and friends on
 * the global object so that code written for a browser still loads (and, in
 * production, the runtime lives in a real browser realm where those names are
 * real and cannot be removed at all). A guest process is a Node program,
 * though, and a package written for both environments asks which one it is
 * in:
 *
 *     var isBrowser = typeof window !== 'undefined';
 *
 * Told "yes", it takes its browser branch inside a Node program and fails on
 * the first thing the stub cannot answer. Node's answer is "no".
 *
 * What this module decides, per module, from the module's own source:
 *
 *   a name N is HIDDEN in a module  ⇔  N is a browser-only global (below)
 *                                      and the module ASKS about it
 *                                      (`typeof N`, bare — not `typeof N.x`)
 *                                      and the module is not a browser build.
 *
 * Hidden means lexically shadowed by an `undefined` binding in a function
 * wrapped around the module wrapper. It needs no global mutation, so it works
 * the same where `window` is our stub and where it is the browser's own, and
 * it is per-module: a browser build evaluated next keeps the DOM.
 *
 * Why "asks", and not every Node-way module: a module that never asks and
 * simply uses `document` fails in Node with a ReferenceError and loads here on
 * the stub. That leniency is deliberate and older than this file; hiding
 * names from modules that do not ask would only turn those loads into
 * failures. A module that DOES ask is telling us it has a Node branch — and
 * for a module that Node can load, every reference to an undeclared name that
 * Node actually reaches is behind such a test, so answering the test as Node
 * does puts it on the path Node takes.
 *
 * What it does not reach (see tests/dom-globals-node-parity.test.ts, "still
 * different from Node"): questions put to the global object rather than the
 * scope (`globalThis.document`, `global.window`), detection by try/catch, and
 * code compiled at run time (`new Function`, `vm`).
 */

/**
 * Globals a browser page or worker defines and Node (v24) does not.
 * tests/dom-scope.test.ts checks every entry against the real Node binary:
 * a name Node defines must never be hidden.
 *
 * `navigator`, `fetch`, `WebSocket`, `Event`, `EventTarget`, `CustomEvent`,
 * `File`, `Blob`, `FormData`, `BroadcastChannel`, `MessageChannel`,
 * `performance`, `crypto` are absent on purpose — Node has them.
 */
export const BROWSER_ONLY_GLOBALS: readonly string[] = [
  // the environment itself
  'window', 'document', 'self', 'importScripts',
  'WorkerGlobalScope', 'DedicatedWorkerGlobalScope', 'ServiceWorkerGlobalScope',
  // window members used as "am I in a page" tests
  'location', 'history', 'screen', 'top', 'parent', 'frames', 'frameElement',
  'localStorage', 'sessionStorage', 'indexedDB',
  'addEventListener', 'removeEventListener', 'dispatchEvent',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
  'matchMedia', 'getComputedStyle', 'alert', 'customElements',
  // browser-only constructors used as feature tests
  'XMLHttpRequest', 'DOMParser', 'XMLSerializer', 'FileReader', 'Image', 'Audio',
  'Worker', 'SharedWorker',
  'MutationObserver', 'IntersectionObserver', 'ResizeObserver',
  'Node', 'Element', 'Document', 'DocumentFragment', 'ShadowRoot', 'NodeList', 'HTMLCollection',
  'HTMLElement', 'HTMLDocument', 'HTMLCanvasElement', 'HTMLImageElement', 'HTMLVideoElement',
  'HTMLInputElement', 'HTMLIFrameElement', 'HTMLScriptElement', 'HTMLStyleElement',
  'SVGElement', 'SVGSVGElement', 'CSSStyleSheet', 'OffscreenCanvas',
];

/**
 * `typeof N`, bare. `typeof(N)` counts (crc@0.2 writes it that way);
 * `typeof N.x`, `typeof N[x]`, `typeof N(…)` and `typeof N?.x` do not — in
 * Node those throw for an undeclared N, so they are uses, not questions.
 *
 * Textual on purpose: it runs on every module, and a match inside a string
 * or a comment only hides a name from a module that then cannot miss it
 * unless it uses the name unguarded, which Node would refuse too.
 */
const PROBE_RE = new RegExp(
  '(?:^|[^\\w$.])typeof\\s*(?:\\(\\s*)?(' + BROWSER_ONLY_GLOBALS.join('|') + ')(?![\\w$])'
  + '(?!\\s*\\)?\\s*(?:\\.|\\[|\\(|\\?\\.))',
  'g',
);

/** The browser-only globals `source` asks about, in BROWSER_ONLY_GLOBALS order. */
export function probedBrowserGlobals(source: string): string[] {
  if (!source.includes('typeof')) return [];
  const seen = new Set<string>();
  PROBE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PROBE_RE.exec(source)) !== null) {
    seen.add(m[1]);
    // The leading boundary character may be the one the next match needs.
    PROBE_RE.lastIndex = m.index + m[0].length - m[1].length;
  }
  if (seen.size === 0) return [];
  return BROWSER_ONLY_GLOBALS.filter((n) => seen.has(n));
}

/**
 * The CommonJS wrapper, as an expression that evaluates to the module
 * function. With hidden names, the wrapper is itself returned from a function
 * whose parameters are those names, called with none — so each is `undefined`
 * in the module's scope, and the module may still declare any of them itself
 * (a `const document` next to a PARAMETER named document would be a
 * SyntaxError; one scope further out it is ordinary shadowing).
 *
 * Both forms put `body` on the second line, so stack lines do not depend on
 * whether a module asked.
 */
export function wrapModuleSource(params: string, body: string, hidden: readonly string[]): string {
  const inner = `(function(${params}) {\n${body}\n})`;
  if (hidden.length === 0) return inner;
  return `(function(${hidden.join(', ')}) { return ${inner}; })()`;
}

interface PackageJsonShape {
  main?: unknown;
  module?: unknown;
  browser?: unknown;
  exports?: unknown;
}

/** Conditions Node itself can match; a target under only these is a Node target. */
const NODE_CONDITIONS = new Set([
  'node', 'node-addons', 'import', 'require', 'module-sync', 'default',
  // Not matched by Node without --conditions, but the runtime's resolver
  // follows them (dev servers) and they do not make a target a browser build.
  'development', 'production',
]);

function normalizeTarget(t: string): string {
  return t.replace(/^\.\//, '').replace(/^\/+/, '');
}

function collectLeaves(entry: unknown, underBrowser: boolean, browser: Set<string>, node: Set<string>): void {
  if (typeof entry === 'string') {
    (underBrowser ? browser : node).add(normalizeTarget(entry));
    return;
  }
  if (Array.isArray(entry)) {
    for (const item of entry) collectLeaves(item, underBrowser, browser, node);
    return;
  }
  if (!entry || typeof entry !== 'object') return;
  for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
    if (key === 'types') continue;
    if (key === 'browser') collectLeaves(value, true, browser, node);
    else if (key.startsWith('.') || NODE_CONDITIONS.has(key)) collectLeaves(value, underBrowser, browser, node);
    // Any other condition (worker, deno, react-native, …) is neither a
    // browser build nor something Node would be handed: ignored.
  }
}

/**
 * Package-relative files a package publishes ONLY as a browser build: reached
 * through an `exports` `browser` condition or the `browser` field, and not
 * also what Node would be given (`main`, `module`, or an `exports` target
 * outside `browser`). Entries may contain one `*` (pattern exports).
 */
export function browserOnlyTargets(pkg: PackageJsonShape): string[] {
  const browser = new Set<string>();
  const node = new Set<string>();
  if (pkg.exports !== undefined) collectLeaves(pkg.exports, false, browser, node);
  if (typeof pkg.browser === 'string') browser.add(normalizeTarget(pkg.browser));
  else if (pkg.browser && typeof pkg.browser === 'object') {
    for (const v of Object.values(pkg.browser as Record<string, unknown>)) {
      if (typeof v === 'string' && /^\.{0,2}\//.test(v)) browser.add(normalizeTarget(v));
    }
  }
  for (const field of [pkg.main, pkg.module]) {
    if (typeof field !== 'string') continue;
    const m = normalizeTarget(field);
    // `main` may leave the extension or the index file implicit.
    node.add(m); node.add(m + '.js'); node.add(m.replace(/\/+$/, '') + '/index.js');
  }
  if (pkg.main === undefined && pkg.exports === undefined) node.add('index.js');
  return [...browser].filter((t) => !node.has(t));
}

interface PackageTargets {
  exact: Set<string>;
  patterns: RegExp[];
}

/**
 * Which evaluated files are browser builds. Two ways in:
 *
 *   1. the file is one its own package.json publishes only as a browser
 *      build (browserOnlyTargets) — however the resolver came to pick it;
 *   2. it was required by RELATIVE path from a file that is — a browser
 *      entry's own chunks.
 *
 * A bare specifier required from a browser build is a new resolution and is
 * judged on its own package.json.
 */
export class BrowserBuilds {
  private readonly packages = new Map<string, PackageTargets | null>();
  private readonly rootOfDir = new Map<string, string | null>();
  private readonly inherited = new Set<string>();

  constructor(private readonly read: (path: string) => string) {}

  has(file: string): boolean {
    if (this.inherited.has(file)) return true;
    const root = this.packageRoot(file);
    if (root === null) return false;
    const targets = this.targetsOf(root);
    if (targets === null) return false;
    const rel = file.slice(root.length + 1);
    if (targets.exact.has(rel)) return true;
    return targets.patterns.some((re) => re.test(rel));
  }

  /** `child` was required by relative path from `parent`. */
  inherit(parent: string, child: string): void {
    if (parent !== child && this.has(parent)) this.inherited.add(child);
  }

  private packageRoot(file: string): string | null {
    const marker = '/node_modules/';
    const at = file.lastIndexOf(marker);
    if (at >= 0) {
      const rest = file.slice(at + marker.length).split('/');
      const depth = rest[0].startsWith('@') ? 2 : 1;
      if (rest.length <= depth) return null;
      return file.slice(0, at + marker.length) + rest.slice(0, depth).join('/');
    }
    // Project files: the nearest package.json upward that describes a package.
    const slash = file.lastIndexOf('/');
    return slash > 0 ? this.rootFromDir(file.slice(0, slash)) : null;
  }

  private rootFromDir(dir: string): string | null {
    const cached = this.rootOfDir.get(dir);
    if (cached !== undefined) return cached;
    let found: string | null = null;
    if (this.targetsOf(dir) !== null || this.describesPackage(dir)) found = dir;
    else {
      const slash = dir.lastIndexOf('/');
      found = slash > 0 ? this.rootFromDir(dir.slice(0, slash)) : null;
    }
    this.rootOfDir.set(dir, found);
    return found;
  }

  private describesPackage(dir: string): boolean {
    try {
      const pkg = JSON.parse(this.read(dir + '/package.json')) as Record<string, unknown>;
      return typeof pkg.name === 'string' || pkg.exports !== undefined || pkg.browser !== undefined;
    } catch { return false; }
  }

  private targetsOf(root: string): PackageTargets | null {
    const cached = this.packages.get(root);
    if (cached !== undefined) return cached;
    let result: PackageTargets | null = null;
    try {
      const list = browserOnlyTargets(JSON.parse(this.read(root + '/package.json')) as PackageJsonShape);
      if (list.length > 0) {
        result = { exact: new Set<string>(), patterns: [] };
        for (const t of list) {
          const parts = t.split('*');
          if (parts.length === 1) result.exact.add(t);
          else if (parts.length === 2) {
            const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            result.patterns.push(new RegExp('^' + esc(parts[0]) + '.+' + esc(parts[1]) + '$'));
          }
        }
      }
    } catch { /* no package.json, or not JSON: not a browser build */ }
    this.packages.set(root, result);
    return result;
  }
}
