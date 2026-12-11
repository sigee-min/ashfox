import assert from 'node:assert/strict';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import {
  gridCellIndex,
  sampleBaseHeight,
  type PlannedVillage,
  type StreetNode,
  type VillageTerrainEnv,
} from '../../src/compiler/world/village/contract';
import { planVillageLayout } from '../../src/compiler/world/village/plan';
import { plazaGradeWeight } from '../../src/compiler/world/village/plazaGrade';
import { applyVillageTerraces } from '../../src/compiler/world/village/terrace';
import { parseWorldSource } from '../../src/project/world';
import type { WorldVillagePlan } from '../../src/project/world/contract';

const STRUCTURES: WorldStructureCatalog = new Map([
  ['cottage', { id: 'cottage', size: [8, 8, 8] }],
]);

const buildSlopedEnv = (): VillageTerrainEnv => {
  const gridSize = 129;
  const size = 128;
  const cellSize = 1;
  const cells = gridSize * gridSize;
  const heights = new Float32Array(cells);
  const baseHeights = new Float32Array(cells);
  for (let gz = 0; gz < gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = 0; gx < gridSize; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      // Gentle linear ramp across both axes so natural terrain departs cleanly from plaza level.
      const h = Math.round(18 + wx * 0.25 + wz * 0.15);
      const idx = gz * gridSize + gx;
      heights[idx] = h;
      baseHeights[idx] = h;
    }
  }
  return {
    gridSize,
    size,
    cellSize,
    seaLevel: 0,
    heights,
    baseHeights,
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
  };
};

const planSettlement = (opts: {
  readonly plan: WorldVillagePlan;
  readonly radius: number;
  readonly elevation?: number;
}): {
  readonly planned: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly source: ReturnType<typeof parseWorldSource>;
} => {
  const flatten =
    opts.elevation !== undefined
      ? `flatten { elevation = ${opts.elevation}; blend = 6; }`
      : 'flatten { blend = 6; }';
  const source = parseWorldSource(
    `ashfox 1
world grade_probe {
  import "../structures/cottage.ashfox" as cottage;
  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -12; hydrology { rivers = 0; lakes = false; } }
  region slope { landform = continent; at = (0, 0); radius = 60; elevation = 24; climate = temperate; blend = 10; }
  settlement town {
    at = (0, 0);
    radius = ${opts.radius};
    ${flatten}
    plan = ${opts.plan};
    center = well;
    dressing = low;
    infill = true;
    buildings { cottage as c1 {} }
  }
}`,
    'grade_probe.ashfox',
  );
  const env = buildSlopedEnv();
  const planned = planVillageLayout(
    source,
    source.settlements[0]!,
    env,
    STRUCTURES,
    'low',
    'grade_probe.ashfox',
  );
  return { planned, env, source };
};

const distFromPlaza = (planned: PlannedVillage, node: StreetNode): number =>
  Math.hypot(node.pos[0] - planned.plazaCenter[0], node.pos[1] - planned.plazaCenter[1]);

const expectedGradedElevation = (
  planned: PlannedVillage,
  env: VillageTerrainEnv,
  node: StreetNode,
): number => {
  const w = plazaGradeWeight(planned, node.pos);
  const natural = sampleBaseHeight(env, node.pos[0], node.pos[1]);
  return Math.round(natural * (1 - w) + planned.plazaElevation * w);
};

const coreSamplePoint = (planned: PlannedVillage): readonly [number, number] => [
  planned.plazaCenter[0] + Math.min(10, Math.floor(planned.radius * 0.55)),
  planned.plazaCenter[1],
];

const isPrimaryTerminal = (node: StreetNode): boolean =>
  node.kind === 'junction' &&
  (node.id.startsWith('arm_') || node.id.startsWith('alley_')) &&
  node.id.endsWith('_end');

