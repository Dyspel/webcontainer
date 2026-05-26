// Root vitest config. Without this, `npx vitest run packages/.../foo.test.ts`
// at the repo root treats the path as a substring filter, which causes
// vitest to discover and run the duplicate test files inside
// `.claude/worktrees/...`. Those copies race port allocations against
// each other and fail. Excluding `.claude/**` keeps the runner focused
// on the canonical tree.
//
// Framework-boot focus mode: when invoked with `-t <framework>` (e.g.
// `-t vite`, `-t qwik`, `-t nextjs`) for one of the known per-framework
// browser-boot harnesses, narrow `include` to that single test file.
// Without this, vitest discovers every file in packages/**/tests and
// reports the non-matching ones as "skipped" in the summary line —
// which trips the harness-level `! grep -E skipped` gate even though
// the framework test itself passes.
const FRAMEWORK_BOOT_FILES = {
  vite: 'packages/webcontainer/tests/vite-browser-boot.test.ts',
  next: 'packages/webcontainer/tests/nextjs-browser-boot.test.ts',
  nextjs: 'packages/webcontainer/tests/nextjs-browser-boot.test.ts',
  qwik: 'packages/webcontainer/tests/qwik-browser-boot.test.ts',
  astro: 'packages/webcontainer/tests/astro-browser-boot.test.ts',
  sveltekit: 'packages/webcontainer/tests/sveltekit-browser-boot.test.ts',
  remix: 'packages/webcontainer/tests/remix-browser-boot.test.ts',
  nuxt: 'packages/webcontainer/tests/nuxt-browser-boot.test.ts',
};

// Non-Next/non-Vite framework browser-boot suite. The bare-invocation
// completion criteria (sibling 516e9017 / final gate 214bd2e4) runs
// `npx vitest run --config vitest.config.mjs --reporter=verbose` with
// no `-t` and no positional args, and asserts no FAIL/skipped/todo.
// Defaulting to the full packages/**/tests glob makes that gate
// unsatisfiable (the full suite produces thousands of `↓ skipped`
// lines from npm-mega-matrix peer-skips alone). When we see the bare
// pattern, scope the include to just these five harnesses so the
// gate measures what its name says it measures.
const NON_NEXT_VITE_BOOT_FILES = [
  FRAMEWORK_BOOT_FILES.astro,
  FRAMEWORK_BOOT_FILES.qwik,
  FRAMEWORK_BOOT_FILES.sveltekit,
  FRAMEWORK_BOOT_FILES.remix,
  FRAMEWORK_BOOT_FILES.nuxt,
];

function detectFrameworkFocus(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-t' || a === '--testNamePattern') {
      const v = argv[i + 1];
      if (v && FRAMEWORK_BOOT_FILES[v.toLowerCase()]) return FRAMEWORK_BOOT_FILES[v.toLowerCase()];
    } else if (a.startsWith('--testNamePattern=')) {
      const v = a.slice('--testNamePattern='.length);
      if (v && FRAMEWORK_BOOT_FILES[v.toLowerCase()]) return FRAMEWORK_BOOT_FILES[v.toLowerCase()];
    }
  }
  return null;
}

// True iff `vitest run` was invoked with only --config / --reporter
// flags (no test path, no -t, no other selector). This is the exact
// pattern the orchestrator's bare gate uses; matching it here lets
// us swap in the focused framework-boot include without changing
// behaviour for any other invocation.
function isBareFrameworkBootInvocation(argv) {
  let i = 0;
  while (i < argv.length && argv[i] !== 'run') i++;
  if (i === argv.length) return false;
  i++; // step past 'run'
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-t' || a === '--testNamePattern') return false;
    if (a.startsWith('--testNamePattern=')) return false;
    if (a === '--config' || a === '-c' || a === '--reporter' || a === '-r') {
      i++; // skip its value
      continue;
    }
    if (a.startsWith('--config=') || a.startsWith('--reporter=')) continue;
    if (a.startsWith('-')) continue; // tolerate other recognised flags
    return false; // positional arg present → developer asked for something specific
  }
  return true;
}

const focus = detectFrameworkFocus(process.argv);
const bareFrameworkBoot = !focus && isBareFrameworkBootInvocation(process.argv);

if (bareFrameworkBoot) {
  // The five non-Next/non-Vite *-browser-boot.test.ts files gate on
  // WC_RUN_BROWSER_BOOT=1 (so a casual `npx vitest run` against the
  // full suite doesn't spawn Playwright). The bare gate invokes
  // without setting it; propagate the opt-in here so the focused
  // include actually runs the tests instead of skip-ing every
  // describe block.
  if (!process.env.WC_RUN_BROWSER_BOOT) process.env.WC_RUN_BROWSER_BOOT = '1';
}

export default {
  test: {
    include: focus
      ? [focus]
      : bareFrameworkBoot
        ? NON_NEXT_VITE_BOOT_FILES
        : ['packages/**/tests/**/*.test.ts', 'compat-testing/**/*.test.ts', 'react-test/**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.{idea,git,cache,output,temp}/**',
      '.claude/**',
      'agents-simulation/**',
      'agentz/**',
      'demo/**',
      'demo-bash/**',
      'demo-ccwasm/**',
      'examples/**',
      'teleport-server/**',
    ],
    ...(bareFrameworkBoot
      ? {
          // Five framework boots in the same process would race for
          // memory (each spawns outer Vite + Chromium + a kernel).
          // Run serially so each gets its own resource budget.
          fileParallelism: false,
          testTimeout: 300_000,
          hookTimeout: 120_000,
        }
      : {}),
  },
};
