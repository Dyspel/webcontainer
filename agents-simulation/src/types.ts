/**
 * Core types for the agents-simulation harness.
 *
 * A simulation models a population of users (personas) interacting with the
 * webcontainer runtime through realistic scenarios. The data flow is:
 *
 *   manifest entry → PackageShape  (per-pkg canonical-usage hint)
 *   persona        → ScenarioId[]  (weighted scenarios that persona runs)
 *   scenario       → ScenarioPlan  (files, spawn command, assertion)
 *   runner         → Outcome       (pass/fail/skip + duration + diagnostics)
 *
 * The shape of a PackageShape is intentionally minimal — for packages with no
 * curated shape we fall back to a generic CommonJS/ESM require probe.
 */

/** A row in tests/fixtures/npm-manifest.json. */
export interface ManifestEntry {
  slug: string;
  pkg: string;
}

/**
 * Coarse category buckets used by personas to pick relevant packages. Each
 * shape sets one; unknown packages get `'misc'` and are still usable by
 * scenarios that accept any package.
 */
export type Category =
  | 'http-server'      // express, koa, fastify, hono, restify
  | 'http-client'      // axios, got, node-fetch, undici, ky
  | 'react'            // react, react-dom, react-router, jsx libs
  | 'vue'              // vue, vuex, vue-router, pinia
  | 'svelte'           // svelte, sveltekit
  | 'bundler'          // esbuild, rollup, parcel, webpack
  | 'transformer'      // babel, swc, sucrase, typescript
  | 'validator'        // zod, joi, yup, ajv
  | 'fs-util'          // fs-extra, glob, chokidar, fast-glob
  | 'string-util'      // lodash, ramda, change-case, semver
  | 'date'             // dayjs, date-fns, moment, luxon
  | 'crypto'           // crypto-js, bcrypt, jsonwebtoken
  | 'db'               // pg, mongodb, mysql2, sqlite3
  | 'test-runner'      // vitest, jest, tape, mocha
  | 'logger'           // pino, winston, debug
  | 'cli'              // commander, yargs, meow, oclif
  | 'template'         // handlebars, mustache, ejs, pug
  | 'parser'           // acorn, parse5, csv-parse
  | 'misc';

/** Canonical-usage hint for a package, hand-curated for the most common ones. */
export interface PackageShape {
  pkg: string;
  category: Category;
  /** Tells scenarios which named export / api shape to assume. */
  api?: {
    /** e.g. for express → `app = require('express')()`. Default is identity. */
    instantiate?: 'call' | 'new' | 'identity';
    /** Methods that should exist on the result (after instantiate). */
    methods?: string[];
    /** A minimal snippet that exercises the package non-trivially. */
    sample?: string;
  };
  /** If true, package needs a DOM — skip in Node-only scenarios. */
  needsDom?: boolean;
  /** Optional bin name for cli-tool scenario (defaults to pkg basename). */
  bin?: string;
}

/** Map from package name → shape. Missing keys mean "unknown shape". */
export type ShapeCatalog = ReadonlyMap<string, PackageShape>;

export type PersonaId =
  | 'frontend-dev'
  | 'backend-api'
  | 'cli-author'
  | 'data-wrangler'
  | 'test-author'
  | 'ai-codegen';

export interface Persona {
  id: PersonaId;
  description: string;
  /** Scenarios this persona runs, weighted by how often they'd do this. */
  scenarios: ReadonlyArray<{ id: ScenarioId; weight: number }>;
  /** Category preference — when scoring candidate packages. */
  prefers: ReadonlyArray<Category>;
}

export type ScenarioId =
  | 'require-and-call'
  | 'http-server'
  | 'cli-tool'
  | 'unit-test'
  | 'build-bundle'
  | 'ai-codegen'
  | 'scaffold-app'
  | 'filesystem-ops';

/** The synthesized "project" the simulated user wrote. */
export interface ScenarioPlan {
  /** Virtual files under the cwd: { 'index.js': '...', 'lib/x.js': '...' }. */
  files: Record<string, string>;
  /** Command to spawn. cwd is set by the runner. */
  spawn: { command: string; args: string[]; env?: Record<string, string> };
  /** Assertion run against captured stdout/stderr/exit. Return true → pass. */
  assert: (out: SpawnOutput) => boolean | string; // string return = fail with reason
  /** Per-scenario timeout in ms. */
  timeoutMs?: number;
}

export interface SpawnOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
}

export interface Scenario {
  id: ScenarioId;
  description: string;
  /** Does this scenario know how to drive this package? */
  applicable(pkg: string, shape: PackageShape | undefined): boolean;
  /** Build the plan. May throw — runner catches and marks SKIP. */
  plan(pkg: string, shape: PackageShape | undefined): ScenarioPlan;
}

export interface Outcome {
  persona: PersonaId;
  scenario: ScenarioId;
  pkg: string;
  status: 'pass' | 'fail' | 'skip';
  reason?: string;
  durationMs: number;
  /** Captured tail of stdout/stderr for failure triage. */
  tail?: string;
}

export interface RunConfig {
  personas: ReadonlyArray<PersonaId>;
  scenarios: ReadonlyArray<ScenarioId>;
  /** Max packages sampled. Each persona picks from this pool by category fit. */
  packageBudget: number;
  /** Max concurrent kernel slots. */
  concurrency: number;
  /** WC_AGENTS_SHARD: "<i>/<n>" — 1-indexed. */
  shard: { i: number; n: number } | null;
  /** Fixtures root (defaults to /data5/top100-fixtures-fresh or /mnt/data/...). */
  fixturesRoot: string | null;
  /** Where to write JSON output (null = don't). */
  jsonOut: string | null;
  /** Where to write HTML output (null = don't). */
  htmlOut: string | null;
  /** Random seed for deterministic package sampling. */
  seed: number;
  /** Verbose per-test logging. */
  verbose: boolean;
}
