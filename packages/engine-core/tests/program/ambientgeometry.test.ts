import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { WORLD_AMBIENT_TUNING } from '../../../../library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../library/sdk/spec/worldManifest';
import { createWorldLifeController } from '../../../../library/sdk/three/core/worldLife';
import type { WorldCompileInputs } from '../../src/compiler/world/compileCatalogs';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import {
  WORLD_BIOME_IDS,
  type WorldCompiledSettlement,
  type WorldCompiledPlacement,
  type WorldHeightfield,
} from '../../src/compiler/world/contract';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { publishReadonly } from '../../src/readonlyBuffer';
import { collectAmbientEmitters, type LitBuilding } from '../../src/compiler/world/village/ambient';
import { WORLD_WEATHER_PRESETS } from '../../src/compiler/world/weather';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../src/export/targets/gltf/world/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import {
  WORLD_AMBIENT_STD_MODULE,
  virtualLibraryLogicalPath,
} from '../../src/project/stdlib/resolve';
import { compileWithStdLook } from '../support/look';

// These assignments are constrained by TypeScript, not casts or runtime guards.
type IsAssignable<T, U> = T extends U ? true : false;
type EmitterFields = Pick<WorldAmbientEmitter, 'preset' | 'rateScale' | 'seed' | 'stageMask'>;
type InvalidPoint = EmitterFields & { shape: 'point' };
type InvalidBox = EmitterFields & { shape: 'box'; position: [number, number, number] };
const sealedPoint: IsAssignable<InvalidPoint, WorldAmbientEmitter> = false;
const sealedBox: IsAssignable<InvalidBox, WorldAmbientEmitter> = false;
assert.equal(sealedPoint || sealedBox, false);
const requiredAmbient: undefined extends WorldCompileInputs['ambient'] ? false : true = true;
assert.equal(requiredAmbient, true);

const STD_AMBIENT_SOURCE = fs.readFileSync(
  path.resolve(__dirname, '../../../..', virtualLibraryLogicalPath(WORLD_AMBIENT_STD_MODULE)),
  'utf8',
);

const maxPerChunk = (
  emitters: readonly WorldAmbientEmitter[],
  chunkSize: number,
  chunksPerAxis: number,
): number => {
  const counts = new Map<string, number>();
  let max = 0;
  for (const e of emitters) {
    const x = e.position ? e.position[0] : (e.min![0] + e.max![0]) * 0.5;
    const z = e.position ? e.position[2] : (e.min![2] + e.max![2]) * 0.5;
    const cx = Math.min(
      chunksPerAxis - 1,
      Math.max(0, Math.floor((x + (chunkSize * chunksPerAxis) / 2) / chunkSize)),
    );
    const cz = Math.min(
      chunksPerAxis - 1,
      Math.max(0, Math.floor((z + (chunkSize * chunksPerAxis) / 2) / chunkSize)),
    );
    const next = (counts.get(`${cx}_${cz}`) ?? 0) + 1;
    counts.set(`${cx}_${cz}`, next);
    if (next > max) max = next;
  }
  return max;
};

