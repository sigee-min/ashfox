import { registerTest } from '../support/pending';
import { roomSeries } from '../support/roomseries';
import { withNodeBytes } from '../export/hashguard';
import { windowToneAt, resolveWindowStyle } from '../../src/compiler/world/windowStyle';
import { testThemes } from '../support/look';
import { testStructureCatalog } from '../support/look';
import { records } from '../support/atlas';
import assert from 'node:assert/strict';
import { skyline, skylineSource } from '../support/highrise';

const gltfValidator = require('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number } }>;
};
import { resolveAerialPerspectiveProfile } from '../../../../packages/library/sdk/three/adapters/v185';
import { WORLD_ATMO_TUNING } from '../../../../packages/library/sdk/spec';
import { buildStructureGlbBytes, parseStructureSource } from '../../src';
import { deriveTimeStages } from '../../src/compiler/world/atmoLook';
import { districtAt, type DistrictZoning } from '../../src/compiler/world/village/districts';
import {
  siteProfile,
  districtPenalty,
  requiredWallGap,
} from '../../src/compiler/world/village/roles';
import { compileLivingWorldState } from '../../src/compiler/world/worldState';
import {
  buildWorldTerrainTextures,
  buildWorldWindowMaterial,
} from '../../src/export/targets/gltf/world/worldChunk';
import { buildTestChunk } from '../support/chunk';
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
  emitDistantWindows,
  MODERN_WINDOW_TONES,
  type WindowToneBufferMap,
} from '../../src/export/targets/gltf/world/worldWindowLod';
import { parseWorldSource } from '../../src/project/world';
import { testWorldAmbience, testWorldAmbient, testWorldLook } from '../support/look';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { parseGlb } from './blockglb';

const MODERN_STRUCTS = Object.keys(skyline) as (keyof typeof skyline)[];

const districtWorld = (seed: number, districts?: string, required = false) =>
  parseWorldSource(
    `ashfox 1
world district_probe {
${VILLAGE_TREE_IMPORTS}
  import "../structures/house.ashfox" as house;
  terrain { size = 128u; chunk_size = 64u; seed = ${seed}; sea_level = 0; ocean_floor = -12; hydrology { rivers = 0; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 8; ruggedness = 0.01; }
  settlement fields {
    at = (0, 0);
    radius = 42;
    tier = village;
    plan = main_street;
    ${districts === undefined ? '' : `districts = [${districts}];`}
    ${required ? 'buildings { house as home; }' : ''}
  }
  settlement neighbor { at = (44, 44); radius = 14; infill = false; buildings { house as cottage; } }
}`,
    'district_probe.ashfox',
  );

const checkDistricts = (): void => {
  for (const seed of [41, 73]) {
    assert.throws(() => districtWorld(seed, ''), /non-empty district/);
    const plan = (districts?: string, required = false) =>
      compileTestWorld(
        districtWorld(seed, districts, required),
        { house: [6, 5, 6] },
        { house: 'row_house' },
      ).settlements[0]!;
    assert.throws(() => plan('outskirts_farmland', true), /building district.*home/);
    for (const [allowed, buildings, farms] of [
      [undefined, true, true],
      ['outskirts_farmland', false, true],
      ['harbor_quay', true, false],
      ['market_ward, outskirts_farmland', true, true],
    ] as const) {
      const settlement = plan(allowed, buildings && allowed !== undefined);
      const village = settlement.village!;
      const parcels = village.parcels!;
      assert.equal(settlement.placements.length > 0, buildings);
      assert.equal(
        parcels.some((p) => p.parcelKind !== 'farmland_plot'),
        buildings,
      );
      assert.equal((village.farmPlots?.length ?? 0) > 0, farms);
      assert.equal(
        parcels.some((p) => p.parcelKind === 'farmland_plot'),
        farms,
      );
      if (allowed) {
        const roles = allowed.split(', ');
        for (const parcel of parcels) assert.ok(roles.includes(parcel.districtName));
      }
    }
  }
};

