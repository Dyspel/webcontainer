/**
 * Load the shared npm-manifest.json and apply lightweight categorization
 * based on package-name patterns + the curated PackageShape catalog.
 *
 * This is the *only* source of packages — the same manifest the mega-matrix
 * uses, ~48 000 entries (the top-10k by download is a strict subset). Each
 * entry's `slug` matches a fixture directory under FIXTURES_ROOT, where the
 * actual node_modules tree has been pre-installed by scripts/rehydrate-top100.mjs.
 */
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Category, ManifestEntry, PackageShape, ShapeCatalog } from './types.ts';
import { SHAPES } from './catalog/shapes.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));

const MANIFEST_PATH = resolve(
  __dirname,
  '../../packages/webcontainer/tests/fixtures/npm-manifest.json',
);

const FIXTURE_ROOT_CANDIDATES = [
  process.env.WC_FIXTURES_ROOT,
  '/data5/top100-fixtures-fresh',
  '/mnt/data/top100-fixtures',
];

export function findFixturesRoot(): string | null {
  for (const c of FIXTURE_ROOT_CANDIDATES) {
    if (c && existsSync(c)) {
      try { if (statSync(c).isDirectory()) return c; } catch { /* skip */ }
    }
  }
  return null;
}

export function loadManifest(): ManifestEntry[] {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`npm-manifest.json not found at ${MANIFEST_PATH}`);
  }
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestEntry[];
}

/** Return the curated shape if known, else a guessed shape via name pattern. */
export function shapeFor(pkg: string): PackageShape | undefined {
  const curated = SHAPES.get(pkg);
  if (curated) return curated;
  const guess = guessCategory(pkg);
  if (guess === 'misc') return undefined;
  return { pkg, category: guess };
}

/** Heuristic categorization for packages with no curated shape. */
function guessCategory(pkg: string): Category {
  // Family patterns — cheap pattern match, intentionally lossy.
  if (/^(@types\/|@typescript-eslint\/)/.test(pkg)) return 'misc';
  if (/^@types\b/.test(pkg)) return 'misc';

  if (/^(@react-router\/|react-router|react-dom|@remix-run\/react)/.test(pkg)) return 'react';
  if (/^(@vue\/|vue-|pinia)/.test(pkg)) return 'vue';
  if (/^(@sveltejs\/|svelte-)/.test(pkg)) return 'svelte';

  if (/(express|koa|fastify|hapi|hono|restify|h3|polka)/i.test(pkg)) return 'http-server';
  if (/(axios|got|ky|undici|node-fetch|isomorphic-fetch|cross-fetch)/i.test(pkg)) return 'http-client';

  if (/(esbuild|rollup|webpack-cli|webpack-merge|parcel|vite|tsup|unbuild)/i.test(pkg)) return 'bundler';
  if (/(babel|swc|sucrase|typescript|@babel|jscodeshift)/i.test(pkg)) return 'transformer';

  if (/(zod|joi|yup|ajv|valibot|superstruct|arktype)/i.test(pkg)) return 'validator';

  if (/(fs-extra|fast-glob|globby|chokidar|graceful-fs|tmp-promise)/i.test(pkg)) return 'fs-util';
  if (/(lodash|ramda|change-case|kind-of|type-fest)/i.test(pkg)) return 'string-util';
  if (/(dayjs|date-fns|moment|luxon)/i.test(pkg)) return 'date';
  if (/(bcrypt|jsonwebtoken|crypto-js|argon2|jose|@noble\/|@scure\/)/i.test(pkg)) return 'crypto';

  if (/(^pg$|^pg-|mongodb|mongoose|mysql2?|sqlite3|better-sqlite3|knex|drizzle|prisma|kysely|sequelize)/i.test(pkg)) return 'db';
  if (/(vitest|jest|tape|mocha|tap|playwright|cypress)/i.test(pkg)) return 'test-runner';

  if (/(pino|winston|debug|log4js|bunyan|consola)/i.test(pkg)) return 'logger';
  if (/(commander|yargs|meow|oclif|cac|sade|caporal)/i.test(pkg)) return 'cli';
  if (/(handlebars|mustache|ejs|pug|nunjucks|liquidjs)/i.test(pkg)) return 'template';
  if (/(acorn|parse5|csv-parse|csv-parser|js-yaml|toml|xml2js|fast-xml-parser)/i.test(pkg)) return 'parser';

  return 'misc';
}

/** Total count of installed fixtures (rough corpus size). */
export function countInstalledFixtures(manifest: ManifestEntry[], root: string): number {
  let n = 0;
  for (const e of manifest) {
    if (existsSync(`${root}/${e.slug}/node_modules/${e.pkg}/package.json`)) n++;
  }
  return n;
}

export const __shapeCatalog: ShapeCatalog = SHAPES;
