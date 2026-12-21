import assert from 'node:assert/strict';
import { sampleEdgeCadence } from '../../src/compiler/world/edgeCadence';
import { fullLandUse } from '../../src/compiler/world/landUseView';
import {
  checkScatterFieldConstraints,
  createWorldSpatialFieldView,
} from '../../src/compiler/world/spatialFields';
import { distPointToSeg } from '../../src/compiler/world/footprint';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { WorldInputError } from '../../src/project/world/contract';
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
  const boulder = 'asset = natural_boulder; biome = any; min_spacing = 2;';
  // Unknown exclude_mask tags and orphan inset fail at their source spans, even at zero demand.
  for (const [rule, token, want] of [
    [`${boulder} density = 1; exclude_mask = [clif]; avoid = [];`, 'clif', /exclude_mask/],
    [`${boulder} density = 1; exclude_mask = [cliff, clif]; avoid = [];`, 'clif', /exclude_mask/],
    [`${boulder} density = 0; exclude_mask = [clif]; avoid = [];`, 'clif', /exclude_mask/],
    [
      `${boulder} density = 1; inset = 1000; avoid = [];`,
      'inset = 1000;',
      /along = road.*along_edge/,
    ],
    [`${boulder} density = 0; inset = 0; avoid = [];`, 'inset = 0;', /along = road.*along_edge/],
  ] as const) {
    const src = mountainCampusSource({ roadExtra: 'contour_bias = 0.4;' }).replace(
      /scatter alpine_pines \{[^}]+\}/,
      `scatter s { ${rule} }`,
    );
    assert.throws(
      () => parseWorldSource(src, 's3_campus.ashfox'),
      (err: unknown) => {
        assert.ok(err instanceof WorldInputError);
        const { file, expected, span } = err.detail;
        assert.equal(file, 's3_campus.ashfox');
        assert.match(expected, want);
        assert.ok(span);
        assert.equal(src.slice(span.start.offset, span.end.offset), token);
        return true;
      },
      rule,
    );
  }
  assert.deepEqual(
    campus(`${boulder} density = 1; exclude_mask = [steep]; avoid = [];`).scatters,
    noCliff!.scatters,
  );
  assert.deepEqual(
    campus(`${boulder} density = 1; exclude_mask = [Cliff]; avoid = [];`).scatters,
    noCliff!.scatters,
  );
  assert.deepEqual(
    campus(
      'asset = village_lantern; biome = any; density = 1; min_spacing = 4; inset = 2; along_edge = (6, 6); avoid = [];',
    ).scatters,
    edgeNear!.scatters,
  );
  assert.deepEqual(
    campus(
      'asset = village_lantern; biome = any; inset = 2; along = road; spacing = 4; avoid = [];',
    ).scatters,
    campus(
      'asset = village_lantern; biome = any; along = road; spacing = 4; inset = 2; avoid = [];',
    ).scatters,
  );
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
  // Signed corridor distance matches the unpruned minimum across road orders and vertical guards.
  const mk = (id: string, width: number, c: readonly number[], routeKind?: 'ferry') => ({
    name: id,
    kind: 'road' as const,
    surface: 'asphalt' as const,
    width,
    maxSlopeLimit: 1,
    actualMaxSlope: 0,
    ...(routeKind ? { routeKind } : {}),
    points: c.flatMap((_, i) => (i % 3 ? [] : ([[c[i]!, c[i + 1]!, c[i + 2]!]] as const))),
  });
  const [narrow, wide, wideHigh, ptRoad, ferry] = [
    mk('n', 2, [-10, 0, 0, 10, 0, 0]),
    mk('w', 8, [0, 0, -10, 0, 0, 10]),
    mk('wh', 8, [0, 10, -10, 0, 10, 10]),
    mk('p', 6, [4, 0, 0]),
    mk('f', 20, [-10, 0, 0, 10, 0, 0], 'ferry'),
  ];
  const bandRule = { ...edgeNear!.source.scatters[0]!, corridorBand: [-5, -2] as const };
  const refDist = (rs: readonly (typeof narrow)[], wx: number, wz: number, qy: number) =>
    Math.min(
      ...rs
        .filter((r) => r.points.length && r.routeKind !== 'ferry')
        .flatMap((r) => {
          const hw = Math.max(0, r.width * 0.5);
          if (r.points.length === 1) {
            const [x, y, z] = r.points[0]!;
            return Math.abs(qy - y) < 3 ? [Math.hypot(wx - x, wz - z) - hw] : [];
          }
          return r.points.slice(1).flatMap((b, i) => {
            const a = r.points[i]!;
            const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
            const t = Math.max(
              0,
              Math.min(1, ((wx - a[0]) * vx + (wz - a[2]) * vz) / (vx * vx + vz * vz || 1)),
            );
            return Math.abs(qy - (a[1] + (b[1] - a[1]) * t)) < 3
              ? [distPointToSeg(wx, wz, a[0], a[2], b[0], b[2]) - hw]
              : [];
          });
        }),
    );
  for (const [roads, wx, wz, qy, want, reject] of [
    [[narrow, wide], 0, 0, 0, -4, null],
    [[wide, narrow], 0, 0, 0, -4, null],
    [[narrow, wide], 0, 1, 0, -4, null],
    [[narrow, wideHigh], 0, 0, 0, -1, 'corridor_band'],
    [[wideHigh, narrow], 0, 0, 0, -1, 'corridor_band'],
    [[ptRoad], 1, 0, 0, 0, 'corridor_band'],
    [[ferry], 0, 0, 0, Infinity, 'corridor_band'],
    [[], 0, 0, 0, Infinity, 'corridor_band'],
    [[narrow, wide], 20, 20, 0, Math.hypot(20, 10) - 4, 'corridor_band'],
  ] as const) {
    const view = createWorldSpatialFieldView({ heightfield: hf, roads });
    const d = refDist(roads, wx, wz, qy);
    const band = checkScatterFieldConstraints(view, bandRule, wx, wz, qy);
    assert.deepEqual([d, view.corridorDistM(wx, wz, qy), band], [want, d, reject]);
  }
  const mid = roadPts[roadPts.length >> 1]!;
  assert.equal(fv.clearanceAt(mid[0], mid[2], mid[1]).hardProtected, true);
  assert.equal(
    campus(
      'asset = natural_boulder; biome = any; density = 1; min_spacing = 1; corridor_band = (-5, -2); avoid = [];',
    ).scatters.length,
    0,
  );
  console.log('villagetreesdensity: fixture world village trees pass density and the GLB budget');
};
registerTest(run());
