import { testGrowth, speciesProfiles, testFixture } from './fixtures';
import { testStructureCatalog } from './look';
import assert from 'node:assert/strict';
import { assertBeaconGeometry } from './worldgltf';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

import { checkWorldChunkByteBudget } from '../../src/audit/world/chunkPerf';
import { collectCivilAuditGates, createCivilPathQueries } from '../../src/audit/world/civilAudit';
import {
  distSegmentToPlacementBox,
  placementsOverlap,
  type PlacementBox,
} from '../../src/compiler/world/footprint';
import { hitsSettlementFootprint } from '../../src/compiler/world/walkability';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/terrain';
import { PROP_GAP_M } from '../../src/compiler/world/footprint';
import { resolveTreeAsset } from '../../src/compiler/world/flora';
import { TREE_SCALE_TIERS } from '../../src/compiler/world/contract';
import type { WorldProduct } from '../../src/compiler/world/contract';

import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/roadCore';
import { prepareDirectoryWorld } from './directoryworld';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { testTreePackage } from './trees';
import { compileWithStdLook } from './look';
import { isStreetTreeAsset } from '../../src/compiler/world/village/clearance';
import { villageTreeSpaceOf } from '../../src/compiler/world/village/dressing';
import { parseWorldSource } from '../../src/project/world';
import {
  collectGameplayAnchors,
  hitsGameplayAnchor,
} from '../../src/compiler/world/village/clearance';
import { streetTreeSiteViolation } from '../../src/compiler/world/village/dressing';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { getChunkBlockProps } from '../../src/export/targets/gltf/world/worldTreeIndex';

// Shared by the village tree units (villagetrees, villagetreesdensity).
export const villageTrees = (product: WorldProduct) =>
  product.settlements.flatMap((s) =>
    (s.village?.props ?? []).filter((p) => p.kind === 'tree').map((p) => ({ s, p })),
  );

export const assertSettlementTreeTiers = (product: WorldProduct): void => {
  for (const { s, p } of villageTrees(product)) {
    const species = resolveTreeAsset(testGrowth, p.asset);
    assert.ok(species, p.id);
    assert.equal(
      speciesProfiles[species]!.tier,
      s.theme?.tag === 'modern_urban' ? 'street' : 'courtyard',
      `${product.id} ${s.name} ${p.id}`,
    );
  }
};

export const densityGateOf = (
  product: WorldProduct,
): ReturnType<typeof collectCivilAuditGates>[number] =>
  collectCivilAuditGates(product, createCivilPathQueries(product)).find(
    (g) => g.id === 'village_tree_density',
  )!;

const glbJson = (bytes: Uint8Array): { materials?: { name?: string }[] } => {
  const buf = Buffer.from(bytes);
  return JSON.parse(buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)));
};

/**
 * #506 density gate and planted spaces for one settlement world, then the chunk GLB budget with
 * its village and street trees stamped.
 */
export const assertVillageTrees = (product: WorldProduct): void => {
  assertSettlementTreeTiers(product);
  const gate = densityGateOf(product);
  assert.equal(gate.passed, true, `${product.id} passes village_tree_density: ${gate.message}`);
  const trees = villageTrees(product);
  assert.ok(
    trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'plaza'),
    `${product.id} plants plaza trees`,
  );
  assert.ok(
    trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'alley'),
    `${product.id} plants alley trees`,
  );
  if (product.settlements.some((s) => s.theme?.tag !== 'modern_urban')) {
    assert.ok(
      trees.some(({ p }) => villageTreeSpaceOf(p.id) === 'yard'),
      `${product.id} plants yard trees`,
    );
  }
  const { size, chunkSize } = product.heightfield;
  const chunks = new Set(
    trees.map(({ p }) =>
      [p.position[0], p.position[2]].map((v) => Math.floor((v + size / 2) / chunkSize)).join(':'),
    ),
  );
  assert.ok(chunks.size > 0, `${product.id} plants village trees`);
  for (const key of chunks) {
    const [cx, cz] = key.split(':').map(Number) as [number, number];
    const chunk = buildWorldChunkArtifact(product, cx, cz);
    const label = `${product.id} ${chunk.glbPath}`;
    assert.ok(
      checkWorldChunkByteBudget({ chunkSize: 64, chunks: [chunk] }).gate.passed,
      `${label}: ${chunk.glbBytes.length}`,
    );
    const materials = glbJson(chunk.glbBytes).materials ?? [];
    assert.ok(
      materials.some((m) => m.name === 'world_leaf_block'),
      `${label} stamps leaves`,
    );
  }
};

