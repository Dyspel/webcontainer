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
 * So the QUESTION is answered as Node answers it, per module, and nothing
 * else changes:
 *
 *   `typeof N` evaluates to "undefined" in a module  ⇔
 *       N is a browser-only global (below),
 *       the N in that expression is the global one, not a binding of the
 *         module's own (decided on the syntax tree, by scope),
 *       the module is not a browser build,
 *       and what the global object holds for N is still what the runtime
 *         put there — the guest has not defined N itself.
 *
 * The expression is rewritten in place to ask a per-runtime helper; no global
 * is touched, so it works the same where `window` is our stub and where it is
 * the browser's own, and a browser build evaluated next keeps the DOM.
 *
 * USES are left alone. A module that reads `document.body` still finds the
 * stub, whether or not it asked first. That leniency is deliberate and older
 * than this file, and two things depend on it:
 *
 *   - modules that never ask and simply use the DOM (Node rejects them with a
 *     ReferenceError; they load here);
 *   - modules that ask in one place and decide in another. The first design
 *     here hid the NAME (a lexical shadow bound to undefined). It met both
 *     measured rates and still broke two packages Node loads: vue3-gnap asks
 *     `typeof window` in its UMD header, then enters a branch on
 *     `globalThis.document?.body` and calls `window.matchMedia()`; lay-excel's
 *     core-js asks `typeof document`, then picks its MutationObserver path
 *     from `global.MutationObserver` and calls `document.createTextNode()`.
 *     Hiding the name made one file half-browser, half-Node. Answering only
 *     the question cannot: where Node's answer sends the module down its Node
 *     path, nothing else is different; where the module decides some other
 *     way, it sees exactly what it saw before.
 *
 * "The guest has not defined N itself": Node has no `window`, but a program
 * may make one (`global.window = dom.window`, `global.self = global`,
 * `global.XMLHttpRequest = require('xhr2')`), and then it exists for every
 * module — from that moment, as in Node. Checked when the question is asked:
 * the value on the global object is no longer the one the runtime started
 * with, or a write to N on the global object has run (those are marked too,
 * which covers `global.self = global`, where the value does not change).
 *
 * What it does not reach (tests/dom-globals-node-parity.test.ts, "still
 * different from Node"): questions put to the global object rather than the
 * scope (`globalThis.document`, `global.window`), detection by try/catch, and
 * code compiled at run time (`new Function`, `vm`). A source the parser
 * rejects is left exactly as it was.
 */

import * as acorn from 'acorn';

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
  'CharacterData', 'Text', 'Comment', 'DocumentType', 'DOMTokenList',
];

/** Open-ended families: every `HTML…Element` and `SVG…Element` constructor. */
const FAMILY_SOURCE = '(?:HTML|SVG)[A-Za-z]*Element';
const FAMILY_RE = new RegExp('^' + FAMILY_SOURCE + '$');
const NAME_SOURCE = BROWSER_ONLY_GLOBALS.join('|') + '|' + FAMILY_SOURCE;

/** True for a name this module may hide. */
export function isBrowserOnlyGlobal(name: string): boolean {
  return BROWSER_ONLY_GLOBALS.includes(name) || FAMILY_RE.test(name);
}

/**
 * `typeof N`, bare, as text: the cheap test for "is there anything here to
 * look at". `typeof(N)` counts (crc@0.2 writes it that way); `typeof N.x`,
 * `typeof N[x]`, `typeof N(…)` and `typeof N?.x` do not — in Node those
 * throw for an undeclared N, so they are uses, not questions.
 *
 * Only a prefilter. What is actually rewritten is decided on the syntax tree
 * (scopeBrowserGlobals), so a match in a string or a comment costs a parse
 * and changes nothing.
 */
const PROBE_RE = new RegExp(
  '(?:^|[^\\w$.])typeof\\s*(?:\\(\\s*)?(' + NAME_SOURCE + ')(?![\\w$])'
  + '(?!\\s*\\)?\\s*(?:\\.|\\[|\\(|\\?\\.))',
  'g',
);

/** The browser-only globals `source` asks about, as text: listed names in list order, then family names. */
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
  const listed = BROWSER_ONLY_GLOBALS.filter((n) => seen.delete(n));
  return seen.size === 0 ? listed : [...listed, ...[...seen].sort()];
}

/** The names Node code uses for the global object. */
const GLOBAL_RECEIVERS = new Set(['global', 'globalThis', 'GLOBAL']);

