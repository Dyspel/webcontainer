/**
 * Scenario registry. Adding a new scenario:
 *   1. Drop the file in this directory.
 *   2. Import + register here.
 *   3. Add its ID to the ScenarioId union in `../types.ts`.
 *   4. Reference it from at least one persona in `../catalog/personas.ts`.
 */
import type { Scenario, ScenarioId } from '../types.ts';

import { requireAndCall } from './require-and-call.ts';
import { httpServer }     from './http-server.ts';
import { cliTool }        from './cli-tool.ts';
import { unitTest }       from './unit-test.ts';
import { buildBundle }    from './build-bundle.ts';
import { aiCodegen }      from './ai-codegen.ts';
import { scaffoldApp }    from './scaffold-app.ts';
import { filesystemOps }  from './filesystem-ops.ts';

export const SCENARIOS: ReadonlyMap<ScenarioId, Scenario> = new Map([
  ['require-and-call', requireAndCall],
  ['http-server',      httpServer],
  ['cli-tool',         cliTool],
  ['unit-test',        unitTest],
  ['build-bundle',     buildBundle],
  ['ai-codegen',       aiCodegen],
  ['scaffold-app',     scaffoldApp],
  ['filesystem-ops',   filesystemOps],
]);

export const ALL_SCENARIO_IDS: ReadonlyArray<ScenarioId> = Array.from(SCENARIOS.keys());
