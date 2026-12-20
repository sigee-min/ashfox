import assert from 'node:assert/strict';
import { sampleEdgeCadence } from '../../src/compiler/world/edgeCadence';
import { fullLandUse } from '../../src/compiler/world/landUseView';
import { createWorldSpatialFieldView } from '../../src/compiler/world/spatialFields';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { registerTest } from '../support/pending';
import { district } from '../support/district';
import { CAMPUS_FILES, mountainCampusSource } from '../support/spatialCampus';
import { compileTestWorld } from '../support/world';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { assertVillageTrees } from '../support/villagetrees';

const campus = (rule: string) =>
  compileTestWorld(
    parseWorldSource(
      mountainCampusSource({ roadExtra: 'contour_bias = 0.4;' }).replace(
        /scatter alpine_pines \{[^}]+\}/,
        `scatter s { ${rule} }`,
      ),
      's3_campus.ashfox',
    ),
    CAMPUS_FILES,
  );

// Split from villagetrees.test.ts (#345, #506): density gate, planted spaces and chunk GLB
// budget in every remaining fixture world, plus S3 (#3290) spatial field scatter contracts.
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  for (const id of ['plaza_ring', 'crossroads', 'main_street']) {
    assertVillageTrees(district(id));
  }
  const rockRule =
    'asset = natural_boulder; biome = any; density = 1; min_spacing = 2; poisson_spacing = 7; corridor_band = (3, 18); coast_band = (0, 200); slope_range = (0, 0.95); elevation_range = (4, 60); exclude_mask = [settlement, road, cliff]; avoid = [];';
  const [rock, rockAgain, edgeNear, edgeFar, allRock, noCliff] = [
    rockRule,
    rockRule,
    'asset = village_lantern; biome = any; density = 1; min_spacing = 4; along_edge = (6, 6); inset = 2; avoid = [];',
    'asset = village_lantern; biome = any; density = 1; min_spacing = 4; along_edge = (10, 12); inset = 4; avoid = [];',
    'asset = natural_boulder; biome = any; density = 1; min_spacing = 2; avoid = [];',
    'asset = natural_boulder; biome = any; density = 1; min_spacing = 2; exclude_mask = [cliff]; avoid = [];',
  ].map(campus);
  // Field constraints, inset, and S1 hard clearance gate placement.
  for (const extra of [
    'coast_band = (-200, -1);',
    'slope_range = (1.9, 2);',
    'elevation_range = (-20, -10);',
    'along_edge = (0, 6);',
    'along_edge = (6, 6); inset = 30;',
  ]) {
    const out = campus(
      `asset = natural_boulder; biome = any; density = 1; min_spacing = 4; ${extra} avoid = [];`,
    );
    assert.equal(out.scatters.length, 0, extra);
  }
  assert.ok(noCliff!.scatters.length > 0 && noCliff!.scatters.length < allRock!.scatters.length);
  // Spatial constraints, poisson_spacing, exclude_mask, and S1 hard clearance hold on placed rocks.
  const hf = rock!.heightfield;
  const fv = createWorldSpatialFieldView({
    heightfield: hf,
    roads: rock!.roads,
    landUseAt: fullLandUse(rock!.landUse).sample,
  });
  assert.ok(rock!.scatters.length >= 2);
  rock!.scatters.forEach((a, i) => {
    const [x, y, z] = a.position;
    assert.ok(hf.roadMask[worldGridIndex(hf, x, z)]! < 0.85, 'zero paved intrusion');
    assert.ok(fv.corridorDistM(x, z, y) >= 3 && fv.corridorDistM(x, z, y) <= 18);
    assert.ok(fv.coastDistM(x, z) >= 0 && fv.coastDistM(x, z) <= 200);
    assert.ok(fv.slopeAt(x, z) <= 0.95 && fv.elevationAt(x, z) >= 4 && fv.elevationAt(x, z) <= 60);
    assert.ok(
      !fv.hasMaskTag('road', x, z, y) && !fv.hasMaskTag('settlement', x, z, y),
      'exclude_mask',
    );
    for (const b of rock!.scatters.slice(i + 1)) {
      assert.ok(Math.hypot(x - b.position[0], z - b.position[2]) >= 7 - 1e-3, 'poisson_spacing');
    }
  });
  // along_edge/inset cadence scales down and stays identical under reversed polyline order.
  assert.ok(edgeFar!.scatters.length > 0 && edgeFar!.scatters.length < edgeNear!.scatters.length);
  const roadPts = edgeNear!.roads[0]!.points;
  const cadence = { stepM: 6, offsetM: 6, insetM: 2, ownerId: 'r' };
  assert.deepEqual(
    sampleEdgeCadence([...roadPts].reverse(), cadence),
    sampleEdgeCadence(roadPts, cadence),
  );
  // Identical input compiles identically.
  assert.deepEqual(rockAgain!.scatters, rock!.scatters);
  console.log('villagetreesdensity: fixture world village trees pass density and the GLB budget');
};
registerTest(run());
