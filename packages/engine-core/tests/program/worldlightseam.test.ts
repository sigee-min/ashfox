import { testLayer } from '../support/atlas';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, parseWorldSource } from '../../src';
import type { WorldProduct } from '../../src/compiler/world/contract';
import {
  hasLightEmittersIn,
  stampWorldArchBlocks,
} from '../../src/export/targets/gltf/world/worldArchBlocks';
import { chunkLodBlockSizes, chunkLodSteps } from '../../src/export/targets/gltf/world/worldBorder';
import { type ChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import {
  resolveCoarseFeatureSampling,
  stageCoarseFeatures,
} from '../../src/export/targets/gltf/world/worldCoarseFeatures';

import { blockLightReaches } from '../../src/export/targets/gltf/world/worldBlockLight';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  fillDownsampledColumnScratch,
  type RegionDownsample,
} from '../../src/export/targets/gltf/world/worldPyramid';
import { compileWithStdLook } from '../support/look';
import { VILLAGE_TREE_IMPORTS, testWorldTrees } from '../support/world';

/** A 5x5 open-sided hut: brick floor, clay roof, a gold block and `core` under the roof. */
const hutSource = (name: string, core: string): string => `ashfox 1
structure ${name} {
  size = (5b, 4b, 5b);
  palette {
    floor = "minecraft:stone_bricks";
    roof = "minecraft:red_terracotta";
    gold = "minecraft:gold_block";
    core = "${core}";
  }
  box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = floor; }
  box { from = (0b, 3b, 0b); to = (4b, 3b, 4b); block = roof; }
  set { at = (0b, 1b, 0b); block = gold; }
  set { at = (2b, 1b, 2b); block = core; }
}`;

const compileHut = (name: string, core: string) => {
  const file = `${name}.ashfox`;
  const unit = parseStructureSource(hutSource(name, core), file);
  const s = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    (_o, spec) => spec,
  );
  return { id: s.id, size: s.grid.size, emissiveAliases: {}, grid: s.grid };
};

const settlement = (name: string, hut: string, x: number, z: number): string =>
  `  settlement ${name} {
    at = (${x}, ${z}); radius = 12; center = none; infill = false; dressing = low;
    buildings { ${hut} as ${hut}_1 { at = (${x}, ${z}); facing = south; } }
  }`;

/** The lantern hut sits 11.5 m west of the chunk seam `x = -32`; the clay hut is far away. */
const LAMP_AT = [-43.5, -47.5] as const;
const CLAY_AT = [40.5, 40.5] as const;
const file = 'light_seam.ashfox';
const source = parseWorldSource(
  `ashfox 1
world light_seam {
${VILLAGE_TREE_IMPORTS}
  import "./lamp_hut.ashfox" as lamp_hut;
  import "./clay_hut.ashfox" as clay_hut;
  terrain { size = 128u; chunk_size = 32u; sea_level = 0; seed = 17; }
  region valley { landform = continent; at = (0, 0); radius = 62; elevation = 12; climate = temperate; }
${settlement('lamp_village', 'lamp_hut', ...LAMP_AT)}
${settlement('clay_village', 'clay_hut', ...CLAY_AT)}
}`,
  file,
);
const world = compileWithStdLook(source, {
  trees: testWorldTrees(source),
  structures: new Map([
    ['lamp_hut', compileHut('lamp_hut', 'minecraft:lantern')],
    ['clay_hut', compileHut('clay_hut', 'minecraft:red_terracotta')],
  ]),
  file,
});

const CHUNK = 32;
const hutPlacement = (i: number) => world.settlements[i]!.placements[0]!.position;
const around = ([x, , z]: readonly number[], r: number) => ({
  minX: x! - r,
  maxX: x! + r,
  minZ: z! - r,
  maxZ: z! + r,
});

/** The LOD0 volume of the chunk-sized square at `(x, z)`, stamped with architecture only. */
const fineVolume = (x: number, z: number): ChunkVoxelVolume => {
  const scratch = ensureChunkColumnScratch(null, (CHUNK + 2) ** 2);
  fillChunkColumnScratch(world, x, z, 1, CHUNK, scratch);
  const vol = buildChunkVoxelVolume(world, scratch, x, z, CHUNK, 1, 1, undefined, 1);
  stampWorldArchBlocks(vol, world);
  return vol;
};

/** Number of cells of `vol` holding `layer`. */
const cellsWith = (vol: ChunkVoxelVolume, layer: number): number =>
  vol.layers.reduce((sum, code) => sum + (code === layer + 1 ? 1 : 0), 0);

/** The LOD1 volume of the same square, pooled from fine samples (`downsampleChunkVolume`). */
const pooledVolume = (x: number, z: number): ChunkVoxelVolume => {
  const downsample: RegionDownsample = {
    mode: 'ceilMax',
    layerM: 2,
    baseStepM: 1,
  };
  const n = CHUNK / 2;
  const sampling = resolveCoarseFeatureSampling(downsample, 2, n);
  assert.equal(sampling.kind, 'fine', 'LOD1 pools fine samples');
  const scratch = ensureChunkColumnScratch(null, (n + 2) ** 2);
  fillDownsampledColumnScratch(world, x, z, 2, n, downsample, scratch);
  return stageCoarseFeatures(world, scratch, x, z, n, 2, downsample, sampling).volume;
};