const assertExplicitPioneerParity = (plan: WorldVillagePlan, radius: number): void => {
  const { planned, env, source } = planSettlement({ plan, radius, elevation: 30 });
  assert.equal(planned.explicitElevation, 30);
  assert.equal(planned.plazaElevation, 30);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 8,
  );
  assert.ok(junctions.length > 0, `expected ${plan} junctions beyond non-pioneer outer radius`);
  let verifiedPioneerShift = false;
  for (const node of junctions) {
    const w = plazaGradeWeight(planned, node.pos);
    assert.ok(w > 0, `expected positive pioneer weight at ${node.id}`);
    const nonPioneerW = plazaGradeWeight({ ...planned, explicitElevation: undefined }, node.pos);
    assert.equal(nonPioneerW, 0, `expected non-pioneer weight to be 0 at ${node.id}`);
    const expected = expectedGradedElevation(planned, env, node);
    const natural = Math.round(sampleBaseHeight(env, node.pos[0], node.pos[1]));
    if (expected !== natural) verifiedPioneerShift = true;
    assert.equal(node.elevation, expected, `junction ${node.id} must match pioneer grade weight`);
  }
  assert.ok(verifiedPioneerShift, `expected explicit elevation to shift ${plan} junction levels`);
  const padFree: PlannedVillage = {
    ...planned,
    entries: [],
    farmPlots: [],
    streetGraph: { ...planned.streetGraph, edges: [], gates: [] },
  };
  applyVillageTerraces(padFree, env, source);
  const [wx, wz] = coreSamplePoint(padFree);
  assert.equal(plazaGradeWeight(padFree, [wx, wz]), 1);
  assert.equal(plazaGradeWeight({ ...padFree, explicitElevation: undefined }, [wx, wz]), 0);
  assert.equal(
    env.heights[gridCellIndex(env, wx, wz)],
    30,
    `terraced ${plan} core cell must match planning-stage explicit elevation`,
  );
};

// 1. Small expanded settlement (radius < 28) and hillside settlement with explicit elevation.
assertExplicitPioneerParity('crossroads', 22);
assertExplicitPioneerParity('hillside', 32);

// 2. Non-explicit controls (small and hillside) keep natural non-pioneer grade profiles unchanged.
for (const cfg of [
  { plan: 'crossroads' as const, radius: 22 },
  { plan: 'crossroads' as const, radius: 27.5 },
  { plan: 'hillside' as const, radius: 32 },
]) {
  const { planned, env } = planSettlement(cfg);
  assert.equal(planned.explicitElevation, undefined);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 10,
  );
  assert.ok(junctions.length > 0, `expected non-explicit ${cfg.plan} junctions beyond outer`);
  let departedFromPlaza = false;
  for (const node of junctions) {
    assert.equal(plazaGradeWeight({ ...planned, radius: cfg.radius }, node.pos), 0);
    const natural = Math.round(sampleBaseHeight(env, node.pos[0], node.pos[1]));
    if (natural !== planned.plazaElevation) departedFromPlaza = true;
    assert.equal(
      node.elevation,
      natural,
      `non-explicit ${cfg.plan} at radius ${cfg.radius}: ${node.id} must follow natural terrain`,
    );
  }
  assert.ok(departedFromPlaza, `expected sloped terrain to depart from plaza for ${cfg.plan}`);
}

// 3. Large non-hillside non-explicit settlement keeps its pioneer grade profile.
{
  const { planned, env } = planSettlement({ plan: 'crossroads', radius: 32 });
  assert.equal(planned.explicitElevation, undefined);
  const junctions = planned.streetGraph.nodes.filter(
    (n) => isPrimaryTerminal(n) && distFromPlaza(planned, n) > 9,
  );
  assert.ok(junctions.length > 0, 'expected large non-hillside junctions beyond non-pioneer outer');
  for (const node of junctions) {
    assert.ok(plazaGradeWeight(planned, node.pos) > 0);
    const expected = expectedGradedElevation(planned, env, node);
    assert.ok(
      Math.abs(node.elevation - expected) <= 1,
      `large non-hillside junction ${node.id}: got ${node.elevation}, expected ~${expected}`,
    );
  }
}
