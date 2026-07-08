// Root vitest config.
//
// Its only job is to keep the default runner focused on the canonical
// tree: without the `.claude/**` exclusion, `npx vitest run <path>` at
// the repo root treats the path as a substring filter and discovers the
// duplicate test copies under `.claude/worktrees/**`, which race port
// allocations against each other and fail. The demo/example/agent trees
// are excluded because they are not part of the test suite.
//
// This config intentionally does NOT reshape `include` or inject
// environment variables based on how vitest was invoked. A previous
// version narrowed `include` to a single file under `-t <framework>`
// and force-set `WC_RUN_BROWSER_BOOT=1` for the bare `vitest run`
// invocation -- specifically so an orchestrator's `grep -E skipped`
// completion gate would pass. That made "green" a function of the
// invocation shape rather than of the tests actually passing. It is
// removed: skips now surface as skips, and the Playwright browser-boot
// suites are opt-in via an explicit `WC_RUN_BROWSER_BOOT=1` in the
// environment, the same as any other developer invocation.
export default {
  test: {
    include: [
      'packages/**/tests/**/*.test.ts',
      'compat-testing/**/*.test.ts',
      'react-test/**/*.test.ts',
    ],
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
  },
};