/**
 * A write to a browser-only global on the global object, as text:
 *
 *     global.N = …      globalThis['N'] = …      GLOBAL.N = …
 *     Object.defineProperty(global, 'N', …)
 *
 * `window.N = …` and `self.N = …` are browser code, which a module on its
 * Node path does not run. A bare `N = …` is not counted either: in sloppy
 * code it creates a global, but as text it is overwhelmingly an assignment to
 * a local (`self = this;`, Sizzle's `document = doc;`).
 *
 * A prefilter, like PROBE_RE — and the fallback when a source cannot be
 * parsed, where a match makes the name the guest's outright. That is the
 * generous direction: the name is visible again, which is how it was before.
 */
const WRITE_RE = new RegExp(
  '(?:^|[^\\w$.])(?:global|globalThis|GLOBAL)\\s*(?:\\.\\s*(' + NAME_SOURCE + ')|\\[\\s*[\'"`](' + NAME_SOURCE + ')[\'"`]\\s*\\])\\s*=(?!=)'
  + '|defineProperty\\s*\\(\\s*(?:global|globalThis|GLOBAL)\\s*,\\s*[\'"`](' + NAME_SOURCE + ')[\'"`]',
  'g',
);

/** The browser-only globals `source` writes on the global object, as text. */
export function writtenBrowserGlobals(source: string): string[] {
  // Every alternative needs one of these words; most modules have neither
  // next to a browser-only name, and many have neither at all.
  if (!source.includes('lobal') && !source.includes('GLOBAL')) return [];
  const seen = new Set<string>();
  WRITE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WRITE_RE.exec(source)) !== null) {
    seen.add(m[1] ?? m[2] ?? m[3]);
  }
  return [...seen];
}

/** The two helpers a rewritten module calls; wrapper parameters of that module. */
export const DOM_ABSENT = '__wcDomAbsent';
export const DOM_DEFINED = '__wcDomDefined';

export interface ScopedSource {
  /** The source to evaluate: rewritten, or the input itself when nothing applied. */
  source: string;
  /** `typeof N` expressions rewritten. */
  probes: number;
  /** Writes to `global.N` that now mark N as the guest's when they run. */
  writes: number;
  /** False when the source had something to look at and could not be parsed. */
  parsed: boolean;
}

interface Scope {
  parent: Scope | null;
  /** The nearest function scope: where `var` lands. */
  fn: Scope;
  names: Set<string> | null;
}

interface AstNode {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return !!value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}

/** Identifiers a binding pattern declares. */
function patternNames(pattern: unknown, out: string[]): void {
  if (!isNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier': out.push(pattern.name as string); break;
    case 'ObjectPattern': for (const p of pattern.properties as unknown[]) patternNames(isNode(p) && p.type === 'Property' ? p.value : p, out); break;
    case 'ArrayPattern': for (const e of pattern.elements as unknown[]) patternNames(e, out); break;
    case 'AssignmentPattern': patternNames(pattern.left, out); break;
    case 'RestElement': patternNames(pattern.argument, out); break;
    default: break;
  }
}

/**
 * Rewrite, in `source`, every `typeof N` whose N is a browser-only global and
 * resolves to the GLOBAL binding (no enclosing scope of the module declares
 * it), and mark every write to `global.N`.
 *
 *   typeof window
 *     → typeof(typeof __wcDomAbsent=="function"&&__wcDomAbsent("window")?void 0:typeof window=="undefined"?void 0:window)
 *
 *   global.self = X
 *     → global.self = (typeof __wcDomDefined=="function"&&__wcDomDefined("self"),X)
 *
 * Shape of the replacements, each for a reason:
 *   - still a `typeof` expression, beginning with the same token, so operator
 *     precedence and automatic semicolon insertion are what they were (a
 *     replacement beginning with `(` would turn the line above it into a
 *     call);
 *   - one line, so no stack line moves;
 *   - self-contained: a function that is `toString()`ed and compiled in
 *     another realm finds no helper and falls through to the real `typeof`,
 *     which never throws.
 *
 * Scopes are resolved conservatively: a function declaration counts for both
 * its block and its function, so when in doubt an expression is left alone.
 */
