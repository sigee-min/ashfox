import { testWorldAmbient } from '../support/look';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';

const gltfValidator = require('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number } }>;
};
import {
  createWorldLighting,
  resolveAerialPerspectiveProfile,
  resolvePostBloomForStage,
} from '../../../../library/sdk/three/adapters/v185';
import { WORLD_ATMO_TUNING, WORLD_GRADE_SHADER_SPEC } from '../../../../library/sdk/spec';
import { buildStructureGlbBytes, compileStructureUnits, parseStructureSource } from '../../src';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { districtAt, type DistrictZoning } from '../../src/compiler/world/village/districts';
import {
  buildingRoleProfile,
  districtPenalty,
  requiredWallGap,
} from '../../src/compiler/world/village/roles';
import { resolveUrbanNightLightProfile } from '../../src/compiler/world/fixtureLights';
import { compileLivingWorldState } from '../../src/compiler/world/worldState';
import {
  buildWorldTerrainTextures,
  buildWorldWindowMaterial,
} from '../../src/export/targets/gltf/world/worldChunk';
import { buildSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { emitWorldGlass } from '../../src/export/targets/gltf/world/worldWindows';
import {
  classifyModernWindowTone,
  emitDistantWindows,
  MODERN_WINDOW_TONES,
  type WindowToneBufferMap,
} from '../../src/export/targets/gltf/world/worldWindowLod';
import { parseWorldSource } from '../../src/project/world';
import { testWorldLook } from '../support/look';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { parseGlb } from './blockglb';

const STRUCT_DIR = path.resolve(__dirname, '../../../../showcase/assets/structures');
const MODERN_STRUCTS = [
  'modern_corner_cafe',
  'modern_alley_shophouse',
  'modern_midrise_mixed',
  'modern_office_tower',
  'modern_transit_hub',
] as const;

const run = async (): Promise<void> => {
  // 1. All 5 modular modern_*.ashfox structures compile deterministically & pass Khronos glTF.
  const compiledByName = new Map<
    string,
    {
      readonly product: ReturnType<typeof compileStructureUnits>;
      readonly role: ReturnType<typeof parseStructureSource>['role'];
    }
  >();
  for (const name of MODERN_STRUCTS) {
    const file = path.join(STRUCT_DIR, `${name}.ashfox`);
    const src = fs.readFileSync(file, 'utf8');
    const ast = parseStructureSource(src, file);
    const resolve = (_owner: string, specifier: string) => specifier;
    const a = compileStructureUnits(file, new Map([[file, ast]]), {}, resolve);
    const b = compileStructureUnits(file, new Map([[file, ast]]), {}, resolve);
    const glbA = buildStructureGlbBytes(a);
    const glbB = buildStructureGlbBytes(b);
    assert.deepEqual(glbA, glbB, `${name} GLB must be byte-deterministic`);
    assert.ok(a.grid.rooms.length >= 2, `${name} must declare multi-floor rooms`);
    assert.ok((a.grid.interiors?.length ?? 0) >= 2, `${name} must compile modern interiors`);
    assert.ok(a.grid.openings.length >= 2, `${name} must declare facade openings`);
    const report = await gltfValidator.validateBytes(glbA);
    assert.equal(report.issues.numErrors, 0, `${name} GLB failed Khronos validation`);
    compiledByName.set(name, { product: a, role: ast.role });
  }

  // Verify stepped height progression across the 5 modular structures.
  const h = (n: (typeof MODERN_STRUCTS)[number]) => compiledByName.get(n)!.product.grid.size[1];
  assert.ok(h('modern_office_tower') > h('modern_midrise_mixed'), 'tower > midrise');
  assert.ok(h('modern_midrise_mixed') > h('modern_corner_cafe'), 'midrise > corner cafe');
  assert.ok(h('modern_midrise_mixed') > h('modern_alley_shophouse'), 'midrise > alley shophouse');

  // 2. Mixed skyline zoning & role profiles for modern_urban vs medieval_town.
  const flatEnv = {
    size: 256,
    baseHeightAt: () => 12,
    seaLevel: 0,
  } as unknown as DistrictZoning['env'];
  const urbanZoning: DistrictZoning = {
    env: flatEnv,
    center: [0, 0],
    plazaRadius: 10,
    plazaElevation: 12,
    radius: 80,
    tier: 'town',
    plan: 'grid',
    regime: 'modern_urban',
    waterEdges: [],
  };
  assert.equal(districtAt(urbanZoning, [8, 0], 'avenue'), 'civic_plaza');
  assert.equal(districtAt(urbanZoning, [30, 0], 'avenue'), 'citadel_acropolis');
  assert.equal(districtAt(urbanZoning, [50, 0], 'alley'), 'market_ward');
  assert.equal(districtAt(urbanZoning, [55, 0], 'secondary'), 'artisan_residential');

  assert.equal(districtPenalty('hall', 'citadel_acropolis', 'modern_urban'), 0);
  assert.equal(districtPenalty('row_house', 'artisan_residential', 'modern_urban'), 0);
  assert.equal(districtPenalty('shop', 'market_ward', 'modern_urban'), 0);
  assert.equal(buildingRoleProfile('hall', 'modern_urban').plazaRank, 0);
  assert.equal(
    requiredWallGap(
      { role: 'row_house', facingDeg: 0 },
      { role: 'row_house', facingDeg: 0 },
      'modern_urban',
    ),
    0,
  );
  // Medieval baseline remains unchanged.
  assert.equal(buildingRoleProfile('hall', 'medieval_town').plazaRank, 2);

  // 3. Deterministic mixed night window occupancy (~35% unlit + cool/warm/cyan).
  const counts: Record<string, number> = { unlit: 0, cool: 0, warm: 0, cyan: 0 };
  for (let x = 0; x < 30; x += 3) {
    for (let y = 0; y < 30; y += 3) {
      for (let z = 0; z < 12; z += 3) {
        const tone = classifyModernWindowTone(x, y, z, y < 3);
        assert.equal(tone, classifyModernWindowTone(x, y, z, y < 3), 'tone must be deterministic');
        counts[tone]! += 1;
      }
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const unlitRatio = counts.unlit! / total;
  assert.ok(unlitRatio >= 0.25 && unlitRatio <= 0.45, `expected ~35% unlit, got ${unlitRatio}`);
  assert.ok(counts.cool! > 0 && counts.warm! > 0 && counts.cyan! > 0, 'all lit tones present');

  const matCool = buildWorldWindowMaterial(false, 1, 'cool');
  const matWarm = buildWorldWindowMaterial(false, 1, 'warm');
  const matCyan = buildWorldWindowMaterial(false, 1, 'cyan');
  const matUnlit = buildWorldWindowMaterial(false, 1, 'unlit');
  const matAmber = buildWorldWindowMaterial(false, 1);
  assert.equal(matAmber.name, 'world_window_distant');
  assert.ok(matCool.emissiveFactor![2] > matCool.emissiveFactor![0], 'cool is blue-dominant');
  assert.ok(matWarm.emissiveFactor![0] > matWarm.emissiveFactor![2], 'warm is red/gold-dominant');
  assert.ok(matCyan.emissiveFactor![2] > 0.7 && matCyan.emissiveFactor![1] > 0.6, 'cyan glows');
  assert.deepEqual(matUnlit.emissiveFactor, [0, 0, 0]);
  assert.equal(matUnlit.extras, undefined, 'unlit windows have no night glow');

  // End-to-end modern_urban chunk GLB emits multi-tone window materials and validates cleanly.
  const urbanWorldSrc = `ashfox 1
world modern_skyline_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/modern_transit_hub.ashfox" as modern_transit_hub;
  import "../structures/modern_office_tower.ashfox" as modern_office_tower;
  import "../structures/modern_midrise_mixed.ashfox" as modern_midrise_mixed;
  import "../structures/modern_corner_cafe.ashfox" as modern_corner_cafe;
  import "../structures/modern_alley_shophouse.ashfox" as modern_alley_shophouse;
  terrain { size = 128u; chunk_size = 64u; seed = 41; sea_level = 0; ocean_floor = -12; hydrology { rivers = 0; lakes = false; } }
  look { preset = modern_daylight; }
  region downtown { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 8; ruggedness = 0.05; }
  settlement metro {
    at = (0, 0);
    radius = 52;
    plan = grid;
    palette = concrete_glass;
    buildings {
      modern_transit_hub as hub;
      modern_office_tower as tower_a;
      modern_midrise_mixed as midrise_a;
      modern_corner_cafe as cafe_a;
      modern_alley_shophouse as alley_a;
    }
  }
}`;
  const worldAst = parseWorldSource(urbanWorldSrc, 'modern_skyline_probe.ashfox');
  const sizes = Object.fromEntries(
    MODERN_STRUCTS.map((n) => [n, compiledByName.get(n)!.product.grid.size]),
  );
  const roles = Object.fromEntries(MODERN_STRUCTS.map((n) => [n, compiledByName.get(n)!.role!]));
  const compiledWorld = compileTestWorld(worldAst, sizes, roles);
  const hydrated = {
    ...compiledWorld,
    structures: Object.fromEntries(
      MODERN_STRUCTS.map((n) => [
        n,
        {
          id: n,
          size: compiledByName.get(n)!.product.grid.size,
          role: compiledByName.get(n)!.role,
          grid: compiledByName.get(n)!.product.grid,
        },
      ]),
    ),
  };
  assert.equal(hydrated.worldState.atmosphereProfile, 'modern_urban');
  assert.equal(hydrated.worldState.maxPointLights, 24);

  const texMap = new Map(
    buildWorldTerrainTextures().map((t) => [t.path.replace(/^chunks\//, ''), t.bytes]),
  );
  const windowMatNames: string[] = [];
  for (const [cx, cz, ox, oz] of [
    [0, 0, -64, -64],
    [1, 0, 0, -64],
    [0, 1, -64, 0],
    [1, 1, 0, 0],
  ] as const) {
    const chunk = buildSingleChunkGlb(
      hydrated,
      cx,
      cz,
      ox,
      oz,
      hydrated.heightfield.heightMin,
      hydrated.heightfield.heightMax,
      [],
    );
    const chunkReport = await gltfValidator.validateBytes(chunk.glbBytes, {
      externalResourceFunction: async (uri: string) => {
        const bytes = texMap.get(uri);
        if (!bytes) throw new Error(`Missing external resource ${uri}`);
        return bytes;
      },
    });
    assert.equal(chunkReport.issues.numErrors, 0, `modern_urban chunk ${cx}_${cz} Khronos valid`);
    const parsedChunk = parseGlb(chunk.glbBytes);
    for (const m of parsedChunk.doc.materials ?? []) {
      if (m.name?.startsWith('world_window_')) windowMatNames.push(m.name);
    }
  }
  assert.ok(
    windowMatNames.some((n) => /_(cool|warm|cyan|unlit)$/.test(n)),
    `expected modern multi-tone window materials, got ${windowMatNames.join(', ')}`,
  );

  // Verify emitted fine LOD0 and coarse LOD1 geometry share identical tone/occupancy even under
  // fractional placement coordinates and fractional pad elevation (zero amber fallback).
  const fracSettlement = hydrated.settlements[0]!;
  const fracPlacement = {
    ...fracSettlement.placements[0]!,
    position: [12.37, 12.43, 14.29] as const,
  };
  const fracWorld = {
    ...hydrated,
    settlements: [{ ...fracSettlement, placements: [fracPlacement] }],
  };
  const fineReg = buildVoxelRegionMesh(fracWorld, 0, 0, 64, 1);
  const coarseReg = buildVoxelRegionMesh(fracWorld, 0, 0, 64, 2, {
    downsample: { mode: 'ceilMax', layerM: 2, baseStepM: 1 },
  });
  assert.equal(fineReg.windows.indices.length, 0);
  assert.equal(coarseReg.windows.indices.length, 0);
  const activeTones = (map?: Readonly<WindowToneBufferMap>) =>
    MODERN_WINDOW_TONES.filter((t) => (map?.[t]?.indices.length ?? 0) > 0);
  const scratch = ensureChunkColumnScratch(null, 66 * 66);
  fillChunkColumnScratch(fracWorld, 0, 0, 1, 64, scratch);
  const fineVol = buildChunkVoxelVolume(fracWorld, scratch, 0, 0, 64, 1, 1, undefined, 1);
  stampWorldArchBlocks(fineVol, fracWorld);
  const [fineWin, coarseWin] = [createTerrainMeshBuffers(), createTerrainMeshBuffers()];
  const [fineTones, coarseTones]: [WindowToneBufferMap, WindowToneBufferMap] = [{}, {}];
  emitWorldGlass(fineVol, createTerrainMeshBuffers(), fineWin, fineTones);
  emitDistantWindows(fracWorld, fineVol, coarseWin, coarseTones);
  assert.equal(fineWin.indices.length, 0);
  assert.equal(coarseWin.indices.length, 0);
  const [fineActive, coarseActive] = [activeTones(fineTones), activeTones(coarseTones)];
  assert.ok(fineActive.length >= 2);
  assert.deepEqual(fineActive, coarseActive);

  // 4. Colored non-flickering urban night point lights & maxLights = 16 pool.
  const streetProf = resolveUrbanNightLightProfile(
    'modern_streetlight',
    'lantern',
    [10, 0, 12],
    'sl_1',
  );
  assert.ok(streetProf && ['#eef4ff', '#ffe6be'].includes(streetProf.color));
  assert.equal(streetProf.flicker, 0, 'modern_streetlight must not flicker');

  const neonColors = new Set<string>();
  for (let i = 0; i < 18; i += 1) {
    const p = resolveUrbanNightLightProfile(
      'neon_sign_vertical',
      'neon_sign_vertical',
      [i * 5, 0, i * 3],
      `ns_${i}`,
    );
    assert.ok(p && p.flicker === 0, 'neon point light must stay completely steady (flicker === 0)');
    neonColors.add(p.color);
  }
  assert.deepEqual([...neonColors].sort(), ['#2ef2ff', '#ff4fd8', '#ffae33']);

  const neonHoriz = resolveUrbanNightLightProfile(
    'neon_sign_horizontal',
    'neon_sign_horizontal',
    [6, 0, 8],
    'nsh_1',
  );
  assert.ok(neonHoriz && neonHoriz.flicker === 0);
  const vendProf = resolveUrbanNightLightProfile(
    'vending_machine',
    'vending_machine',
    [4, 0, 8],
    'vm_1',
  );
  assert.ok(vendProf && vendProf.flicker === 0);

  // Verify neon point light intensity stays steady across time ticks in worldLights.
  const neonOnlyRoot = new THREE.Group();
  const neonLighting = createWorldLighting(neonOnlyRoot, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: [
      {
        id: 'steady_neon',
        sourceKind: 'poi',
        fixture: 'neon',
        position: [0, 3, 0],
        color: '#2ef2ff',
        radius: 12,
        intensity: 34,
        flicker: neonHoriz.flicker,
      },
    ],
    atmosphereProfile: 'modern_urban',
    maxPointLights: 16,
  });
  const steadyCam = new THREE.PerspectiveCamera();
  steadyCam.position.set(0, 3, 2);
  steadyCam.updateMatrixWorld();
  neonLighting.update(steadyCam, 0.1);
  const neonLightObj = neonOnlyRoot
    .getObjectByName('ashfoxWorldLights')!
    .children.find((c) => c.visible) as THREE.PointLight;
  const i0 = neonLightObj.intensity;
  neonLighting.update(steadyCam, 0.37);
  assert.equal(neonLightObj.intensity, i0, 'steady neon intensity must not oscillate');
  neonLighting.update(steadyCam, 0.71);
  assert.equal(neonLightObj.intensity, i0, 'steady neon intensity must remain constant');

  const syntheticLights = Array.from({ length: 18 }, (_, i) => ({
    id: `urban_light_${i}`,
    sourceKind: 'poi',
    fixture: 'accent' as const,
    position: [i * 1.5, 3, 0] as const,
    color: i % 3 === 0 ? '#2ef2ff' : i % 3 === 1 ? '#ff4fd8' : '#eef4ff',
    radius: 40,
    intensity: 34,
    flicker: 0,
  }));
  const urbanRoot = new THREE.Group();
  const urbanLighting = createWorldLighting(urbanRoot, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: syntheticLights,
    atmosphereProfile: 'modern_urban',
    maxPointLights: 16,
  });
  const cam = new THREE.PerspectiveCamera();
  cam.position.set(12, 4, 2);
  cam.updateMatrixWorld();
  urbanLighting.update(cam, 0.1);
  const activeUrban = urbanRoot
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((c) => c.visible);
  assert.equal(activeUrban.length, 16, 'modern_urban pool must activate up to 16 point lights');

  // Verify medieval worldState omits urban fields and defaults to a 16-light pool.
  const medievalRoot = new THREE.Group();
  const medievalLighting = createWorldLighting(medievalRoot, {
    defaultStage: 'night',
    timeStages: [],
    weatherPresets: [],
    nightLights: syntheticLights,
  });
  medievalLighting.update(cam, 0.1);
  const activeMedieval = medievalRoot
    .getObjectByName('ashfoxWorldLights')!
    .children.filter((c) => c.visible);
  assert.equal(activeMedieval.length, 16, 'medieval pool defaults to 16 point lights');

  // 5. Urban perspective & bloom: noon anchor haze comes from the selected preset, not the profile.
  const ruralWorldSrc = urbanWorldSrc.replace('modern_daylight', 'sunlit_voxel');
  const ruralLook = testWorldLook(parseWorldSource(ruralWorldSrc));
  const nonUrbanStages = deriveTimeStages(compiledWorld.look, false);
  const urbanStages = hydrated.worldState.timeStages;
  const nonUrbanNight = nonUrbanStages.find((s) => s.stage === 'night')!;
  const urbanNight = urbanStages.find((s) => s.stage === 'night')!;
  const ruralNoon = deriveTimeStages(ruralLook).find((s) => s.stage === 'noon')!;
  const urbanNoon = urbanStages.find((s) => s.stage === 'noon')!;
  const nonUrbanNoon = nonUrbanStages.find((s) => s.stage === 'noon')!;
  assert.ok(urbanNoon.fogDensity > ruralNoon.fogDensity, 'urban noon adds crisp sky-haze');
  assert.deepEqual(urbanNoon, nonUrbanNoon);
  assert.ok(urbanNight.fogDensity > nonUrbanNight.fogDensity, 'urban night adds city-glow haze');
  assert.equal(urbanNight.horizonColor, '#262f59', 'urban night deep-indigo city-glow horizon');

  const ruralAerial = resolveAerialPerspectiveProfile(WORLD_ATMO_TUNING, 'night');
  const urbanAerialNight = resolveAerialPerspectiveProfile(
    WORLD_ATMO_TUNING,
    'night',
    'modern_urban',
  );
  const urbanAerialNoon = resolveAerialPerspectiveProfile(
    WORLD_ATMO_TUNING,
    'noon',
    'modern_urban',
  );
  assert.ok(
    urbanAerialNight.aerialMidMeters < ruralAerial.aerialMidMeters,
    'urban night softens coarse LOD',
  );
  assert.ok(
    urbanAerialNoon.aerialMidMeters < ruralAerial.aerialMidMeters,
    'urban noon softens coarse LOD',
  );

  const noonBloom = resolvePostBloomForStage(WORLD_GRADE_SHADER_SPEC, 'noon', true);
  assert.equal(
    noonBloom.bloomStrength,
    WORLD_GRADE_SHADER_SPEC.bloomStrength,
    'noon concrete not washed out',
  );
  assert.equal(noonBloom.bloomThreshold, WORLD_GRADE_SHADER_SPEC.bloomThreshold);
  const nightBloomUrban = resolvePostBloomForStage(WORLD_GRADE_SHADER_SPEC, 'night', true);
  assert.ok(nightBloomUrban.bloomStrength > noonBloom.bloomStrength, 'night neon bloom stronger');
  assert.ok(
    nightBloomUrban.bloomThreshold < noonBloom.bloomThreshold,
    'night neon bloom threshold lower',
  );
  // Medieval worlds bloom their lanterns and hearths at night and golden hour too; a caller's
  // stronger grade still wins, and noon keeps the caller's grade untouched.
  const customSpec = { bloomStrength: 0.05, bloomThreshold: 1.8 };
  const bloomCases = [
    ['night', false, 0.28, 0.9],
    ['golden_hour', false, 0.2, 1.05],
    ['golden_hour', true, 0.2, 1.05],
    ['night', true, 0.34, 0.82],
    ['noon', false, 0.05, 1.8],
  ] as const;
  for (const [stage, urban, bloomStrength, bloomThreshold] of bloomCases) {
    const got = resolvePostBloomForStage(customSpec, stage, urban);
    assert.deepEqual(got, { bloomStrength, bloomThreshold }, `${stage} urban=${urban} bloom`);
  }
  const strong = { bloomStrength: 0.5, bloomThreshold: 0.6 };
  assert.deepEqual(resolvePostBloomForStage(strong, 'night', false), strong);

  // Verify compileLivingWorldState directly on a modern settlement with urban props.
  const state = compileLivingWorldState(
    compiledWorld.look,
    testWorldAmbient('city.ashfox'),
    { heightfield: compiledWorld.heightfield, settlements: hydrated.settlements, bridges: [] },
    [
      {
        name: 'alley_neon',
        asset: 'neon_sign_vertical',
        position: [12, 12, 14],
        facingDeg: 0,
        scale: 1,
      },
      {
        name: 'corner_vending',
        asset: 'vending_machine',
        position: [16, 12, 14],
        facingDeg: 0,
        scale: 1,
      },
    ],
    [],
    [],
  );
  const neonPoi = state.nightLights.find((l) => l.id === 'light_poi_alley_neon');
  const vendPoi = state.nightLights.find((l) => l.id === 'light_poi_corner_vending');
  assert.ok(neonPoi && ['#2ef2ff', '#ff4fd8', '#ffae33'].includes(neonPoi.color));
  assert.ok(vendPoi && vendPoi.flicker === 0);

  console.log(
    'worldcitysky: 5 modern structures, stepped skyline, mixed windows, neon lights, haze/bloom ok',
  );
};

const pending = run();
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
pending.catch((err) => {
  console.error(err);
  process.exit(1);
});
