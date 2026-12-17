import { testFixtures, testFixture } from '../support/fixtures';
import { testStructureCatalog } from '../support/look';
import { testTable } from '../support/atlas';
import { modelFrame } from '../../src/compiler/world/modelFrame';
import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import {
  placementCorners,
  placementsOverlap,
  type PlacementBox,
} from '../../src/compiler/world/footprint';
import { distToPolyline2d } from '../../src/compiler/world/landUse';

import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from '../../src/compiler/world/roadSurface';
import { createVillageWalk } from '../../src/compiler/world/village/walkGrid';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { type InstancedWorldProp } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { parseGlb, readAccessor } from './blockglb';
import { parseWorldSource } from '../../src/project/world';
import { sedanModels, testPropModels } from '../support/propbundle';
import { TOWN_SRC } from '../support/towns';
import { storefront } from '../support/district';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { compileWithStdLook } from '../support/look';
import { testWorldKits, testWorldTrees, compileTestWorld } from '../support/world';
import { modernCitySource } from '../support/sealworlds';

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
] as const satisfies readonly string[];

const EMISSIVE_PHASE2_PROPS: readonly string[] = [
  'vending_machine',
  'neon_sign_vertical',
  'neon_sign_horizontal',
];

const HANGING_PHASE2_PROPS: readonly string[] = [
  'utility_wire',
  'shop_awning',
  'neon_sign_vertical',
  'neon_sign_horizontal',
];

