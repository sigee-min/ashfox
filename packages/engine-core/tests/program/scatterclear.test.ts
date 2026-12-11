import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldScatterInstance } from '../../src/compiler/world/contract';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const rules = [
  'scatter street_west { asset = urban_street_tree; biome = any; density = 0.3; min_spacing = 2; avoid = []; }',
  'scatter street_east { asset = urban_street_tree; biome = any; density = 0.3; min_spacing = 2; avoid = []; }',
  'scatter orchard { asset = orchard_tree; biome = any; density = 0.3; min_spacing = 2; avoid = []; }',
  'scatter lamps { asset = modern_streetlight; biome = any; density = 0.3; min_spacing = 2; avoid = []; }',
];
const compile = (scatterRules: readonly string[]) =>
  compileTestWorld(
    parseWorldSource(
      `ashfox 1
world scatter_clearance {
  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;
  terrain { size = 128u; chunk_size = 64u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 0; }
  ${scatterRules.join('\n  ')}
}`,
      'scatter_clearance.ashfox',
    ),
  );
const product = compile(rules);
const reversed = compile([...rules].reverse());

const auditScatter = (scatters: readonly WorldScatterInstance[]) => {
  const report = evaluateWorldAudit({ ...product, scatters });
  const gate = report.hardGates.find(({ id }) => id === 'scatter_avoidance');
  assert.ok(gate);
  return { gate, violations: report.metrics.scatterViolations };
};

for (const generated of [product, reversed]) {
  assert.deepEqual([...new Set(generated.scatters.map(({ scatterName }) => scatterName))].sort(), [
    'lamps',
    'orchard',
    'street_east',
    'street_west',
  ]);
  assert.equal(auditScatter(generated.scatters).gate.passed, true, 'generated scatters clear');
}

const sampleAt = (scatterName: string, x: number, z: number): WorldScatterInstance => {
  const sample = product.scatters.find((inst) => inst.scatterName === scatterName);
  assert.ok(sample);
  return { ...sample, position: [x, 16, z] };
};

// All pairs cross a 16m bin boundary with no settlement, road or POI obstacle.
const street = sampleAt('street_west', 14.5, -0.5);
for (const name of ['street_east', 'orchard', 'lamps']) {
  const neighbour = sampleAt(name, 16.5, -0.5);
  assert.equal(auditScatter([street]).gate.passed, true, 'street tree clears itself');
  assert.equal(auditScatter([neighbour]).gate.passed, true, `${name} alone is clear`);
  assert.equal(
    auditScatter([street, sampleAt(name, 22.5, -0.5)]).gate.passed,
    true,
    `separated ${name} pair clears`,
  );

  const overlap = auditScatter([street, neighbour]);
  assert.equal(overlap.gate.passed, false, `${name} overlaps the street tree`);
  assert.equal(overlap.violations, 2);
  assert.deepEqual(overlap.gate.targets, [name, 'street_west'].sort());
  assert.match(overlap.gate.message, /inter-scatter street crown clearance/);
  assert.deepEqual(auditScatter([neighbour, street]), overlap, 'diagnostic is order independent');
}

// Two distinct instances from the same street-tree rule still collide, while a single instance never self-collides.
const sameRuleOverlap = auditScatter([street, sampleAt('street_west', 16.5, -0.5)]);
assert.equal(sameRuleOverlap.gate.passed, false, 'overlapping same-rule street trees fail');
assert.equal(sameRuleOverlap.violations, 2);
assert.deepEqual(sameRuleOverlap.gate.targets, ['street_west']);
assert.match(sameRuleOverlap.gate.message, /inter-scatter street crown clearance/);

console.log('scatterclear: inter-scatter street-tree clearance matches placement and audit');