const compileSkyline = async () => {
  // 1. All 5 modular skyline structures compile deterministically & pass Khronos glTF.
  const first = roomSeries();
  const second = roomSeries();
  const compiledByName = new Map<
    string,
    {
      readonly product: ReturnType<typeof first>;
      readonly role: string | undefined;
    }
  >();
  for (const name of MODERN_STRUCTS) {
    const file = `${name}.ashfox`;
    const src = skylineSource(name);
    const ast = parseStructureSource(src, file);
    const a = first(src);
    const b = second(src);
    const glbA = withNodeBytes(() => buildStructureGlbBytes(a));
    const glbB = buildStructureGlbBytes(b);
    assert.deepEqual(glbA, glbB, `${name} GLB must be byte-deterministic`);
    assert.ok(a.grid.rooms.length >= 2, `${name} must declare multi-floor rooms`);
    assert.ok((a.grid.interiors?.length ?? 0) >= 2, `${name} must compile modern interiors`);
    assert.ok(a.grid.openings.length >= 2, `${name} must declare facade openings`);
    const report = await gltfValidator.validateBytes(glbA);
    assert.equal(report.issues.numErrors, 0, `${name} GLB failed Khronos validation`);
    compiledByName.set(name, { product: a, role: ast.traits.tags[0] });
  }

  // Verify stepped height progression across the 5 modular structures.
  const h = (n: (typeof MODERN_STRUCTS)[number]) => compiledByName.get(n)!.product.grid.size[1];
  assert.ok(h('offices') > h('suites'), 'tower > midrise');
  assert.ok(h('suites') > h('kiosk'), 'midrise > corner cafe');
  assert.ok(h('suites') > h('deli'), 'midrise > alley shophouse');

  return compiledByName;
};
const checkZoning = () => {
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
    theme: testThemes.modern_urban,
    waterEdges: [],
  };
  assert.equal(districtAt(urbanZoning, [8, 0], 'avenue'), 'civic_plaza');
  assert.equal(districtAt(urbanZoning, [30, 0], 'avenue'), 'citadel_acropolis');
  assert.equal(districtAt(urbanZoning, [50, 0], 'alley'), 'market_ward');
  assert.equal(districtAt(urbanZoning, [55, 0], 'secondary'), 'artisan_residential');

  const restricted: DistrictZoning = {
    ...urbanZoning,
    allowed: { market_ward: 'market_ward', artisan_residential: 'artisan_residential' },
  };
  assert.equal(districtAt(restricted, [8, 0], 'avenue'), 'market_ward');
  assert.equal(
    districtAt({ ...urbanZoning, allowed: { shoreline: 'harbor_quay' } }, [8, 0], 'avenue'),
    'shoreline',
  );

  assert.equal(
    districtPenalty(
      testStructureCatalog.building(['hall']),
      'citadel_acropolis',
      testThemes.modern_urban,
    ),
    0,
  );
  assert.equal(
    districtPenalty(
      testStructureCatalog.building(['row_house']),
      'artisan_residential',
      testThemes.modern_urban,
    ),
    0,
  );
  assert.equal(
    districtPenalty(
      testStructureCatalog.building(['shop']),
      'market_ward',
      testThemes.modern_urban,
    ),
    0,
  );
  assert.equal(
    siteProfile(testStructureCatalog.building(['hall']), testThemes.modern_urban).plaza_rank,
    0,
  );
  assert.equal(
    requiredWallGap(
      { building: testStructureCatalog.building(['row_house']), facingDeg: 0 },
      { building: testStructureCatalog.building(['row_house']), facingDeg: 0 },
      testThemes.modern_urban,
    ),
    0,
  );
  // Medieval baseline remains unchanged.
  assert.equal(
    siteProfile(testStructureCatalog.building(['hall']), testThemes.medieval_town).plaza_rank,
    2,
  );
};
const checkWindowTones = () => {
  // 3. Deterministic mixed night window occupancy (~35% unlit + cool/warm/cyan).
  const style = resolveWindowStyle(testThemes.modern_urban.windowStyle, 'night');
  const counts: Record<string, number> = { unlit: 0, cool: 0, warm: 0, cyan: 0 };
  for (let x = 0; x < 30; x += 3) {
    for (let y = 0; y < 30; y += 3) {
      for (let z = 0; z < 12; z += 3) {
        const tone = windowToneAt(style, x, y, z, y < 3);
        assert.equal(tone, windowToneAt(style, x, y, z, y < 3), 'tone must be deterministic');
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
};
const urbanProbe = (compiledByName: Awaited<ReturnType<typeof compileSkyline>>) => {
  // End-to-end modern_urban chunk GLB emits multi-tone window materials and validates cleanly.
  const urbanWorldSrc = `ashfox 1
world modern_skyline_probe {
${VILLAGE_TREE_IMPORTS}
  ${MODERN_STRUCTS.map((id) => `import "../structures/${id}.ashfox" as ${id};`).join('\n')}
  terrain { size = 128u; chunk_size = 64u; seed = 41; sea_level = 0; ocean_floor = -12; hydrology { rivers = 0; lakes = false; } }
  look { preset = modern_daylight; }
  region downtown { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 8; ruggedness = 0.05; }
  settlement metro {
    at = (0, 0);
    radius = 52;
    plan = grid;
    palette = concrete_glass;
    buildings {
      station as hub;
      offices as tower_a;
      suites as midrise_a;
      kiosk as cafe_a;
      deli as alley_a;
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
          building: testStructureCatalog.building([compiledByName.get(n)!.role!]),
          emissiveAliases: {},
          grid: compiledByName.get(n)!.product.grid,
        },
      ]),
    ),
  };
  assert.equal(hydrated.worldState.urbanStageLighting, true);
  assert.equal(hydrated.worldState.maxPointLights, 24);

  return { hydrated, urbanWorldSrc };
};
type Probe = ReturnType<typeof urbanProbe>;

const checkChunks = async ({ hydrated }: Probe) => {
  const settings = { blocks: { tilePx: 16 } } as const;
  const texMap = new Map(
    buildWorldTerrainTextures({ records }, settings).map((t) => [
      t.path.replace(/^chunks\//, ''),
      t.bytes,
    ]),
  );
  const windowMatNames: string[] = [];
  for (const [cx, cz, ox, oz] of [
    [0, 0, -64, -64],
    [1, 0, 0, -64],
    [0, 1, -64, 0],
    [1, 1, 0, 0],
  ] as const) {
    const chunk = buildTestChunk(
      hydrated,
      cx,
      cz,
      ox,
      oz,
      hydrated.heightfield.heightMin,
      hydrated.heightfield.heightMax,
      [],
      settings,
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
};
const checkOccupancy = ({ hydrated }: Probe) => {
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
};
const checkAtmosphere = ({ hydrated, urbanWorldSrc }: Probe) => {
  // 4. Urban perspective & bloom: noon anchor haze comes from the selected preset, not the profile.
  const ruralWorldSrc = urbanWorldSrc.replace('modern_daylight', 'sunlit_voxel');
  const ruralLook = testWorldLook(parseWorldSource(ruralWorldSrc));
  const nonUrbanStages = deriveTimeStages(hydrated.look, false);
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
  const urbanAerialNight = resolveAerialPerspectiveProfile(WORLD_ATMO_TUNING, 'night', true);
  const urbanAerialNoon = resolveAerialPerspectiveProfile(WORLD_ATMO_TUNING, 'noon', true);
  assert.ok(
    urbanAerialNight.aerialMidMeters < ruralAerial.aerialMidMeters,
    'urban night softens coarse LOD',
  );
  assert.ok(
    urbanAerialNoon.aerialMidMeters < ruralAerial.aerialMidMeters,
    'urban noon softens coarse LOD',
  );
};
const checkLights = ({ hydrated }: Probe) => {
  // Verify compileLivingWorldState directly on a modern settlement with urban props.
  const { worldState: state } = compileLivingWorldState(
    hydrated.look,
    testWorldAmbient('city.ashfox'),
    testWorldAmbience('city.ashfox'),
    {
      fixtures: hydrated.fixtures,
      heightfield: hydrated.heightfield,
      settlements: hydrated.settlements,
      bridges: [],
    },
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
    {
      rivers: [],
      waterfalls: [],
      shoreMasks: { lakeMask: new Uint8Array(), oceanMask: new Uint8Array() },
      presentClimates: new Set(['temperate']),
      boulevards: [],
    },
  );
  const neonPoi = state.nightLights.find((l) => l.id === 'light_poi_alley_neon');
  const vendPoi = state.nightLights.find((l) => l.id === 'light_poi_corner_vending');
  assert.ok(neonPoi && ['#2ef2ff', '#ff4fd8', '#ffae33'].includes(neonPoi.color));
  assert.ok(vendPoi && vendPoi.flicker === 0);
};
const run = async () => {
  checkDistricts();
  const skyline = await compileSkyline();
  checkZoning();
  checkWindowTones();
  const probe = urbanProbe(skyline);
  await checkChunks(probe);
  checkOccupancy(probe);
  checkAtmosphere(probe);
  checkLights(probe);
  console.log(
    'worldcitysky: 5 modern structures, stepped skyline, mixed windows, neon lights, haze ok',
  );
};

registerTest(run());
