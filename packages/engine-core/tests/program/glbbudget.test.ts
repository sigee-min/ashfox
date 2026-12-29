import assert from 'node:assert/strict';
import { testStructureCatalog } from '../support/look';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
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

for (const roof of [true, false]) {
  const file = 'shell.ashfox';
  const source = `ashfox 1
structure shell {
 size = (9b, 5b, 7b);
 palette { wall = stone_bricks; ${roof ? 'eave = spruce_slab(type = bottom); step = oak_stairs(facing = north);' : ''} }
 ${
   roof
     ? `
 box { from = (1b, 0b, 1b); to = (7b, 2b, 5b); block = wall; }
 box { from = (0b, 3b, 6b); to = (8b, 3b, 6b); block = eave; }
 box { from = (0b, 3b, 5b); to = (8b, 3b, 5b); block = step; }
 box { from = (0b, 4b, 4b); to = (8b, 4b, 4b); block = step; }`
     : [0, 2, 4, 6, 8]
         .map((x) => `box { from = (${x}b, 0b, 0b); to = (${x}b, 1b, 0b); block = wall; }`)
         .join('\n')
 }
}`;
  const product = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    (_o, s) => s,
  );
  const bytes = buildStructureGlbBytes(product);
  const report = evaluateGlbPerformance(
    bytes,
    structurePerformanceBudget(product.grid.auditProfile),
  );
  assert.deepEqual(
    report.violations.map((v) => v.metric),
    roof ? [] : ['lod1Ratio'],
  );
  if (roof) assert.deepEqual(buildStructureGlbBytes(product), bytes);
  else assert.match(report.violations[0]!.message, /exterior shell.*target/);
}

console.log('glb budget gate tests ok');
