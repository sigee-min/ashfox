import { testBiomes } from '../support/look';
import { dressingSource } from '../support/fixtures';
import { ambientSpec, INDEX_SOURCE, INDEX_PATH } from '../support/defaults';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  AMBIENT_STAGE_BITS,
  WORLD_AMBIENT_TUNING,
} from '../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../packages/library/sdk/spec/worldManifest';
import { createWorldLifeController } from '../../../../packages/library/sdk/three/adapters/v185';
import type { WorldCompileInputs } from '../../src/compiler/world/compileCatalogs';
import { resolveWorldAmbient } from '../../src/compiler/world/ambientDesign';
import {
  type WorldCompiledSettlement,
  type WorldHeightfield,
} from '../../src/compiler/world/contract';
import { smokeBuilding } from '../support/ambient';
import { collectAmbientEmitters } from '../../src/compiler/world/village/ambient';

import { pickWorldAmbientPresets } from '../../src/compiler/world/village/ambient';
import { buildWorldManifestJson } from '../../src/export/targets/gltf/world/worldChunk';
import { readWorldManifest } from '../../../../packages/library/sdk/spec/worldManifest';
import { parseWorldSource } from '../../src/project/world';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { compileWithStdLook } from '../support/look';

// These assignments are constrained by TypeScript, not casts or runtime guards.
type IsAssignable<T, U> = T extends U ? true : false;
type EmitterFields = Pick<WorldAmbientEmitter, 'preset' | 'rateScale' | 'seed' | 'stageMask'>;
type InvalidPoint = EmitterFields & { shape: 'point' };
type InvalidBox = EmitterFields & {
  shape: 'box';
  position: [number, number, number];
};
const sealedPoint: IsAssignable<InvalidPoint, WorldAmbientEmitter> = false;
const sealedBox: IsAssignable<InvalidBox, WorldAmbientEmitter> = false;
assert.equal(sealedPoint || sealedBox, false);
const requiredAmbient: undefined extends WorldCompileInputs['ambient'] ? false : true = true;
assert.equal(requiredAmbient, true);

const STD_AMBIENT_SOURCE = fs.readFileSync(
  path.resolve(__dirname, '../../../..', 'packages', virtualLibraryLogicalPath(ambientSpec)),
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
  poi fountain { asset = village_fountain; at = (-49.5, -49.5); scale = 2; facing = 90deg; }
  poi hearth { asset = village_hearth; at = (49, 44); scale = 2; facing = 180deg; }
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
  assert.equal(
    bare.worldState.life?.ambientEmitters.some((e) => e.preset === 'rain'),
    false,
  );
  assert.ok(bare.worldState.life?.ambientPresets?.rain);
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
  assert.equal(
    emitters.some((e) => e.preset === 'rain'),
    false,
  );
  assert.ok(life.ambientPresets?.rain);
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
  });
  assert.equal(terrainLife.group.getObjectByName('ashfoxWorldSmoke'), undefined);
  assert.ok(terrainLife.particles, 'ambient particle runtime mounts all non-chimney emitters');
  terrainLife.update(0.016, 'noon');
  assert.ok(terrainLife.particles.getStats().visibleParticles > 0);
  terrainLife.dispose();
  const doc = JSON.parse(buildWorldManifestJson(w, [], false, []));
  readWorldManifest(doc);
  assert.deepEqual(doc.worldState.life.ambientEmitters, emitters);
  return w.heightfield;
};