const placedTreesOf = (product: WorldProduct) => [
  ...villageTrees(product).map(({ p }) => ({ id: p.id, asset: p.asset, position: p.position })),
  ...product.pois
    .filter((p) => resolveTreeAsset(testGrowth, p.asset) !== null)
    .map((p) => ({ id: `poi:${p.name}`, asset: p.asset, position: p.position })),
  ...product.scatters
    .filter((s) => resolveTreeAsset(testGrowth, s.asset) !== null)
    .map((s, idx) => ({
      id: `scatter:${s.scatterName}#${idx}`,
      asset: s.asset,
      position: s.position,
    })),
];

const placedLampsOf = (product: WorldProduct): readonly PlacementBox[] => {
  const [w, d] = testFixture('modern_streetlight').half;
  const lampBox = (
    position: readonly [number, number, number],
    facingDeg: number,
    scale = 1,
  ): PlacementBox => ({
    position,
    facingDeg,
    footprint: [w * 2 * scale, d * 2 * scale],
  });
  return [
    ...product.settlements
      .flatMap((s) => s.village?.props ?? [])
      .filter((p) => p.asset === 'modern_streetlight')
      .map((p) => lampBox(p.position, p.facingDeg, 1)),
    ...product.pois
      .filter((p) => p.asset === 'modern_streetlight')
      .map((p) => lampBox(p.position, p.facingDeg, p.scale)),
    ...product.scatters
      .filter((s) => s.asset === 'modern_streetlight')
      .map((s) => lampBox(s.position, (s.rotationY * 180) / Math.PI, s.scale)),
  ];
};

export const chunkOriginFor = (
  product: WorldProduct,
  x: number,
  z: number,
): readonly [number, number] => {
  const { size, chunkSize } = product.heightfield;
  const half = size * 0.5;
  const cx = Math.floor((x + half) / chunkSize);
  const cz = Math.floor((z + half) / chunkSize);
  return [-half + cx * chunkSize, -half + cz * chunkSize];
};

const assertStreetTreeStamp = (
  product: WorldProduct,
  id: string,
  asset: string,
  cx: number,
  cz: number,
): void => {
  const street = TREE_SCALE_TIERS.street;
  const hf = product.heightfield;
  const [bx, bz] = [Math.floor(cx), Math.floor(cz)];
  const expectedGroundY = sampleVoxelColumnElevation(
    hf.heights,
    hf.gridSize,
    hf.size,
    hf.chunkSize,
    cx,
    cz,
  );
  const [chunkOx, chunkOz] = chunkOriginFor(product, cx, cz);
  const stamped = getChunkBlockProps(product, chunkOx, chunkOz).find(
    (e) => e.asset === asset && Math.floor(e.x) === bx && Math.floor(e.z) === bz,
  );
  assert.ok(stamped?.tree, `${id} stamps a concrete block tree at (${bx}, ${bz})`);
  assert.equal(
    stamped.groundY,
    expectedGroundY,
    `${id} stamps at final ground column elevation ${expectedGroundY}`,
  );
  assert.equal(stamped.tree.yEmbed, 0);
  const { heightM, hierarchy } = stamped.tree.variant;
  assert.ok(heightM >= street.minHeightM && heightM <= street.maxHeightM);
  assert.ok(hierarchy && hierarchy.lobes.length > 0, `${id} carries hierarchy crown lobes`);
  for (const lobe of hierarchy.lobes) {
    assert.ok(
      lobe.center[1] - lobe.extent[1] >= street.minClearanceM,
      `${id} crown lobe clears ${street.minClearanceM}m`,
    );
  }
  if (hitsSettlementFootprint(cx, cz, street.maxSpreadM * 0.5, product.settlements)) {
    const [gx, gz] = [cx, cz].map((v) => Math.round((v + hf.size / 2) / hf.cellSize));
    assert.equal(
      hf.roadSurface[gz! * hf.gridSize + gx!],
      URBAN_ROAD_SURFACE_CODES.treeGrate,
      `${id} stands in a grate pit`,
    );
  }
};