/** Clay and gold have distinct layers. Only the lantern seeds the pooled light window. */
const testStampedEmitterIdentity = (): void => {
  const [lamp, clay] = [hutPlacement(0), hutPlacement(1)];
  assert.equal(hasLightEmittersIn(world, around(lamp, 4)), true, 'the lantern hut emits');
  assert.equal(hasLightEmittersIn(world, around(clay, 4)), false, 'the clay hut never emits');
  const chunkOf = (p: readonly number[]) =>
    [Math.floor(p[0]! / CHUNK) * CHUNK, Math.floor(p[2]! / CHUNK) * CHUNK] as const;
  const lampVol = fineVolume(...chunkOf(lamp));
  const clayVol = fineVolume(...chunkOf(clay));
  assert.ok(
    lampVol.subVoxels.some((sv) => sv.kind === 'lantern'),
    'LOD0 stamps the lantern',
  );
  for (const vol of [lampVol, clayVol]) {
    assert.equal(cellsWith(vol, testLayer('red_terracotta')), vol === lampVol ? 25 : 26);
    assert.equal(cellsWith(vol, testLayer('gold_block')), 1);
    assert.equal(cellsWith(vol, testLayer('glowstone')), 0);
    assert.equal(vol.lightEmitters.size, 0, 'no roof or gold cell is an emitter');
  }
  assert.ok(pooledVolume(...chunkOf(lamp)).lightEmitters.size > 0, 'LOD1 pools the lantern');
  assert.equal(pooledVolume(...chunkOf(clay)).lightEmitters.size, 0, 'pooling invents none');
};

/** `_LIGHT_ST` of every terrain vertex on the plane `x = seam`, keyed by position and normal. */
const seamBytes = (mesh: ReturnType<typeof buildVoxelRegionMesh>, seam: number) => {
  const { positions, normals, lightBake } = mesh.terrain;
  const out = new Map<string, string>();
  for (let v = 0; v < positions.length / 3; v += 1) {
    if (positions[v * 3] !== seam) continue;
    const key =
      [1, 2].map((c) => positions[v * 3 + c]).join() + `|${normals.slice(v * 3, v * 3 + 3).join()}`;
    out.set(key, lightBake!.slice(v * 4, v * 4 + 4).join());
  }
  return out;
};

/** Region meshes of the chunk at `(x, z)` for LOD `k`, as `buildChunkLods` exports them. */
const lodMesh = (product: WorldProduct, x: number, z: number, k: number) => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const downsample = {
    mode: 'ceilMax' as const,
    layerM: blocks[k]!,
    baseStepM: blocks[0]!,
  };
  return buildVoxelRegionMesh(product, x, z, CHUNK, steps[k]!, k === 0 ? {} : { downsample });
};

/** Asserts chunks `west` and `east` bake identical bytes on every vertex they share. */
const assertSeamAgrees = (k: number, west: number, z: number): number => {
  const seam = west + CHUNK;
  const a = seamBytes(lodMesh(world, west, z, k), seam);
  const b = seamBytes(lodMesh(world, seam, z, k), seam);
  let [shared, lit] = [0, 0];
  for (const [key, bytes] of b) {
    const other = a.get(key);
    if (other === undefined) continue;
    assert.equal(bytes, other, `LOD${k} seam x = ${seam} vertex ${key}`);
    shared += 1;
    if (Number(bytes.split(',')[3]) > 0) lit += 1;
  }
  assert.ok(shared > 0, `LOD${k} chunks share seam vertices at x = ${seam}`);
  return lit;
};

/**
 * Adjacent chunk exports agree on every shared vertex at every emitted LOD: across the seam the
 * lantern 11.5 m west of it lights (outside the east chunk's halo), and across the seam between
 * a seeded chunk and an unseeded one (the window gate closed).
 */
const testAdjacentChunkExportsAgree = (): void => {
  const z = Math.floor(LAMP_AT[1] / CHUNK) * CHUNK;
  const steps = chunkLodSteps(world.heightfield);
  const seeded = (x: number, k: number) =>
    blockLightReaches(world, x, z, CHUNK / steps[k]!, steps[k]!);
  for (let k = 0; k < 3; k += 1) {
    assert.deepEqual(
      [seeded(-64, k), seeded(-32, k), seeded(0, k)],
      [true, true, false],
      `LOD${k} gate`,
    );
    assert.ok(assertSeamAgrees(k, -64, z) > 0, `LOD${k}: the lamp lights the east chunk's seam`);
    assert.equal(assertSeamAgrees(k, -32, z), 0, `LOD${k}: no light reaches the unseeded seam`);
  }
};

testStampedEmitterIdentity();
testAdjacentChunkExportsAgree();