export function scopeBrowserGlobals(source: string): ScopedSource {
  const untouched: ScopedSource = { source, probes: 0, writes: 0, parsed: true };
  const asks = probedBrowserGlobals(source).length > 0;
  const writes = writtenBrowserGlobals(source).length > 0;
  if (!asks && !writes) return untouched;

  let ast: AstNode;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: /^\s*(import|export)\b/m.test(source) ? 'module' : 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
      allowHashBang: true,
    }) as unknown as AstNode;
  } catch {
    return { source, probes: 0, writes: 0, parsed: false };
  }

  const probeSites: Array<{ node: AstNode; name: string; scope: Scope }> = [];
  const writeSites: Array<{ at: AstNode; name: string }> = [];

  const declare = (scope: Scope, name: string): void => {
    if (isBrowserOnlyGlobal(name)) (scope.names ??= new Set()).add(name);
  };
  const declareAll = (scope: Scope, pattern: unknown): void => {
    const names: string[] = [];
    patternNames(pattern, names);
    for (const n of names) declare(scope, n);
  };
  const block = (parent: Scope): Scope => ({ parent, fn: parent.fn, names: null });
  const fnScope = (parent: Scope | null): Scope => {
    const s = { parent, fn: null as unknown as Scope, names: null } as Scope;
    s.fn = s;
    return s;
  };

  const children = (node: AstNode, scope: Scope): void => {
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const value = node[key];
      if (Array.isArray(value)) { for (const v of value) if (isNode(v)) visit(v, scope); }
      else if (isNode(value)) visit(value, scope);
    }
  };

  const visitFunction = (node: AstNode, outer: Scope): void => {
    const inner = fnScope(outer);
    // A function EXPRESSION's own name is bound inside it.
    if (node.type === 'FunctionExpression' && isNode(node.id)) declare(inner, node.id.name as string);
    for (const p of node.params as unknown[]) declareAll(inner, p);
    for (const p of node.params as unknown[]) if (isNode(p)) visit(p, inner);
    if (isNode(node.body)) visit(node.body, inner);
  };

  const receiver = (node: unknown): boolean =>
    isNode(node) && node.type === 'Identifier' && GLOBAL_RECEIVERS.has(node.name as string);
  const stringValue = (node: unknown): string | null => {
    if (!isNode(node)) return null;
    if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node.type === 'TemplateLiteral' && (node.expressions as unknown[]).length === 0) {
      const q = (node.quasis as Array<{ value: { cooked?: string } }>)[0];
      return q?.value.cooked ?? null;
    }
    return null;
  };

  function visit(node: AstNode, scope: Scope): void {
    switch (node.type) {
      case 'FunctionDeclaration':
        if (isNode(node.id)) { declare(scope, node.id.name as string); declare(scope.fn, node.id.name as string); }
        visitFunction(node, scope);
        return;
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        visitFunction(node, scope);
        return;
      case 'ClassDeclaration':
      case 'ClassExpression': {
        if (node.type === 'ClassDeclaration' && isNode(node.id)) declare(scope, node.id.name as string);
        const inner = block(scope);
        if (isNode(node.id)) declare(inner, node.id.name as string);
        if (isNode(node.superClass)) visit(node.superClass, inner);
        if (isNode(node.body)) visit(node.body, inner);
        return;
      }
      case 'StaticBlock': {
        const inner = fnScope(scope);
        for (const st of node.body as unknown[]) if (isNode(st)) visit(st, inner);
        return;
      }
      case 'VariableDeclaration': {
        const target = node.kind === 'var' ? scope.fn : scope;
        for (const d of node.declarations as AstNode[]) declareAll(target, d.id);
        children(node, scope);
        return;
      }
      case 'ImportDeclaration':
        for (const sp of node.specifiers as AstNode[]) if (isNode(sp.local)) declare(scope.fn, sp.local.name as string);
        return;
      case 'BlockStatement':
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'SwitchStatement':
        children(node, block(scope));
        return;
      case 'CatchClause': {
        const inner = block(scope);
        declareAll(inner, node.param);
        children(node, inner);
        return;
      }
      case 'UnaryExpression': {
        const arg = node.argument;
        if (node.operator === 'typeof' && isNode(arg) && arg.type === 'Identifier' && isBrowserOnlyGlobal(arg.name as string)) {
          probeSites.push({ node, name: arg.name as string, scope });
          return;
        }
        break;
      }
      case 'AssignmentExpression': {
        const left = node.left;
        if (isNode(left) && left.type === 'MemberExpression' && receiver(left.object) && isNode(node.right)) {
          const name = left.computed
            ? stringValue(left.property)
            : (isNode(left.property) && left.property.type === 'Identifier' ? left.property.name as string : null);
          if (name !== null && isBrowserOnlyGlobal(name)) writeSites.push({ at: node.right, name });
        }
        break;
      }
      case 'CallExpression': {
        const callee = node.callee; const args = node.arguments as unknown[];
        if (isNode(callee) && callee.type === 'MemberExpression' && !callee.computed
          && isNode(callee.property) && callee.property.name === 'defineProperty'
          && args.length >= 2 && receiver(args[0])) {
          const name = stringValue(args[1]);
          if (name !== null && isBrowserOnlyGlobal(name)) writeSites.push({ at: args[1] as AstNode, name });
        }
        break;
      }
      default: break;
    }
    children(node, scope);
  }

  const root = fnScope(null);
  visit(ast, root);

  // Declarations hoist, so resolve only now that every one has been seen.
  const edits: Array<{ pos: number; del: number; text: string }> = [];
  let probes = 0;
  for (const site of probeSites) {
    let declared = false;
    for (let sc: Scope | null = site.scope; sc; sc = sc.parent) {
      if (sc.names?.has(site.name)) { declared = true; break; }
    }
    if (declared) continue;
    const n = site.name;
    edits.push({
      pos: site.node.start,
      del: site.node.end - site.node.start,
      text: `typeof(typeof ${DOM_ABSENT}=="function"&&${DOM_ABSENT}("${n}")?void 0:typeof ${n}=="undefined"?void 0:${n})`,
    });
    probes++;
  }
  for (const site of writeSites) {
    edits.push({ pos: site.at.start, del: 0, text: `(typeof ${DOM_DEFINED}=="function"&&${DOM_DEFINED}("${site.name}"),` });
    edits.push({ pos: site.at.end, del: 0, text: ')' });
  }
  if (edits.length === 0) return untouched;

  // Ascending by position; the sort is stable, and a replacement is keyed by
  // where it starts, so a `)` inserted where one ends is emitted after it.
  edits.sort((a, b) => a.pos - b.pos);
  let out = ''; let cursor = 0;
  for (const e of edits) {
    if (e.pos < cursor) continue; // inside a span already replaced: cannot happen for these shapes
    out += source.slice(cursor, e.pos) + e.text;
    cursor = e.pos + e.del;
  }
  out += source.slice(cursor);
  return { source: out, probes, writes: writeSites.length, parsed: true };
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