const assertLaneClearance = (
  lanes: readonly Pick<WorldProduct['roads'][number], 'points' | 'width'>[],
  crown: PlacementBox,
  id: string,
): void => {
  for (const lane of lanes) {
    for (let k = 1; k < lane.points.length; k += 1) {
      const [a, b] = [lane.points[k - 1]!, lane.points[k]!];
      assert.ok(
        distSegmentToPlacementBox(crown, [a[0], a[2]], [b[0], b[2]]) >= lane.width / 2,
        `${id} clears carriageway`,
      );
    }
  }
};

/** Audits every street tree (village, POI, scatter) against all trees, lamps, lanes, facades and stamps. */
export const auditStreetCrowns = (product: WorldProduct): void => {
  assertSettlementTreeTiers(product);
  const street = TREE_SCALE_TIERS.street;
  const allTrees = placedTreesOf(product).map((t) => ({
    ...t,
    centre: [t.position[0], t.position[2]] as const,
    speciesId: resolveTreeAsset(testGrowth, t.asset)!,
  }));
  const streetTrees = allTrees.filter((t) => isStreetTreeAsset(testGrowth, t.asset));
  assert.ok(streetTrees.length > 0, `${product.id} plants street trees`);
  const lamps = placedLampsOf(product);
  const lanes = [
    ...product.roads.filter((r) => r.routeKind !== 'ferry'),
    ...product.settlements.flatMap((s) =>
      (s.village?.lanes ?? []).filter((l) => l.targetAlias === undefined),
    ),
  ];
  const buildings = product.settlements.flatMap((s) => s.placements);
  for (const t of streetTrees) {
    const [cx, cz] = t.centre;
    const crown: PlacementBox = {
      position: [cx, 0, cz],
      facingDeg: 0,
      footprint: [street.maxSpreadM, street.maxSpreadM],
    };
    assert.ok(
      buildings.every((b) => !placementsOverlap(crown, b)),
      `${t.id} clears facades`,
    );
    for (const other of allTrees) {
      if (other === t) continue;
      const [ox, oz] = other.centre;
      if (isStreetTreeAsset(testGrowth, other.asset)) {
        const otherCrown: PlacementBox = {
          position: [ox, 0, oz],
          facingDeg: 0,
          footprint: [street.maxSpreadM, street.maxSpreadM],
        };
        assert.ok(
          !placementsOverlap(crown, otherCrown),
          `${t.id} clears neighbouring street crown ${other.id}`,
        );
      } else {
        const minDist = (street.maxSpreadM + speciesProfiles[other.speciesId]!.maxSpreadM) * 0.5;
        assert.ok(
          Math.hypot(cx - ox, cz - oz) >= minDist - 1e-6,
          `${t.id} clears neighbouring ${other.asset} crown ${other.id}`,
        );
      }
    }
    assert.ok(
      lamps.every((lamp) => !placementsOverlap(crown, lamp)),
      `${t.id} clears lamp heads`,
    );
    assertLaneClearance(lanes, crown, t.id);
    assertStreetTreeStamp(product, t.id, t.asset, cx, cz);
  }
};