// 5. Four distinct signed chunks, real index-space biome data, independent explicit bounds.
const testChunkCoordinates = (hf: ReturnType<typeof testTerrainOnly>): void => {
  const { ambient } = resolveWorldAmbient('cap.ashfox', (lookup) =>
    lookup === INDEX_PATH ? INDEX_SOURCE : (dressingSource(lookup) ?? STD_AMBIENT_SOURCE),
  );
  const biomes = new Uint8Array(hf.gridSize ** 2);
  for (let z = 0; z < hf.gridSize; z++) {
    for (let x = 0; x < hf.gridSize; x++) {
      biomes[z * hf.gridSize + x] = testBiomes.indexOf(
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
    sunlitRooms: [],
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
  const sunlitRooms = [
    { min: [-95, 21, 35], max: [-90, 25, 40] },
    { min: [90, 22, -40], max: [95, 27, -35] },
  ] as const;
  const area = collectAmbientEmitters({ ...context, scatters, sunlitRooms });
  const dust = area.filter((e) => e.preset === 'sun_dust');
  assert.equal(dust.length, sunlitRooms.length);
  for (const room of sunlitRooms) {
    const emitter = dust.find((e) => e.shape === 'box' && e.min[0] === room.min[0]);
    assert.ok(emitter?.shape === 'box');
    assert.deepEqual(emitter.min, room.min);
    assert.deepEqual(emitter.max, room.max);
  }
  for (const preset of ['rain', 'snow'] as const) {
    assert.equal(
      area.find((e) => e.preset === preset),
      undefined,
      `no world-space ${preset} box emitter`,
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

  const tilted = resolveWorldAmbient('pose.ashfox', (lookup) =>
    lookup === INDEX_PATH
      ? INDEX_SOURCE
      : (dressingSource(lookup) ??
        STD_AMBIENT_SOURCE.replace('fountain_mist:0,1.2,0', 'fountain_mist:1,1.2,2')),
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

const testSmokeRenderValues = (heightfield: WorldHeightfield): void => {
  const { ambient } = resolveWorldAmbient('smoke.ashfox', (lookup) =>
    lookup === INDEX_PATH ? INDEX_SOURCE : (dressingSource(lookup) ?? STD_AMBIENT_SOURCE),
  );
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
    sunlitRooms: [],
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
    {
      ambientPresets: pickWorldAmbientPresets(ambient, emitters),
      ambientEmitters: emitters,
      residentModels: [],
      residents: [],
      animals: [],
      flocks: [],
    },
    { proxies: false },
  );
  assert.equal(life.group.getObjectByName('ashfoxWorldSmoke'), undefined);
  life.update(0.016, 'noon');
  const mesh = life.group.getObjectByName('ashfoxWorldParticles_puff_alpha');
  assert.ok(mesh instanceof THREE.Mesh);
  const geometry = mesh.geometry;
  assert.ok(geometry instanceof THREE.InstancedBufferGeometry);
  assert.ok(geometry.instanceCount > 0, 'chimney smoke renders through the particle runtime');
  const material = mesh.material as THREE.ShaderMaterial;
  const emitterTex = material.uniforms.uEmitterTex?.value as THREE.DataTexture;
  assert.ok(emitterTex instanceof THREE.DataTexture);
  const data = emitterTex.image.data as Float32Array;
  for (let row = 0; row < smoke.length; row += 1) {
    const base = row * 8 * 4;
    const expected = smoke[row]!;
    assert.deepEqual(
      [
        Math.round(data[base]! * 100) / 100,
        Math.round(data[base + 1]! * 100) / 100,
        Math.round(data[base + 2]! * 100) / 100,
      ],
      expected.position,
    );
    assert.ok(expected.radius !== undefined);
    assert.ok(Math.abs(data[base + 4]! - expected.radius) < 1e-5);
  }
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
    sunlitRooms: [],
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

const testAreaMasks = (hf: WorldHeightfield) => {
  const { ambient } = resolveWorldAmbient('masks.ashfox', (lookup) =>
    lookup === INDEX_PATH ? INDEX_SOURCE : (dressingSource(lookup) ?? STD_AMBIENT_SOURCE),
  );
  const { day, night } = AMBIENT_STAGE_BITS;
  const meadow = { kind: 'meadow', preset: 'firefly', stageMask: day } as const;
  const bank = { kind: 'riverbank', preset: 'firefly', stageMask: night } as const;
  const collect = (split: number, areaRules: typeof ambient.areaRules) => {
    const biomes = new Uint8Array(65 ** 2).map((_, i) =>
      testBiomes.indexOf(i % 65 < split ? 'temperate_grass' : 'riverbed'),
    );
    const heightfield = {
      ...hf,
      size: 64,
      chunkSize: 64,
      chunksPerAxis: 1,
      chunkQuads: 64,
      cellSize: 1,
      gridSize: 65,
      biomes,
      heights: new Float32Array(65 ** 2).fill(20),
    };
    return collectAmbientEmitters({
      ambient: { ...ambient, areaRules },
      heightfield,
      settlements: [],
      buildingsBySettlement: new Map(),
      sunlitRooms: [],
      pois: [],
      scatters: [],
    });
  };
  const rules = [meadow, bank];
  assert.deepEqual(
    collect(65, rules).map((e) => e.stageMask),
    [day],
  );
  assert.deepEqual(
    collect(0, rules).map((e) => e.stageMask),
    [night],
  );
  const both = collect(32, rules);
  assert.deepEqual(both, collect(32, [bank, meadow]));
  assert.deepEqual(both, collect(32, rules));
  assert.deepEqual(
    both.map((e) => [e.stageMask, e.min?.[0], e.max?.[0]]),
    [
      [day, -28, -4],
      [night, 4, 28],
    ],
  );
  assert.equal(new Set(both.map((e) => e.seed)).size, 2);
  assert.deepEqual(
    collect(32, [meadow, { ...bank, stageMask: day }]).map((e) => e.seed),
    ['area_0_0_firefly'],
  );
};

const hf = testTerrainOnly();
testAreaMasks(hf);
testChunkCoordinates(hf);
testSmokeRenderValues(hf);
console.log('ambientgeometry tests ok');
