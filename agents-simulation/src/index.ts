/**
 * Programmatic entry — callers that want to embed the harness (CI, scheduled
 * job, another script) hit this; the CLI in `./cli.ts` is a thin wrapper.
 */
export type { RunConfig, Outcome, Persona, Scenario, PackageShape, ScenarioId, PersonaId, Category } from './types.ts';
export { PERSONAS, getPersona } from './catalog/personas.ts';
export { SHAPES } from './catalog/shapes.ts';
export { SCENARIOS, ALL_SCENARIO_IDS } from './scenarios/index.ts';
export { loadManifest, findFixturesRoot, shapeFor } from './manifest.ts';
export { buildRunPlan } from './selectors.ts';
export { runAll } from './runner.ts';
export { buildJsonReport, writeJsonReport } from './report/json.ts';
export { buildHtml, writeHtmlReport } from './report/html.ts';
export { bootBanner, newStats, ingestOutcome, liveLine, finalReport } from './report/terminal.ts';
export { bootKernelModule, makeKernelEnv, HOST_PROCESS, HOST_CONSOLE } from './env.ts';
export type { KernelWasm, WorkerManagerLike } from './env.ts';
