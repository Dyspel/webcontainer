/**
 * `require.extensions`, which is `Module._extensions`: one table per runtime,
 * as in Node, mapping a file extension to the function that loads it.
 *
 * Loader hooks replace an entry and usually call the old one: pirates (and
 * so @babel/register, nyc, jiti's babel option), ts-node, esbuild-register,
 * and Next's `next.config.ts` loader, which reads `require.extensions['.js']`
 * the moment it is required. The runtime loads files itself (TypeScript,
 * ESM-to-CJS, package patches), so an entry left at its default means "the
 * runtime's own path", and only a replaced entry is called.
 */

export interface HookModule {
  exports: unknown;
  filename: string;
  _compile(content: string, filename: string): unknown;
}
export type ExtensionHook = (module: HookModule, filename: string) => void;

const defaults = new WeakSet<Function>();

/** True for an entry this file created, false for a guest's replacement. */
export function isDefaultExtensionHook(fn: unknown): boolean {
  return typeof fn === 'function' && defaults.has(fn);
}

export function createExtensionsTable(io: {
  readUtf8(filename: string): string;
}): Record<string, ExtensionHook> {
  // Node's table has no prototype, so `'toString' in require.extensions`
  // is false.
  const table = Object.create(null) as Record<string, ExtensionHook>;
  table['.js'] = function (module, filename) {
    module._compile(io.readUtf8(filename), filename);
  };
  table['.json'] = function (module, filename) {
    const content = io.readUtf8(filename);
    try {
      module.exports = JSON.parse(content.charCodeAt(0) === 0xfeff ? content.slice(1) : content);
    } catch (err) {
      (err as Error).message = `${filename}: ${(err as Error).message}`;
      throw err;
    }
  };
  table['.node'] = function (_module, filename) {
    const err = new Error(`Cannot load native addon ${filename}: .node files do not load here`) as Error & { code: string };
    err.code = 'ERR_DLOPEN_FAILED';
    throw err;
  };
  for (const key of Object.keys(table)) defaults.add(table[key]);
  return table;
}

/**
 * The guest's hook for `filename`, or null to load it the runtime's own way.
 *
 * Node takes the longest registered extension of the base name (`.test.js`
 * before `.js`, a leading dot not counting), else `.js`. The `.js` fallback
 * applies here only to files with no extension or `.js`/`.cjs`: TypeScript,
 * JSX and `.mjs` files that no hook claims keep the runtime's own loader,
 * which compiles them, where Node's would fail on them.
 */
export function guestHookFor(table: Record<string, ExtensionHook>, filename: string): ExtensionHook | null {
  const base = filename.slice(filename.lastIndexOf('/') + 1);
  let from = 0;
  let index: number;
  while ((index = base.indexOf('.', from)) !== -1) {
    from = index + 1;
    if (index === 0) continue;
    const hook = table[base.slice(index)];
    if (typeof hook === 'function') return isDefaultExtensionHook(hook) ? null : hook;
  }
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  if (ext !== '' && ext !== '.js' && ext !== '.cjs') return null;
  const js = table['.js'];
  return typeof js === 'function' && !isDefaultExtensionHook(js) ? js : null;
}