export const assertCrownCorners = (
  base: string,
  settlement: WorldProduct['settlements'][number],
): void => {
  const source = parseWorldSource(
    base.replace(
      '  scatter stray_street',
      '  poi corner { asset = urban_street_tree; at = (15.5, -0.5); }\n  scatter stray_street',
    ),
    'corner.ashfox',
  );
  const anchors = collectGameplayAnchors(source, {}, testGrowth);
  const original = settlement.placements[0]!;
  for (const [x, blocked] of [
    [17.25, true],
    [17.5, false],
  ] as const) {
    const building = {
      ...original,
      position: [x + 1, 0, 2.25] as const,
      footprint: [2, 2] as const,
      facingDeg: 0 as const,
    };
    assert.ok(Math.hypot(x - 15.5, 1.75) > 2);
    assert.equal(hitsGameplayAnchor(anchors, building), blocked);
    const result = streetTreeSiteViolation([15.5, -0.5], {
      growth: testGrowth,
      fixtures: {},
      settlements: [{ ...settlement, village: undefined, placements: [building] }],
      roads: [],
    });
    assert.equal(result, blocked ? 'building facade' : null);
  }
};

/** Fixed orchard/lamp POIs own their sites before generated street trees are placed. */
export const assertGeneratedStreetPoiClearance = (compile: (poi: string) => WorldProduct): void => {
  // The urban fixture plants tree_plaza_2 at (-7.5, 5.5). Three metres clears the
  // generic anchor and pit, but not the orchard crown or the scaled, rotated lamp.
  const orchard = 'poi fixed_orchard { asset = orchard_tree; at = (-4.5, 5.5); }';
  const lamp =
    'poi fixed_lamp { asset = modern_streetlight; at = (-4.5, 5); facing = 90; scale = 2; }';
  for (const poi of [orchard, lamp]) {
    const world = compile(poi);
    assert.equal(world.pois.length, 1);
    assert.ok(
      !villageTrees(world).some(({ p }) => p.position[0] === -7.5 && p.position[2] === 5.5),
      poi,
    );
    auditStreetCrowns(world);
  }
  // At the orchard boundary, and with the lamp turned away or at unit scale,
  // the same generated street tree must still fit and the entire world audit must pass.
  for (const poi of [
    orchard.replace('-4.5', '-2.5'),
    lamp.replace('facing = 90', 'facing = 0').replace('-4.5, 5', '-4, 5.5'),
    lamp.replace('scale = 2', 'scale = 1').replace('-4.5, 5', '-4, 5.5'),
  ]) {
    const world = compile(poi);
    assert.equal(world.pois.length, 1);
    assert.ok(!isStreetTreeAsset(testGrowth, world.pois[0]!.asset));
    assert.ok(
      villageTrees(world).some(
        ({ p }) => p.id === 'tree_plaza_2' && p.position[0] === -7.5 && p.position[2] === 5.5,
      ),
      'the adjacent generated street tree remains at its original site',
    );
    auditStreetCrowns(world);
  }
};

const beaconImport = 'import "../structures/beacon.ashfox" as quartz_path_beacon;';

const createBeaconWorld = () => {
  const tree = testTreePackage(['urban_street_tree']);
  const files = new Map(
    Array.from(tree.libs, ([spec, source]) => {
      const path = virtualLibraryLogicalPath(spec);
      return [path, { path, source }] as const;
    }),
  );
  for (const file of tree.files) files.set(file.path, file);
  const path = 'assets/structures/beacon.ashfox';
  files.set(path, {
    path,
    source: `ashfox 1
structure beacon {
  traits { tags = [prop]; }
  size = (1b, 5b, 2b);
  palette { stone = stone_bricks; }
  box { from = (0b, 0b, 0b); to = (0b, 4b, 0b); block = stone; }
  box { from = (0b, 4b, 1b); to = (0b, 4b, 1b); block = stone; }
}`,
  });
  const tavern = 'assets/structures/tavern.ashfox';
  files.set(tavern, {
    path: tavern,
    source: `ashfox 1
structure tavern {
  size = (8b, 8b, 8b);
  palette { stone = stone_bricks; }
  box { from = (0b, 0b, 0b); to = (7b, 0b, 7b); block = stone; }
}`,
  });
  return files;
};