const UNREADABLE = Symbol('unreadable');

function readGlobal(g: object, name: string): unknown {
  // `localStorage` throws a SecurityError in an opaque-origin frame.
  try { return (g as Record<string, unknown>)[name]; } catch { return UNREADABLE; }
}

/**
 * One per runtime: prepares each module's source and answers, when a
 * rewritten `typeof N` runs, whether N is still only the runtime's.
 *
 * `start()` records what the global object holds once the runtime has
 * installed its stubs and before any guest code runs.
 */
export class DomScope {
  readonly builds: BrowserBuilds;
  private baseline: Map<string, unknown> | null = null;
  private readonly guestDefined = new Set<string>();

  constructor(read: (path: string) => string, private readonly globalObject: object = globalThis) {
    this.builds = new BrowserBuilds(read);
  }

  start(): void {
    const g = this.globalObject;
    const baseline = new Map<string, unknown>();
    for (const name of BROWSER_ONLY_GLOBALS) {
      if (name in g) baseline.set(name, readGlobal(g, name));
    }
    for (const name of Object.getOwnPropertyNames(g)) {
      if (FAMILY_RE.test(name)) baseline.set(name, readGlobal(g, name));
    }
    this.baseline = baseline;
  }

  /**
   * The source to evaluate for the module at `filename`. A browser build is
   * returned as it is. When the result differs from the input, the module
   * wrapper must provide DOM_ABSENT and DOM_DEFINED (see `absent`, `defined`).
   */
  prepare(filename: string, source: string): string {
    if (this.builds.has(filename)) return source;
    const scoped = scopeBrowserGlobals(source);
    if (!scoped.parsed) {
      // Could not look inside. Its questions keep the old answer; a write it
      // may contain is taken as made, so no other module is told "undefined"
      // about a name this one defines.
      for (const name of writtenBrowserGlobals(source)) this.guestDefined.add(name);
    }
    return scoped.source;
  }

  /** True while N is on the global object only because the runtime put it there. */
  absent = (name: string): boolean => {
    if (this.guestDefined.has(name)) return false;
    if (this.baseline === null) this.start();
    const baseline = this.baseline as Map<string, unknown>;
    // Not there when the runtime started: whatever `typeof` says is true.
    if (!baseline.has(name)) return false;
    const g = this.globalObject;
    if (!(name in g) || !Object.is(readGlobal(g, name), baseline.get(name))) {
      this.guestDefined.add(name);
      return false;
    }
    return true;
  };

  /** A write to N on the global object is about to run: N is the guest's from here on. */
  defined = (name: string): void => {
    this.guestDefined.add(name);
  };
}
