/**
 * Static map: test-file basename pattern → StackBlitz-comparable
 * category. Order here determines display order in the report.
 *
 * Each category has:
 *   key:        short slug used in JSON output and HTML anchors
 *   label:      display label in terminal + HTML
 *   sbSurface:  what part of the SB feature surface this maps to
 *   match:      RegExp[] tested against test-file basename
 *
 * Tests that no category matches land in the "Other" bucket so we
 * never silently drop coverage. New tests automatically count once
 * their basename appears in the run.
 */
export const categories = [
  {
    key: 'fs',
    label: 'Filesystem & VFS',
    sbSurface: 'fs / VFS / persistence',
    match: [
      /^filesystem\.test\.ts$/,
      /^fs-stream/,
      /^fs-watch/,
      /^kernel-write-stress\.test\.ts$/,
      /^path-trailing-slash\.test\.ts$/,
      /^stackblitz-parity-fs\.test\.ts$/,
    ],
  },
  {
    key: 'process',
    label: 'Process & Spawn',
    sbSurface: 'process / child_process / signals',
    match: [
      /^process\.test\.ts$/,
      /^process-stdout-write-cb\.test\.ts$/,
      /^stackblitz-parity-process\.test\.ts$/,
      /^child_process\.test\.ts$/,
      /^fork-ipc\.test\.ts$/,
      /^fork-http-keepalive\.test\.ts$/,
      /^signal-delivery\.test\.ts$/,
      /^spawn-lifecycle\.test\.ts$/,
      /^worker-manager\.test\.ts$/,
      /^worker-threads-filename\.test\.ts$/,
      /^shell-/,
      /^repl\.test\.ts$/,
    ],
  },
  {
    key: 'builtins',
    label: 'Node Built-ins',
    sbSurface: 'node:* modules',
    match: [
      /^assert-module\.test\.ts$/,
      /^buffer\.test\.ts$/,
      /^crypto/,
      /^console-time\.test\.ts$/,
      /^dgram\.test\.ts$/,
      /^events\.test\.ts$/,
      /^events-emitter-contract\.test\.ts$/,
      /^http\.test\.ts$/,
      /^http-clientrequest-defensive\.test\.ts$/,
      /^http-response-defensive\.test\.ts$/,
      /^net\.test\.ts$/,
      /^net-socket-stubs\.test\.ts$/,
      /^readline\.test\.ts$/,
      /^stream\.test\.ts$/,
      /^stream-readable-subclass\.test\.ts$/,
      /^stream-subclass-hooks\.test\.ts$/,
      /^string-decoder-streaming\.test\.ts$/,
      /^timer-unref\.test\.ts$/,
      /^url-parse-legacy\.test\.ts$/,
      /^util\.test\.ts$/,
      /^util-inspect-deep\.test\.ts$/,
      /^vm-context\.test\.ts$/,
      /^zlib\.test\.ts$/,
      /^async-local-storage\.test\.ts$/,
      /^sab-availability\.test\.ts$/,
      /^stackblitz-parity-builtins\.test\.ts$/,
    ],
  },
  {
    key: 'esm',
    label: 'ESM / CJS interop & loader',
    sbSurface: 'module loader',
    match: [
      /^esm-/,
      /^module-/,
      /^node-runtime-redecl-scope\.test\.ts$/,
      /^redecl-destructure\.test\.ts$/,
      /^phase0-buffer-tostring\.test\.ts$/,
      /^phase2-interop\.test\.ts$/,
      /^require-resolve-paths\.test\.ts$/,
      /^runtime-host\.test\.ts$/,
      /^guest-runtime\.test\.ts$/,
    ],
  },
  {
    key: 'npm',
    label: 'npm install & package resolution',
    sbSurface: 'package manager + resolver',
    match: [
      /^npm-install\.test\.ts$/,
      /^npm-cli-commands\.test\.ts$/,
      /^package-manager-install\.test\.ts$/,
      /^bin-shim-resolution\.test\.ts$/,
      /^native-module-stubs\.test\.ts$/,
      /^native-stubs\.test\.ts$/,
      /^phase8-polyfill-matrix\.test\.ts$/,
    ],
  },
  {
    key: 'topn',
    label: 'Top-N npm matrix (strict)',
    sbSurface: 'npm compat',
    match: [
      /^top-n-matrix\.test\.ts$/,
      /^top-n-matrix-framework-union\.test\.ts$/,
      /^guest-runs-lodash\.test\.ts$/,
    ],
  },
  {
    key: 'longtail',
    label: 'Long-tail npm matrix (lenient)',
    sbSurface: 'npm compat',
    match: [
      /^npm-long-tail\.test\.ts$/,
    ],
  },
  {
    key: 'mega',
    label: 'Mega-matrix (12k, sharded)',
    sbSurface: 'npm compat at scale',
    match: [
      /^npm-mega-matrix\.test\.ts$/,
    ],
    note: 'Opt-in via WC_MEGA_MATRIX=1 (default skip — multi-hour run).',
  },
  {
    key: 'sbissues',
    label: 'Per-SB-issue matrix (1:1)',
    sbSurface: 'open SB GitHub issues',
    match: [
      /^sb-issues-coverage\.test\.ts$/,
      /^sb-issues-per-issue\.test\.ts$/,
    ],
  },
  {
    key: 'frameworks',
    label: 'Framework dev-servers (sequential)',
    sbSurface: 'dev-server boots',
    match: [
      /^e2e-framework-boot\.test\.ts$/,
      /^e2e-template-run\.test\.ts$/,
      /^framework-matrix\.test\.ts$/,
    ],
    note: 'Opt-in via WC_FRAMEWORK_BOOT=1 (per-framework npm install is slow).',
  },
  {
    key: 'browser-boot',
    label: 'Real-Chromium / Firefox browser-boot',
    sbSurface: 'in-browser dev-server',
    match: [
      /^browser-boot\.test\.ts$/,
      /^vite-browser-boot\.test\.ts$/,
      /^vite-hmr-browser-boot\.test\.ts$/,
      /^vite-hmr-firefox\.test\.ts$/,
      /^astro-browser-boot\.test\.ts$/,
      /^sveltekit-browser-boot\.test\.ts$/,
      /^remix-browser-boot\.test\.ts$/,
      /^qwik-browser-boot\.test\.ts$/,
      /^nuxt-browser-boot\.test\.ts$/,
      /^realapp-browser-boot\.test\.ts$/,
      /^redswan-browser-boot\.test\.ts$/,
      /^persistence-reload-browser\.test\.ts$/,
      /^integrated-production-app-browser\.test\.ts$/,
      /^shared-worker-browser\.test\.ts$/,
      /^iframe-host\.test\.ts$/,
    ],
    note: 'Opt-in via WC_RUN_BROWSER_BOOT=1 (Playwright Chromium / Firefox).',
  },
  {
    key: 'hmr',
    label: 'HMR end-to-end',
    sbSurface: 'HMR',
    match: [
      /^phase5-hmr-invalidation\.test\.ts$/,
      /^phase5-hmr-roundtrip\.test\.ts$/,
      /^hmr-in-container-observer\.test\.ts$/,
    ],
  },
  {
    key: 'ws',
    label: 'WebSockets & HTTP server',
    sbSurface: 'WS / HTTP',
    match: [
      /^ws-/,
      /^sw-bridge-ws-upgrade\.test\.ts$/,
    ],
  },
  {
    key: 'tls',
    label: 'TLS & DB via relay',
    sbSurface: 'TLS',
    match: [
      /^tls-/,
      /^pg-driver-via-relay\.test\.ts$/,
    ],
  },
  {
    key: 'persistence',
    label: 'Persistence (snapshot/restore)',
    sbSurface: 'persistent volumes',
    match: [
      /^persistence-roundtrip\.test\.ts$/,
    ],
  },
  {
    key: 'shared-worker',
    label: 'SharedWorker / multi-tab',
    sbSurface: 'SharedWorker',
    match: [
      /^shared-worker\.test\.ts$/,
      /^isolated-container\.test\.ts$/,
      /^isolation-rpc\.test\.ts$/,
    ],
  },
  {
    key: 'integrated',
    label: 'Integrated production-app scenarios',
    sbSurface: 'end-to-end cohesion',
    match: [
      /^integrated-production-app\.test\.ts$/,
      /^jimp-image-pipeline\.test\.ts$/,
      /^sqljs-/,
      /^integration\.test\.ts$/,
    ],
  },
  {
    key: 'sb-api',
    label: 'StackBlitz API parity',
    sbSurface: 'public API shape',
    match: [
      /^stackblitz-parity-api\.test\.ts$/,
      /^stackblitz-types-parity\.test\.ts$/,
      /^preview-url\.test\.ts$/,
    ],
  },
  {
    key: 'phase7',
    label: 'fs.watch fidelity (incl. symlinks)',
    sbSurface: 'fs.watch',
    match: [
      /^phase7-fs-fidelity\.test\.ts$/,
    ],
  },
  {
    key: 'quickjs',
    label: 'QuickJS runtime parity',
    sbSurface: '(Dyspel-specific runtime)',
    match: [
      /^quickjs-/,
    ],
  },
  {
    key: 'perf',
    label: 'Performance benchmarks',
    sbSurface: 'perf gates',
    match: [
      /^benchmark\.test\.ts$/,
    ],
  },
  {
    key: 'vite-host',
    label: 'Vite-in-container hosting',
    sbSurface: 'dev-server',
    match: [
      /^vite-in-wc-vanilla\.test\.ts$/,
    ],
  },
];

export function categorize(basename) {
  for (const cat of categories) {
    for (const r of cat.match) {
      if (r.test(basename)) return cat.key;
    }
  }
  return 'other';
}

export function getCategory(key) {
  return categories.find((c) => c.key === key);
}