// 4. Terrain-only worlds still compile world-level biome/weather and authored prop effects.
const testTerrainOnly = () => {
  const source = `ashfox 1
world ambient_only {
  terrain { size = 256u; chunk_size = 64u; seed = 43; sea_level = 0; hydrology { rivers = 0; lakes = false; } }
  region mainland { landform = continent; at = (0, 0); radius = 116; elevation = 52; climate = temperate; blend = 24; }
  poi fountain { asset = village_fountain; at = (-40, -40); scale = 2; facing = 90deg; }
  poi hearth { asset = village_hearth; at = (40, 40); scale = 2; facing = 180deg; }
}`;
  const bare = compileWithStdLook(
    parseWorldSource(source.replace(/^  poi .*$/gm, ''), 'ambient_only.ashfox'),
  );
  assert.equal(bare.settlements.length, 0);
  assert.equal(bare.pois.length, 0);
  const bareManifest = JSON.parse(buildWorldManifestJson(bare, [], false, []));
  readWorldManifest(bareManifest);
  assert.deepEqual(
    bareManifest.worldState.life.ambientEmitters,
    bare.worldState.life?.ambientEmitters,
  );
  assert.ok(bare.worldState.life?.ambientEmitters.some((e) => e.preset === 'rain'));
  assert.ok(
    bare.worldState.life?.ambientEmitters.some(
      (e) => e.preset === 'firefly' || e.preset === 'leaf_fall',
    ),
  );
  const w = compileWithStdLook(parseWorldSource(source, 'ambient_only.ashfox'));
  assert.equal(w.settlements.length, 0);
  const life = w.worldState.life;
  assert.ok(life);
  assert.deepEqual(life.residents, []);
  const emitters = life.ambientEmitters;
  assert.ok(emitters.some((e) => e.preset === 'firefly' || e.preset === 'leaf_fall'));
  const rain = emitters.find((e) => e.preset === 'rain');
  assert.ok(rain && rain.shape === 'box');
  assert.deepEqual([rain.min[0], rain.min[2], rain.max[0], rain.max[2]], [-128, -128, 128, 128]);
  for (const [asset, preset, offset] of [
    ['village_fountain', 'fountain_mist', 2.4],
    ['village_fountain', 'splash', 1.8],
    ['village_hearth', 'hearth_flame', 1.3],
    ['village_hearth', 'ember', 1.5],
  ] as const) {
    const poi = w.pois.find((p) => p.asset === asset)!;
    const e = emitters.find((e) => e.preset === preset);
    assert.ok(e && e.shape === 'point');
    assert.deepEqual(e.position, [
      poi.position[0],
      Math.round((poi.position[1] + offset) * 100) / 100,
      poi.position[2],
    ]);
  }
  assert.equal(
    emitters.some((e) => e.preset === 'chimney_smoke'),
    false,
  );
  const terrainLife = createWorldLifeController(new THREE.Group(), life, {
    proxies: false,
    puffs: 4,
  });
  assert.equal(terrainLife.group.getObjectByName('ashfoxWorldSmoke'), undefined);
  terrainLife.dispose();
  const doc = JSON.parse(buildWorldManifestJson(w, [], false, []));
  readWorldManifest(doc);
  assert.deepEqual(doc.worldState.life.ambientEmitters, emitters);
  return w.heightfield;
};

// 5. Four distinct signed chunks, real index-space biome data, independent explicit bounds.
const testChunkCoordinates = (hf: ReturnType<typeof testTerrainOnly>): void => {
  const { ambient } = resolveWorldAmbient('cap.ashfox', () => STD_AMBIENT_SOURCE);
  const biomes = new Uint8Array(hf.gridSize ** 2);
  for (let z = 0; z < hf.gridSize; z++) {
    for (let x = 0; x < hf.gridSize; x++) {
      biomes[z * hf.gridSize + x] = WORLD_BIOME_IDS.indexOf(
        x < (hf.gridSize - 1) / 2 ? 'temperate_grass' : 'temperate_forest',
      );
    }
  }
  const heightfield = { ...hf, biomes, heights: hf.heights.map(() => 20) };
  const context = {
    ambient,
    heightfield,
    settlements: [],
    buildingsBySettlement: new Map(),
    sunShafts: [],
    weatherPresets: [WORLD_WEATHER_PRESETS.rain, WORLD_WEATHER_PRESETS.snowstorm],
    pois: [],
    scatters: [],
  };
  const scatters = [
    {
      scatterName: 'flowers',
      asset: 'blossom_maple',
      position: [-90, 20, 40] as const,
      rotationY: 0,
      scale: 1,
      biome: 'temperate_grass' as const,
    },
    {
      scatterName: 'cypress',
      asset: 'savanna_cypress',
      position: [90, 20, -40] as const,
      rotationY: 0,
      scale: 1,
      biome: 'savanna' as const,
    },
  ];
  const area = collectAmbientEmitters({ ...context, scatters });
  for (const preset of ['rain', 'snow'] as const) {
    const weather = area.find((e) => e.preset === preset);
    assert.ok(weather?.shape === 'box');
    assert.deepEqual(
      [weather.min[0], weather.min[2], weather.max[0], weather.max[2]],
      [-128, -128, 128, 128],
    );
  }
  for (const x0 of [-128, -64, 0, 64]) {
    for (const z0 of [-128, -64, 0, 64]) {
      const preset = x0 < 0 ? 'firefly' : 'leaf_fall';
      const matching = area.filter(
        (e) =>
          e.preset === preset &&
          e.shape !== 'point' &&
          e.min[0] >= x0 &&
          e.max[0] <= x0 + 64 &&
          e.min[2] >= z0 &&
          e.max[2] <= z0 + 64,
      );
      assert.equal(matching.length, 1, `${preset} in [${x0}, ${z0}]`);
    }
  }
  const petals = area.filter((e) => e.preset === 'petal_fall');
  assert.equal(petals.length, 1);
  assert.ok(petals[0]?.shape === 'box');
  assert.deepEqual(petals[0].min, [-92, 20, 38]);
  assert.deepEqual(petals[0].max, [-88, 26, 42]);

  const tilted = resolveWorldAmbient('pose.ashfox', () =>
    STD_AMBIENT_SOURCE.replace('fountain_mist:0,1.2,0', 'fountain_mist:1,1.2,2'),
  ).ambient;
  const posed = collectAmbientEmitters({
    ...context,
    ambient: tilted,
    pois: [
      {
        name: 'rotated',
        asset: 'village_fountain',
        position: [-40, 20, -40],
        facingDeg: 90,
        scale: 2,
      },
    ],
  }).find((e) => e.preset === 'fountain_mist');
  assert.ok(posed?.shape === 'point');
  assert.deepEqual(posed.position, [-36, 22.4, -42]);

  const origins = [-96, -32, 32, 96];
  const pois = origins.flatMap((x, n) =>
    Array.from({ length: 20 }, (_, i) => ({
      name: `fountain_${n}_${i}`,
      asset: 'village_fountain',
      position: [x, 20, x] as const,
      facingDeg: 0,
      scale: 1,
    })),
  );
  const dense = collectAmbientEmitters({ ...context, pois });
  for (const x of origins) {
    assert.equal(
      dense.filter((e) => e.shape === 'point' && e.position[0] === x && e.position[2] === x).length,
      WORLD_AMBIENT_TUNING.maxEmittersPerChunk,
      `independently capped signed chunk ${x}`,
    );
  }
  assert.equal(maxPerChunk(dense, 64, 4), WORLD_AMBIENT_TUNING.maxEmittersPerChunk);
};