const entry = 'assets/worlds/quartz.ashfox';

const compileBeacon = (
  files: ReturnType<typeof createBeaconWorld>,
  x: number,
  facing: number,
  scale = 1,
) => {
  files.set(entry, {
    path: entry,
    source: `ashfox 1
world quartz {
  import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;
  ${beaconImport}
  terrain { size = 64u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 24; elevation = 12; climate = temperate; }
  scatter trees { asset = urban_street_tree; biome = any; density = 0.4; min_spacing = 2; avoid = []; }
  scatter lights { asset = quartz_path_beacon; biome = any; density = 0.4; min_spacing = 2; avoid = []; }
  poi tree { asset = urban_street_tree; at = (0.5, 0.5); }
  poi beacon { asset = quartz_path_beacon; at = (${x}, ${scale > 1 ? 4 : 0.5}); facing = ${facing}; scale = ${scale}; }
}`,
  });
  return prepareDirectoryWorld(files, entry, []).world;
};

const assertBeaconScatter = (world: WorldProduct): void => {
  const gate = (scatters: WorldProduct['scatters']) =>
    evaluateWorldAudit({ ...world, scatters }).hardGates.find((g) => g.id === 'scatter_avoidance')!;
  const tree = world.scatters.find((s) => s.scatterName === 'trees');
  const beacon = world.scatters.find((s) => s.scatterName === 'lights');
  assert.ok(tree && beacon);
  assert.equal(gate(world.scatters).passed, true);
  // Cross a spatial bin boundary. Only the rotated elevated end overlaps the crown.
  const planted = { ...tree, position: [15.5, 12, 0.5] as const };
  const fixture = {
    ...beacon,
    position: [18.5, 12, 0.5] as const,
    scale: 1,
    rotationY: Math.PI / 2,
  };
  const overlap = gate([fixture, planted]);
  assert.equal(overlap.passed, false);
  assert.match(overlap.message, /inter-scatter street crown clearance/);
  assert.deepEqual([...overlap.targets].sort(), ['lights', 'trees']);
  assert.equal(gate([planted, { ...fixture, rotationY: 0 }]).passed, true);
};

export const assertCustomFixtureClearance = (base: string): void => {
  const files = createBeaconWorld();
  const edge = 0.5 + TREE_SCALE_TIERS.street.maxSpreadM / 2 + PROP_GAP_M + 1;
  assert.throws(() => compileBeacon(files, Math.floor(edge) - 0.5, 90), /lamp head/);
  const nearMiss = compileBeacon(files, Math.ceil(edge) + 0.5, 90);
  assert.equal(nearMiss.pois[1]?.asset, 'quartz_path_beacon');
  assertBeaconScatter(nearMiss);
  assertBeaconGeometry(compileBeacon(files, 11, 90, 1.5));
  assert.equal(compileBeacon(files, Math.floor(edge) + 0.5, 0).pois.length, 2);
  for (const facing of [90, 0]) {
    const unit = parseWorldSource(
      base.replace('  terrain {', `  ${beaconImport}\n  terrain {`).replace(
        '  scatter stray_street',
        `    poi beacon { asset = quartz_path_beacon; at = (${facing === 90 ? '-5.5, 5.5' : '-4.5, 5.5'}); facing = ${facing}; }
    scatter stray_street`,
      ),
    );
    const { structures, trees } = resolveWorldStructures(
      testStructureCatalog,
      unit,
      entry,
      (path) => files.get(path)?.source,
    );
    const world = compileWithStdLook(unit, { structures, trees, file: entry });
    assert.equal(
      villageTrees(world).some(({ p }) => p.position[0] === -7.5 && p.position[2] === 5.5),
      facing === 0,
    );
  }
};
