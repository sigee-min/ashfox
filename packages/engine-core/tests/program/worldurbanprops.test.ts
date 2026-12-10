import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import {
  placementCorners,
  placementsOverlap,
  type PlacementBox,
} from '../../src/compiler/world/footprint';
import { distToPolyline2d } from '../../src/compiler/world/landUse';
import {
  WORLD_PROP_CATALOG,
  isWorldPropAsset,
  propSpecOf,
  type WorldPropAsset,
} from '../../src/compiler/world/village/propCatalog';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from '../../src/compiler/world/village/regime';
import { createVillageWalk } from '../../src/compiler/world/village/walkGrid';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildProceduralPropBundle } from '../../src/export/targets/gltf/world/worldPropVoxels';
import { buildWorldPropGrid } from '../../src/export/targets/gltf/world/worldVillageProps';
import { parseWorldSource } from '../../src/project/world';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';

const MODERN_PHASE2_PROPS = [
  'traffic_signal',
  'bus_shelter',
  'vending_machine',
  'urban_trash_bin',
  'cafe_table_set',
  'utility_pole',
  'utility_wire',
  'shop_awning',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'ac_outdoor_unit',
  'alley_pipes',
  'alley_dumpster',
] as const satisfies readonly WorldPropAsset[];

const EMISSIVE_PHASE2_PROPS: readonly WorldPropAsset[] = [
  'vending_machine',
  'neon_sign_vertical',
  'neon_sign_horizontal',
];

const HANGING_PHASE2_PROPS: readonly WorldPropAsset[] = [
  'utility_wire',
  'shop_awning',
  'neon_sign_vertical',
  'neon_sign_horizontal',
];

const PROPS_WITH_GLOW_VOXELS: readonly WorldPropAsset[] = [
  'traffic_signal',
  'bus_shelter',
  'vending_machine',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'alley_pipes',
];

const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const CROSSWALK_CODES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
]);
const TRAVEL_LANE_CODES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

const MODERN_CITY_SRC = `ashfox 1
world urban_phase2_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  settlement downtown {
    at = (-48, 4);
    radius = 64;
    tier = metropolis;
    plan = grid;
    palette = concrete_glass;
    fortified = false;
    dressing = high;
    buildings {
      timber_house as metro_hall;
      timber_house as arcade_a;
      timber_house as arcade_b;
      timber_house as office_c;
      timber_house as shop_d;
    }
  }
  settlement midtown {
    at = (68, 14);
    radius = 44;
    tier = town;
    plan = grid;
    palette = modular_alloy;
    fortified = false;
    dressing = medium;
    buildings {
      timber_house as annex_a;
      timber_house as annex_b;
    }
  }
  road central_ave { from = downtown; to = midtown; width = 8; max_slope = 0.18; surface = asphalt; }
}`;

const ALL_PROPS_POI_SRC = `ashfox 1
world urban_prop_kit_probe {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 11; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 8; }
  ${MODERN_PHASE2_PROPS.map((asset, i) => {
    const col = i % 4;
    const row = Math.floor(i / 4);
    const x = -24 + col * 16;
    const z = -24 + row * 16;
    const facing = (i % 4) * 90;
    return `poi p_${i} { asset = ${asset}; at = (${x}, ${z}); facing = ${facing}; }`;
  }).join('\n  ')}
}`;

const validator = require('gltf-validator') as {
  validateBytes: (
    bytes: Uint8Array,
    options?: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ) => Promise<{
    issues: {
      numErrors: number;
      numWarnings: number;
      messages: { code: string; message: string }[];
    };
  }>;
};

type Bundle = ReturnType<typeof buildWorldGltfBundle>;

