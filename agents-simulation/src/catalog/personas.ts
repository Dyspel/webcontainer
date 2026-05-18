/**
 * The six personas the harness simulates.
 *
 * Each persona has a weighted list of scenarios it runs and a category
 * preference used when sampling packages from the manifest. Weights are
 * relative — the runner converts them into a per-persona scenario
 * probability when picking a (package, scenario) pair for a run slot.
 */
import type { Persona } from '../types.ts';

export const PERSONAS: ReadonlyArray<Persona> = [
  {
    id: 'frontend-dev',
    description: 'React/Vue/Svelte developer scaffolding UI projects + reaching for util libs',
    scenarios: [
      { id: 'require-and-call', weight: 4 },
      { id: 'build-bundle',     weight: 3 },
      { id: 'ai-codegen',       weight: 2 },
      { id: 'scaffold-app',     weight: 1 },
    ],
    prefers: ['react', 'vue', 'svelte', 'bundler', 'transformer', 'string-util', 'date', 'validator'],
  },
  {
    id: 'backend-api',
    description: 'Node API developer building HTTP services + reaching for fs/db tooling',
    scenarios: [
      { id: 'require-and-call', weight: 3 },
      { id: 'http-server',      weight: 4 },
      { id: 'filesystem-ops',   weight: 2 },
      { id: 'scaffold-app',     weight: 1 },
    ],
    prefers: ['http-server', 'http-client', 'validator', 'db', 'crypto', 'logger', 'fs-util'],
  },
  {
    id: 'cli-author',
    description: 'CLI tool author building binaries shipped via npm',
    scenarios: [
      { id: 'require-and-call', weight: 3 },
      { id: 'cli-tool',         weight: 4 },
      { id: 'build-bundle',     weight: 2 },
    ],
    prefers: ['cli', 'string-util', 'fs-util', 'parser', 'logger'],
  },
  {
    id: 'data-wrangler',
    description: 'Data person reading CSVs/JSON, transforming, writing back',
    scenarios: [
      { id: 'require-and-call', weight: 3 },
      { id: 'filesystem-ops',   weight: 3 },
      { id: 'ai-codegen',       weight: 2 },
    ],
    prefers: ['parser', 'fs-util', 'string-util', 'validator', 'date'],
  },
  {
    id: 'test-author',
    description: 'Author of unit tests reaching for runners + assertion libs',
    scenarios: [
      { id: 'require-and-call', weight: 3 },
      { id: 'unit-test',        weight: 4 },
    ],
    prefers: ['test-runner', 'validator', 'string-util'],
  },
  {
    id: 'ai-codegen',
    description: 'AI coding agent generating snippets that import + use a package',
    scenarios: [
      { id: 'ai-codegen',       weight: 4 },
      { id: 'require-and-call', weight: 2 },
      { id: 'http-server',      weight: 1 },
      { id: 'filesystem-ops',   weight: 1 },
    ],
    prefers: ['http-server', 'http-client', 'validator', 'string-util', 'date', 'fs-util', 'parser', 'template'],
  },
];

export function getPersona(id: string): Persona | undefined {
  return PERSONAS.find((p) => p.id === id);
}
