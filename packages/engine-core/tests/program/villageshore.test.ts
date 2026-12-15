import { testBridgeProfiles } from '../support/look';
import assert from 'node:assert/strict';
import type { VillageTerrainEnv, Xz } from '../../src/compiler/world/village/contract';
import {
  districtAt,
  districtName,
  type DistrictZoning,
} from '../../src/compiler/world/village/districts';
import { compileSettlementInfrastructure } from '../../src/compiler/world/village/infrastructure';
import { detectWaterShoreEdges } from '../../src/compiler/world/village/streetContext';
import { solveStreetGraph } from '../../src/compiler/world/village/streetGraph';
import { applyPreHydrologySiteEnvelopes } from '../../src/compiler/world/hydroSite';
import { parseWorldSource, WorldInputError } from '../../src/project/world';

const site = (options: string) =>
  testBridgeProfiles.themes.resolve(
    parseWorldSource(`ashfox 1
world shoreline_probe {
  terrain { size = 192u; chunk_size = 64u; seed = 1; sea_level = 0; }
  region plain { landform = continent; at = (0, 0); radius = 90; elevation = 12; climate = temperate; }
  settlement harbor { at = (0, 0); radius = 40; tier = town; flatten { elevation = 9; } ${options} }
}`),
    'shoreline.ashfox',
  );
const source = site('');
const spec = source.settlements[0]!;
const center = spec.at;
const elevation = 12;
const plazaRadius = 8;
const theme = spec.theme!;

const makeShoreTerrain = (axis: 0 | 1, sign: number, waterFrom = 24): VillageTerrainEnv => {
  const size = 192;
  const gridSize = size + 1;
  const cells = gridSize ** 2;
  const heights = Float32Array.from({ length: cells }, (_, i) => {
    const gridCoord = axis === 0 ? i % gridSize : Math.floor(i / gridSize);
    return sign * (gridCoord - size / 2) >= waterFrom ? -4 : elevation;
  });
  return {
    chunkSize: 32,
    size,
    gridSize,
    cellSize: 1,
    seaLevel: 0,
    heights,
    baseHeights: heights,
    riverMask: new Float32Array(cells),
    waterLevel: new Float32Array(cells),
    lockedPads: new Uint8Array(cells),
    roadMask: new Float32Array(cells),
    roadSurface: new Uint8Array(cells),
  };
};

for (const [axis, sign, orientation] of [
  [0, 1, '+X'],
  [0, -1, '-X'],
  [1, 1, '+Z'],
  [1, -1, '-Z'],
] as const) {
  const env = makeShoreTerrain(axis, sign);
  const envelope = (options: string, waterFrom = 12) => {
    const { heights, gridSize, size, cellSize } = makeShoreTerrain(axis, sign, waterFrom);
    const locks = applyPreHydrologySiteEnvelopes(site(options), heights, gridSize, size, cellSize);
    return { heights, locks };
  };
  const named = 'districts = [(fishers, shoreline), civic_plaza];';
  const explicit = envelope('districts = [harbor_quay, civic_plaza];');
  assert.deepEqual(envelope(named), explicit);
  assert.deepEqual(envelope(''), explicit);
  const inland = 'districts = [civic_plaza];';
  const probe = 96 * 193 + 96 + sign * 12 * (axis === 0 ? 1 : 193);
  assert.equal(explicit.heights[probe], -4);
  assert.equal(envelope(inland).heights[probe], 9);
  // A coast in the street scan margin must not shrink an inland building pad.
  assert.deepEqual(envelope('', 48), envelope(inland, 48));
  assert.deepEqual(envelope('', 100), envelope(inland, 100));
  assert.deepEqual(envelope('plan = grid;'), envelope(inland));
  assert.deepEqual(envelope('infill = false;'), envelope(inland));
  assert.deepEqual(envelope(named + ' infill = false;'), explicit);

  const point = (normal: number, tangent: number): Xz =>
    axis === 0 ? [sign * normal, tangent] : [tangent, sign * normal];
  const segment = (tangent: number) => [point(21, tangent - 3), point(21, tangent + 3)];
  const { graph } = solveStreetGraph(
    source,
    spec,
    env,
    'town',
    theme,
    center,
    plazaRadius,
    [],
    [],
    elevation,
    () => elevation,
    [],
  );

  // A scan radius of 54 m reaches the dry line at 18 m from the center for tangents -48..48.
  // Compare the ordered list to catch missing, duplicate, reversed, or reordered segments.
  const expected = Array.from({ length: 17 }, (_, i) => segment(-48 + 6 * i));
  assert.deepEqual(graph.waterEdgePoints, expected, `${orientation} street graph shoreline`);

  const zoning: DistrictZoning = {
    env,
    center,
    plazaRadius,
    plazaElevation: elevation,
    radius: spec.radius,
    tier: 'town',
    plan: 'main_street',
    theme,
    waterEdges: graph.waterEdgePoints,
  };
  assert.equal(districtAt(zoning, point(15, 0), 'avenue'), 'shoreline', orientation);
  const custom = { ...zoning, allowed: site(named).settlements[0]!.village!.districts! };
  assert.equal(districtName(custom, districtAt(custom, point(15, 0), 'avenue')), 'fishers');
  assert.equal(districtName(zoning, 'shoreline'), 'harbor_quay');
  assert.equal(districtAt(zoning, center, 'avenue'), 'civic_plaza', orientation);
  const { quays } = compileSettlementInfrastructure(
    env,
    center,
    elevation,
    false,
    theme,
    graph,
    [],
  );
  assert.deepEqual(
    quays.map(({ start, end }) => [start, end]),
    expected.slice(0, 6),
    orientation,
  );

  // The larger radius finds 23 boundaries. The cap retains the first 18 in scan order.
  const capped = detectWaterShoreEdges(env, center, 58);
  assert.deepEqual(
    capped,
    Array.from({ length: 18 }, (_, i) => segment(-66 + 6 * i)),
    orientation,
  );

  // Include a boundary whose dry sample sits exactly on the scan circle and whose wet
  // sample sits outside it, even when the wet sample comes first in scan order.
  assert.deepEqual(
    detectWaterShoreEdges(makeShoreTerrain(axis, sign, 30), center, 10),
    [[point(27, -3), point(27, 3)]],
    orientation,
  );
}
for (const invalid of [
  'fishers',
  '(fishers, unknown)',
  '(fishers, shoreline, x)',
  '(fishers, shoreline), (fishers, civic_plaza)',
  '(harbor_quay, civic_plaza)',
]) {
  assert.throws(() => site(`districts = [${invalid}];`), WorldInputError);
}