const smokeBuilding = (
  alias: string,
  x: number,
  role: WorldCompiledPlacement['role'],
  width: number,
): LitBuilding => {
  const voxels = new Int32Array(5 ** 3);
  const span = (width - 1) / 2;
  if (width > 0)
    for (let z = 2 - span; z <= 2 + span; z++)
      for (let x = 2 - span; x <= 2 + span; x++) voxels[(3 * 5 + z) * 5 + x] = 1;
  const grid: StructureGrid = {
    id: alias,
    dataVersion: 1,
    density: 1,
    seed: 1,
    size: [5, 5, 5],
    states: ['minecraft:air', 'minecraft:stone'],
    voxels: publishReadonly(voxels),
    customTags: Array.from({ length: voxels.length }, () => null),
    customPlacements: [],
    floors: [],
    rooms: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: width > 0 ? 1 : 0,
    ...(width > 0 ? { chimneyTops: [[2, 3, 2]] as const } : {}),
    semanticStats: {
      roomCount: 0,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
  return {
    grid,
    placement: {
      settlement: 'fixtures',
      alias,
      structure: alias,
      role,
      position: [x, 10, x],
      facingDeg: 0,
      padElevation: 10,
      footprint: [5, 5],
      maxClearanceDelta: 0,
    },
    lights: [
      {
        id: 'fire',
        position: [0, 1, 0],
        kind: 'hearth',
        radius: 3,
        intensity: 1,
        color: '#ffffff',
      },
    ],
  };
};

const testSmokeRenderValues = (heightfield: WorldHeightfield): void => {
  const { ambient } = resolveWorldAmbient('smoke.ashfox', () => STD_AMBIENT_SOURCE);
  const buildings = [
    smokeBuilding('wide', -12, 'inn', 3),
    smokeBuilding('forge', 0, 'forge', 1),
    smokeBuilding('open', 12, 'camp', 0),
  ];
  const settlement: WorldCompiledSettlement = {
    name: 'fixtures',
    at: [0, 0],
    radius: 20,
    safeZone: 20,
    padElevation: 10,
    placements: buildings.map((b) => b.placement),
  };
  const emitters = collectAmbientEmitters({
    ambient,
    heightfield,
    settlements: [settlement],
    buildingsBySettlement: new Map([[settlement.name, buildings]]),
    sunShafts: [],
    weatherPresets: [],
    pois: [],
    scatters: [],
  });
  const smoke = emitters.filter((e) => e.preset === 'chimney_smoke');
  assert.deepEqual(
    smoke.map((e) => [e.seed, e.radius, e.position]),
    [
      ['smoke_fixtures_wide_1', 1.05, [-12, 14.2, -12]],
      ['smoke_fixtures_forge_1', 0.35, [0, 14.2, 0]],
      ['smoke_fixtures_open_1', 0.35, [12, 11.4, 12]],
    ],
  );
  const life = createWorldLifeController(
    new THREE.Group(),
    { ambientEmitters: emitters, archetypes: [], residents: [], animals: [], flocks: [] },
    { proxies: false, puffs: 4 },
  );
  const mesh = life.group.getObjectByName('ashfoxWorldSmoke');
  assert.ok(mesh instanceof THREE.Mesh);
  const geometry = mesh.geometry;
  assert.ok(geometry instanceof THREE.InstancedBufferGeometry);
  assert.equal(geometry.instanceCount, 12);
  // Values harvested from the pre-cut main runtime for these exact emitters (4 puffs each).
  const expected = MAIN_PUFFS;
  assert.deepEqual(Array.from(geometry.getAttribute('aPuff').array), expected);
  const levels = [
    [1, 0.4, 0.95, 0.8],
    [0.9, 0.75, 1, 0.85],
    [1, 0.4, 0.95, 0.8],
  ];
  assert.deepEqual(
    Array.from(geometry.getAttribute('aLevels').array),
    Array.from(
      new Float32Array(levels.flatMap((row) => Array.from({ length: 4 }, () => row).flat())),
    ),
  );
  assert.deepEqual(
    Array.from(geometry.getAttribute('aOrigin').array),
    Array.from(
      new Float32Array(smoke.flatMap((e) => Array.from({ length: 4 }, () => e.position).flat())),
    ),
  );
  life.dispose();
  const plazaSettlement: WorldCompiledSettlement = {
    ...settlement,
    village: {
      plan: 'plaza_ring',
      center: 'hearth',
      dressing: 'low',
      plazaCenter: [0, 0],
      plazaRadius: 10,
      plazaElevation: 10,
      lanes: [],
      plinths: [],
      exclusionMasks: [],
      props: [
        {
          id: 'plaza_hearth',
          kind: 'hearth',
          asset: 'village_hearth',
          position: [4, 10, 4],
          facingDeg: 0,
          scale: 1,
          emitsLight: true,
        },
      ],
    },
  };
  const plazaSmoke = collectAmbientEmitters({
    ambient,
    heightfield,
    settlements: [plazaSettlement],
    buildingsBySettlement: new Map([[settlement.name, buildings]]),
    sunShafts: [],
    weatherPresets: [],
    pois: [
      {
        name: 'authored_hearth',
        asset: 'village_hearth',
        position: [20, 10, 20],
        facingDeg: 0,
        scale: 1,
      },
    ],
    scatters: [],
  }).filter((e) => e.preset === 'chimney_smoke');
  assert.deepEqual(
    plazaSmoke.map((e) => [e.seed, e.radius, e.position]),
    [
      ['smoke_fixtures_wide_1', 1.05, [-12, 14.2, -12]],
      ['smoke_fixtures_forge_1', 0.35, [0, 14.2, 0]],
      ['smoke_fixtures_open_1', 0.35, [12, 11.4, 12]],
      ['smoke_fixtures_plaza_hearth', 0.35, [4, 10.9, 4]],
    ],
  );
};

const MAIN_PUFFS: readonly number[] = [
  0.055537812411785126, 0.3702521026134491, 1.0499999523162842, 0, 0.257668137550354,
  0.05112093687057495, 1.0499999523162842, 0, 0.616753101348877, 0.7783538699150085,
  1.0499999523162842, 0, 0.8274345397949219, 0.5162302851676941, 1.0499999523162842, 0,
  0.024301156401634216, 0.16200770437717438, 0.3499999940395355, 1, 0.38620442152023315,
  0.9080295562744141, 0.3499999940395355, 1, 0.5353147387504578, 0.23543161153793335,
  0.3499999940395355, 1, 0.8071685433387756, 0.38112369179725647, 0.3499999940395355, 1,
  0.03991948068141937, 0.26612985134124756, 0.3499999940395355, 0, 0.2683756947517395,
  0.12250453978776932, 0.3499999940395355, 0, 0.5489035844802856, 0.3260239064693451,
  0.3499999940395355, 0, 0.8635595440864563, 0.7570638060569763, 0.3499999940395355, 0,
];

const hf = testTerrainOnly();
testChunkCoordinates(hf);
testSmokeRenderValues(hf);
console.log('ambientgeometry tests ok');
