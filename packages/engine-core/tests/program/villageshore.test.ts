import assert from 'node:assert/strict';
import type { VillageTerrainEnv, Xz } from '../../src/compiler/world/village/contract';
import { districtAt, type DistrictZoning } from '../../src/compiler/world/village/districts';
import { compileSettlementInfrastructure } from '../../src/compiler/world/village/infrastructure';
import { detectWaterShoreEdges } from '../../src/compiler/world/village/streetContext';
import { solveStreetGraph } from '../../src/compiler/world/village/streetGraph';
import { parseWorldSource } from '../../src/project/world';

const source = parseWorldSource(`ashfox 1
world shoreline_probe {
  terrain { size = 192u; chunk_size = 64u; seed = 1; sea_level = 0; }
  region plain { landform = continent; at = (0, 0); radius = 90; elevation = 12; climate = temperate; }
  settlement harbor { at = (0, 0); radius = 40; tier = town; }
}`);
const spec = source.settlements[0]!;
const center = spec.at;
const elevation = 12;
const plazaRadius = 8;
const regime = 'medieval_town';

const makeShoreTerrain = (axis: 0 | 1, sign: number, waterFrom = 24): VillageTerrainEnv => {
  const size = 192;
  const gridSize = size + 1;
  const cells = gridSize ** 2;
  const heights = Float32Array.from({ length: cells }, (_, i) => {
    const gridCoord = axis === 0 ? i % gridSize : Math.floor(i / gridSize);
    return sign * (gridCoord - size / 2) >= waterFrom ? -4 : elevation;
  });
  return {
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
  const point = (normal: number, tangent: number): Xz =>
    axis === 0 ? [sign * normal, tangent] : [tangent, sign * normal];
  const segment = (tangent: number) => [point(21, tangent - 3), point(21, tangent + 3)];
  const { graph } = solveStreetGraph(
    source,
    spec,
    env,
    'town',
    regime,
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
    regime,
    waterEdges: graph.waterEdgePoints,
  };
  assert.equal(districtAt(zoning, point(15, 0), 'avenue'), 'harbor_quay', orientation);
  assert.equal(districtAt(zoning, center, 'avenue'), 'civic_plaza', orientation);
  const { quays } = compileSettlementInfrastructure(
    env,
    center,
    elevation,
    false,
    regime,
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
