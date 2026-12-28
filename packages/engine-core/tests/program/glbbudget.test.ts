import assert from 'node:assert/strict';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import {
  buildStructureGlbBytes,
  evaluateGlbPerformance,
  structurePerformanceBudget,
} from '../../src/index';
// The same GLB exceeds the prop budget but fits the structure budget.
const [hall] = sliceShowcaseWorkspaceCached({
  structures: ['kiln_hall'],
}).products;
assert.ok(hall && hall.kind === 'structure');
const heavy = buildStructureGlbBytes(hall.structure);
const [tram] = sliceShowcaseWorkspaceCached({ models: ['clockwork_tram'] }).products;
assert.ok(tram?.kind === 'model');
assert.equal(evaluateGlbPerformance(heavy, tram.budget).passed, false);
assert.equal(
  evaluateGlbPerformance(heavy, structurePerformanceBudget(hall.structure.grid.auditProfile))
    .passed,
  true,
);

console.log('glb budget gate tests ok');