const validateGlbsClean = async (bundle: Bundle, label: string): Promise<void> => {
  const files = new Map(bundle.textures.map((t) => [t.path, t.bytes]));
  for (const chunk of bundle.chunks) {
    const report = await validator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri) => files.get(`chunks/${uri}`) ?? new Uint8Array(),
    });
    assert.equal(
      report.issues.numErrors,
      0,
      `${label} (${chunk.cx},${chunk.cz}) glTF errors: ${JSON.stringify(report.issues.messages)}`,
    );
    assert.equal(
      report.issues.numWarnings,
      0,
      `${label} (${chunk.cx},${chunk.cz}) glTF warnings: ${JSON.stringify(report.issues.messages)}`,
    );
  }
};

const run = async (): Promise<void> => {
  // 1. All 12 catalog entries, metadata, voxel grids, footprint bounds, and emissive accents.
  for (const asset of MODERN_PHASE2_PROPS) {
    assert.ok(isWorldPropAsset(asset), `${asset} registered in WORLD_PROP_CATALOG`);
    const spec = WORLD_PROP_CATALOG[asset];
    const gridA = buildWorldPropGrid(asset);
    const gridB = buildWorldPropGrid(asset);
    assert.equal(gridA.cells.size, gridB.cells.size, `${asset} deterministic voxel count`);
    assert.ok(gridA.cells.size > 0, `${asset} has non-empty voxel grid`);

    const bundle = buildProceduralPropBundle(asset);
    assert.ok(bundle.trunk.indices.length > 0, `${asset} compiles to non-empty mesh`);
    assert.equal(
      bundle.trunk.positions.length,
      bundle.trunk.normals.length,
      `${asset} positions/normals length match`,
    );
    const [halfX, halfZ] = spec.half;
    for (let i = 0; i < bundle.trunk.positions.length; i += 3) {
      const x = Math.abs(bundle.trunk.positions[i]!);
      const z = Math.abs(bundle.trunk.positions[i + 2]!);
      assert.ok(x <= halfX + 0.01, `${asset} x=${x.toFixed(3)} within halfX=${halfX}`);
      assert.ok(z <= halfZ + 0.01, `${asset} z=${z.toFixed(3)} within halfZ=${halfZ}`);
    }
    if (PROPS_WITH_GLOW_VOXELS.includes(asset)) {
      let hasGlow = false;
      for (const cell of gridA.cells.values()) {
        if ('role' in cell && cell.role === 'prop_glass_glow') {
          hasGlow = true;
          break;
        }
      }
      assert.ok(hasGlow, `${asset} includes prop_glass_glow emissive voxels`);
    }
  }

  for (const asset of EMISSIVE_PHASE2_PROPS) {
    const spec = propSpecOf(asset);
    assert.equal(spec.emitsLight, true, `${asset} has emitsLight=true`);
    const profile = resolveUrbanNightLightProfile(asset, spec.kind, [0, 0, 0], asset);
    assert.ok(profile, `${asset} resolves an urban night light profile`);
    assert.match(profile.color, /^#[0-9a-f]{6}$/i, `${asset} has hex night light color`);
    assert.equal(profile.flicker, 0, `${asset} night light stays steady`);
  }
  for (const asset of HANGING_PHASE2_PROPS) {
    assert.equal(propSpecOf(asset).hangs, true, `${asset} has hangs=true`);
  }

  // 2. All 12 props compile into multi-chunk GLBs with 0 glTF errors and 0 warnings (K >= 2 chunks, 0/90/180/270 deg).
  const poiProd = compileTestWorld(
    parseWorldSource(ALL_PROPS_POI_SRC, 'urban_prop_kit_probe.ashfox'),
  );
  const poiBundle = buildWorldGltfBundle(poiProd);
  assert.ok(poiBundle.chunks.length >= 4, 'multi-chunk K >= 4 export for all 12 props');
  const scatterChunks = poiBundle.chunks.filter((c) =>
    Buffer.from(c.glbBytes).includes('_lod0_scatter'),
  );
  assert.ok(scatterChunks.length >= 2, 'scatter meshes emitted across multiple chunks');
  await validateGlbsClean(poiBundle, 'all-12-props');

  // 3. dressModernUrban populates avenues, alleys, frontages, and plazas deterministically.
  const src = parseWorldSource(MODERN_CITY_SRC, 'urban_phase2_probe.ashfox');
  const prodA = compileTestWorld(src);
  const prodB = compileTestWorld(src);
  assert.equal(prodA.settlements.length, 2, 'K = 2 modern_urban settlements');
  assert.deepEqual(
    prodA.settlements.map((s) => s.village?.props ?? []),
    prodB.settlements.map((s) => s.village?.props ?? []),
    'dressModernUrban prop placement is byte-deterministic',
  );

  const allUrbanProps = prodA.settlements.flatMap((s) => s.village?.props ?? []);
  const placedAssets = new Set(allUrbanProps.map((p) => p.asset));
  for (const expected of [
    'traffic_signal',
    'modern_streetlight',
    'urban_street_tree',
    'modern_bollard',
    'bus_shelter',
    'urban_trash_bin',
    'utility_pole',
    'utility_wire',
    'shop_awning',
    'neon_sign_vertical',
    'neon_sign_horizontal',
    'ac_outdoor_unit',
    'vending_machine',
    'alley_pipes',
    'alley_dumpster',
    'cafe_table_set',
    'modern_bench',
    'modern_planter',
  ] as const) {
    assert.ok(
      placedAssets.has(expected),
      `dressModernUrban placed ${expected} (found: ${[...placedAssets].sort().join(', ')})`,
    );
  }

  // Night lights include emissive neon/vending props with canonical urban neon hex colors.
  const neonLights = (prodA.worldState?.nightLights ?? []).filter((l) =>
    ['#2ef2ff', '#ff4fd8', '#ffae33'].includes(l.color),
  );
  assert.ok(neonLights.length > 0, 'emissive urban props emit colored night lights');
  assert.ok(
    neonLights.every((l) => l.flicker === 0),
    'emissive urban prop night lights stay steady',
  );

  // 4. Zero props overlap crosswalks, road travel lanes, building footprints, or door clearances.
  const { heightfield: hf } = prodA;
  for (const s of prodA.settlements) {
    const village = s.village!;
    const streetLanes = village.lanes.filter((l) => l.targetAlias === undefined);
    const doorBoxes: PlacementBox[] = s.placements.map((p) => {
      const rad = (p.facingDeg * Math.PI) / 180;
      const dist = p.footprint[1] * 0.5 + 1.25;
      return {
        position: [p.position[0] + Math.sin(rad) * dist, 0, p.position[2] + Math.cos(rad) * dist],
        facingDeg: p.facingDeg,
        footprint: [1.3, 2.5],
      };
    });

    for (const prop of village.props) {
      if (!isWorldPropAsset(prop.asset)) continue;
      const spec = propSpecOf(prop.asset);
      if (spec.hangs || prop.id.startsWith('center_')) continue;
      const box: PlacementBox = {
        position: [prop.position[0], 0, prop.position[2]],
        facingDeg: prop.facingDeg,
        footprint: [spec.half[0] * 2, spec.half[1] * 2],
      };
      const corners = placementCorners(box);
      const pts = [[prop.position[0], prop.position[2]] as const, ...corners];
      for (const [px, pz] of pts) {
        const idx = worldGridIndex(hf, px, pz);
        const surf = hf.roadSurface[idx]!;
        assert.ok(
          !CROSSWALK_CODES.has(surf),
          `${s.name}:${prop.id} (${prop.asset}) must not overlap crosswalk at (${px.toFixed(1)}, ${pz.toFixed(1)})`,
        );
        assert.ok(
          !TRAVEL_LANE_CODES.has(surf) && !(surf === ASPHALT_SURFACE && hf.roadMask[idx]! >= 0.88),
          `${s.name}:${prop.id} (${prop.asset}) must not overlap travel lane (surf=${surf}) at (${px.toFixed(1)}, ${pz.toFixed(1)})`,
        );
        for (const lane of streetLanes) {
          assert.ok(
            distToPolyline2d(px, pz, lane.points) >= lane.width * 0.5 - 0.05,
            `${s.name}:${prop.id} (${prop.asset}) encroaches on lane ${lane.id}`,
          );
        }
      }
      for (const b of s.placements) {
        assert.equal(
          placementsOverlap(box, b),
          false,
          `${s.name}:${prop.id} (${prop.asset}) overlaps building ${b.alias}`,
        );
      }
      for (const door of doorBoxes) {
        assert.equal(
          placementsOverlap(box, door),
          false,
          `${s.name}:${prop.id} (${prop.asset}) blocks building doorway`,
        );
      }
    }

    // Every emitted utility_wire span connects two actual accepted utility_pole positions in 3D.
    const poles = village.props.filter((p) => p.asset === 'utility_pole');
    const wires = village.props.filter((p) => p.asset === 'utility_wire');
    const wireBaseHalf = propSpecOf('utility_wire').half[0];
    for (const wire of wires) {
      const halfSpan = wireBaseHalf * (wire.stretchX ?? 1);
      const halfRise = (wire.riseY ?? 0) * 0.5;
      const rad = (wire.facingDeg * Math.PI) / 180;
      const [dx, dz] = [Math.cos(rad) * halfSpan, -Math.sin(rad) * halfSpan];
      const ends = [
        [wire.position[0] - dx, wire.position[1] - halfRise, wire.position[2] - dz],
        [wire.position[0] + dx, wire.position[1] + halfRise, wire.position[2] + dz],
      ] as const;
      for (const [ex, ey, ez] of ends) {
        const nearest = poles.reduce(
          (best, p) => {
            const d = Math.hypot(p.position[0] - ex, p.position[2] - ez);
            return d < best.d ? { d, p } : best;
          },
          { d: Infinity, p: poles[0]! },
        );
        assert.ok(
          nearest.d <= 0.15,
          `${s.name}:${wire.id} end (${ex.toFixed(2)}, ${ez.toFixed(2)}) must attach to an accepted utility_pole (nearest=${nearest.d.toFixed(2)}m)`,
        );
        assert.ok(
          Math.abs(ey - nearest.p.position[1]) <= 0.02,
          `${s.name}:${wire.id} end Y=${ey.toFixed(3)} must match pole ${nearest.p.id} Y=${nearest.p.position[1].toFixed(3)}`,
        );
      }
    }

    // WalkGrid check: plaza center is open and walkable.
    const walk = createVillageWalk(
      { heightfield: hf, bridges: prodA.bridges, settlements: prodA.settlements },
      s,
    );
    const plazaCell = walk.cellAt(village.plazaCenter[0] + 2, village.plazaCenter[1] + 2);
    assert.ok(plazaCell >= 0, `${s.name} walkGrid covers plaza`);
  }

  // 5. Audit hard gates & full modern city GLB validation.
  const cityBundle = buildWorldGltfBundle(prodA);
  const audit = evaluateWorldAudit(prodA, cityBundle);
  assert.deepEqual(
    audit.hardGates.filter((g) => !g.passed),
    [],
    'modern_urban city passes all world audit hard gates',
  );
  await validateGlbsClean(cityBundle, 'modern-city');

  // 6. Medieval non-regression: zero Phase 2 urban props leak into medieval towns.
  const medieval = compileTestWorld(parseWorldSource(TOWN_SRC, 'town_probe.ashfox'));
  const medievalAssets = new Set(
    medieval.settlements.flatMap((s) => (s.village?.props ?? []).map((p) => p.asset)),
  );
  for (const urbanAsset of MODERN_PHASE2_PROPS) {
    assert.equal(
      medievalAssets.has(urbanAsset),
      false,
      `medieval town must not contain modern prop ${urbanAsset}`,
    );
  }
};

const pending = run().then(() => {
  console.log('worldurbanprops tests ok');
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (bucket) {
  bucket.push(pending);
} else {
  pending.catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