const PROPS_WITH_GLOW_VOXELS: readonly string[] = [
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

const ALL_PROPS_POI_SRC = `ashfox 1
world urban_prop_kit_probe {
  terrain { size = 64u; chunk_size = 32u; sea_level = 0; seed = 11; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 16; climate = temperate; blend = 8; }
  ${MODERN_PHASE2_PROPS.map((asset, i) => {
    if (testFixture(asset).hangs) return '';
    const col = i % 4;
    const row = Math.floor(i / 4);
    const half = modelFrame(testPropModels().get(asset)!).geometry.footprint.map(
      (size) => size / 2,
    );
    const x = -24 + col * 16 + 0.5 * (Math.ceil(2 * half[i % 2]!) % 2);
    const z = -24 + row * 16 + 0.5 * (Math.ceil(2 * half[1 - (i % 2)]!) % 2);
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

const SEDAN_SPACING = 5;
const isSedanBodyCorner = (x: number, z: number, normalZ: number): boolean =>
  Math.abs(x + 13 / 16) < 5e-3 && Math.abs(z - 28 / 16) < 5e-3 && normalZ > 0.9;

const emittedPaint = (
  placements: readonly InstancedWorldProp[],
  models: ReturnType<typeof testPropModels>,
  useInstancing: boolean,
): readonly string[] => {
  const writer = new GltfBinaryWriter();
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }];
  const draws = appendCoalescedChunkScatter(
    placements,
    'sedans',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    { surface: testTable, solid: 0, emissive: 1 },
    models,
    useInstancing,
  );
  assert.equal(draws.usesInstancing, useInstancing);
  const bytes = writer.toUint8Array();
  const { doc, bin } = parseGlb(encodeGlbContainer({ nodes, meshes, ...writer.state }, bytes));
  const paint: string[] = [];
  for (const id of nodes[0]!.children!) {
    const node = nodes[id]!;
    const attrs = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
    const primitive = meshes[node.mesh!]!.primitives[0]!;
    if (primitive.material !== 0) continue;
    const colors = readAccessor(doc, bin, primitive.attributes.COLOR_0!);
    const positions = readAccessor(doc, bin, primitive.attributes.POSITION!);
    const normals = readAccessor(doc, bin, primitive.attributes.NORMAL!);
    const t = attrs
      ? readAccessor(doc, bin, attrs.TRANSLATION).slice(0, 3)
      : (node.translation ?? [0, 0, 0]);
    const s = attrs ? readAccessor(doc, bin, attrs.SCALE!).slice(0, 3) : (node.scale ?? [1, 1, 1]);
    const local = (v: number, axis: 0 | 2) => {
      const world = t[axis]! + v * s[axis]!;
      return world - Math.round(world / SEDAN_SPACING) * SEDAN_SPACING;
    };
    for (let i = 0; i < positions.length / 3; i++) {
      if (
        !isSedanBodyCorner(
          local(positions[3 * i]!, 0),
          local(positions[3 * i + 2]!, 2),
          normals[3 * i + 2]!,
        )
      )
        continue;
      paint.push(Array.from(colors.slice(4 * i, 4 * i + 3), (v) => Math.round(v * 255)).join(','));
    }
  }
  return [...new Set(paint)].sort();
};

const assertSedanPaint = (models: ReturnType<typeof testPropModels>): void => {
  const sedan = resolvePropBundle('parked_sedan', models).solid;
  const vertex = Array.from({ length: sedan.positions.length / 3 }, (_, i) => i).find((i) =>
    isSedanBodyCorner(
      sedan.positions[3 * i]!,
      sedan.positions[3 * i + 2]!,
      sedan.normals[3 * i + 2]!,
    ),
  );
  assert.notEqual(vertex, undefined, 'body corner exists in the compiled sedan');
  const corner = vertex! * 4;
  const taxi = resolvePropBundle('parked_sedan_taxi', models).solid;
  const [r, g, b] = Array.from(taxi.colors.values).slice(corner, corner + 3);
  assert.ok(r! > g! && g! > 2 * b!, 'taxi body paint is yellow');
  const taxiColor = [r, g, b];
  const placements: InstancedWorldProp[] = Array.from({ length: 128 }, (_, i) => ({
    asset: 'parked_sedan',
    paints: testFixture('parked_sedan').paints,
    position: [(i % 16) * SEDAN_SPACING, 0, Math.floor(i / 16) * SEDAN_SPACING],
    rotationY: 0,
    scale: 1,
  }));
  const merged = emittedPaint(placements, models, false);
  const instanced = emittedPaint(placements, models, true);
  assert.ok(merged.length >= 7, 'compiled sedan paints appear in merged vertices');
  assert.deepEqual(instanced, merged, 'GPU-instanced export retains the same body colors');
  assert.ok(
    merged.includes(taxiColor.map((v) => Math.round(v! * 255)).join(',')),
    'taxi paint ships in both paths',
  );
};

const run = async (): Promise<void> => {
  // 1. All 13 modern catalog entries: compiled .ashfox models, footprint bounds, and emissive accents.
  const propModels = testPropModels();
  assertSedanPaint(sedanModels());
  for (const asset of MODERN_PHASE2_PROPS) {
    assert.ok(Object.hasOwn(testFixtures, asset), `${asset} registered in testFixtures`);
    const spec = testFixtures[asset]!;
    const bundle = resolvePropBundle(asset, propModels, testFixtures[asset]?.mountHeightM?.[1]);
    assert.ok(bundle.solid.indices.length > 0, `${asset} compiles to non-empty mesh`);
    assert.equal(
      bundle.solid.positions.length,
      bundle.solid.normals.length,
      `${asset} positions/normals length match`,
    );
    const [halfX, halfZ] = spec.half;
    for (let i = 0; i < bundle.solid.positions.length; i += 3) {
      const x = Math.abs(bundle.solid.positions[i]!);
      const z = Math.abs(bundle.solid.positions[i + 2]!);
      assert.ok(x <= halfX + 0.15, `${asset} x=${x.toFixed(3)} within halfX=${halfX}`);
      assert.ok(z <= halfZ + 0.15, `${asset} z=${z.toFixed(3)} within halfZ=${halfZ}`);
    }
    if (PROPS_WITH_GLOW_VOXELS.includes(asset)) {
      assert.ok((bundle.emissive?.indices.length ?? 0) > 0, `${asset} includes emissive geometry`);
    }
  }

  for (const asset of EMISSIVE_PHASE2_PROPS) {
    const spec = testFixture(asset);
    assert.equal(spec.emitsLight, true, `${asset} has emitsLight=true`);
    const profile = resolveUrbanNightLightProfile(testFixtures, asset, [0, 0, 0], asset);
    assert.ok(profile, `${asset} resolves an urban night light profile`);
    assert.match(profile.color, /^#[0-9a-f]{6}$/i, `${asset} has hex night light color`);
    assert.equal(profile.flicker, 0, `${asset} night light stays steady`);
  }
  for (const asset of HANGING_PHASE2_PROPS) {
    assert.equal(testFixture(asset).hangs, true, `${asset} has hangs=true`);
  }

  // 2. Ground props compile into multi-chunk GLBs with 0 glTF errors and 0 warnings (K >= 2 chunks, 0/90/180/270 deg).
  for (const asset of HANGING_PHASE2_PROPS) {
    const free = ALL_PROPS_POI_SRC.replace(
      /}\s*$/,
      'poi free {asset = ' + asset + '; at = (4,4);} }',
    );
    assert.throws(
      () => compileTestWorld(parseWorldSource(free, 'free.ashfox')),
      /free cell.*off supporting face/,
    );
  }
  const poiProd = compileTestWorld(
    parseWorldSource(ALL_PROPS_POI_SRC, 'urban_prop_kit_probe.ashfox'),
  );
  const settings = { blocks: { tilePx: 16 } } as const;
  const poiBundle = buildWorldGltfBundle(poiProd, settings);
  assert.ok(poiBundle.chunks.length >= 4, 'multi-chunk K >= 4 export for ground props');
  const scatterChunks = poiBundle.chunks.filter((c) =>
    Buffer.from(c.glbBytes).includes('_lod0_scatter'),
  );
  assert.ok(scatterChunks.length >= 2, 'scatter meshes emitted across multiple chunks');
  const meter = poiBundle.chunks.find(({ cx, cz }) => cx === 1 && cz === 1)!;
  const { doc } = parseGlb(meter.glbBytes);
  const glowNode = doc.nodes.find((node) => node.name?.endsWith('_LOD0_scatter_glow'))!;
  assert.ok(glowNode, 'alley meter contributes a merged glow draw');
  const glow = doc.meshes[glowNode.mesh!]!.primitives[0]!;
  assert.equal(doc.materials?.[glow.material!]?.name, 'world_scatter_emissive');
  await validateGlbsClean(poiBundle, 'ground-props');

  // 3. dressModernUrban populates avenues, alleys, frontages, and plazas deterministically.
  const src = parseWorldSource(modernCitySource(64), 'urban_phase2_probe.ashfox');
  const { structures } = resolveWorldStructures(
    testStructureCatalog,
    { ...src, entryImports: src.entryImports.filter((i) => i.alias === 'timber_house') },
    'worlds/urban_phase2_probe.ashfox',
    storefront,
  );
  const compileCity = () =>
    compileWithStdLook(src, {
      file: 'worlds/urban_phase2_probe.ashfox',
      trees: testWorldTrees(src),
      structures: new Map([...testWorldKits(), ...structures]),
    });
  const prodA = compileCity();
  const prodB = compileCity();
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
      if (!Object.hasOwn(testFixtures, prop.asset)) continue;
      const spec = testFixture(prop.asset);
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
    const wireBaseHalf = testFixture('utility_wire').half[0];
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
      {
        fixtures: prodA.fixtures,
        heightfield: hf,
        bridges: prodA.bridges,
        settlements: prodA.settlements,
      },
      s,
    );
    const plazaCell = walk.cellAt(village.plazaCenter[0] + 2, village.plazaCenter[1] + 2);
    assert.ok(plazaCell >= 0, `${s.name} walkGrid covers plaza`);
  }

  // 5. Audit hard gates & full modern city GLB validation.
  const cityBundle = buildWorldGltfBundle(prodA, settings);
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
