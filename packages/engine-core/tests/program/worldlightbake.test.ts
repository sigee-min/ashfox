import { testLayer } from '../support/atlas';
import assert from 'node:assert/strict';
import { WORLD_LIGHT_BAKE } from '../../../../packages/library/sdk/spec/worldManifest';
import { blockOwnerRadius } from '../../src/export/targets/gltf/world/worldBlockLight';

import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import {
  clearVoxelLocal,
  getLayerLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import {
  faceAoRun,
  packFaceMergeKey,
  emitFaceSliceQuad,
} from '../../src/export/targets/gltf/world/worldGreedyFace';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import { attenuateSkyLightUnderLeaves } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import {
  createEmptyLeafVolume,
  leafVoxelIndex,
} from '../../src/export/targets/gltf/world/worldLeafVolume';
import {
  bakeLightField,
  sampleQuadLightBake,
  type LightBakeField,
} from '../../src/export/targets/gltf/world/worldLightBake';
import type { OwnerNeighbourhood } from '../../src/export/targets/gltf/world/worldRegionCache';
import { bakeSkyExposureField } from '../../src/export/targets/gltf/world/worldSkyExposure';
import { propagateVolumeSkyLight } from '../../src/export/targets/gltf/world/worldVolPyramid';
import { bakeVoxelBounce, createVoxelScratch } from '../../src/lighting/voxelBounce';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

const world = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world light_bake_test {
  terrain { size = 128u; chunk_size = 32u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 4; climate = temperate; blend = 0; }
}`,
    'lightbake.ashfox',
  ),
);

const RANGE = { minY: 0, maxY: 24 } as const;
const GROUND = 6;
const N = 32;
const STONE = testLayer('stone');
const RED = testLayer('terracotta');
const GLOW = testLayer('glowstone');
const LEVELS = WORLD_LIGHT_BAKE.blockLightLevels;
/** Tint step index of a neutral (unbounced) channel. */
const NEUTRAL = 0;
/** Stamp value of a glowstone cell stamped with its emissive descriptor identity. */
const LAMP = 1000;

/** World-space fixture: the atlas layer at a cell, `LAMP`, or `-1` for air. */
type Stamp = (x: number, ly: number, z: number) => number;

/** A chunk volume whose every padded cell comes from `stamp`, with sky light propagated. */
const stampVolume = (stamp: Stamp, originX: number, originZ: number, n = N): ChunkVoxelVolume => {
  const scratch = ensureChunkColumnScratch(null, (n + 2) * (n + 2));
  const vol = buildChunkVoxelVolume(world, scratch, originX, originZ, n, 1, 1, RANGE);
  assert.equal(vol.minY, 0, 'fixture volumes start at y = 0');
  for (let pz = -1; pz <= n; pz += 1) {
    for (let px = -1; px <= n; px += 1) {
      for (let ly = 0; ly < vol.height; ly += 1) {
        const layer = stamp(originX + px, ly, originZ + pz);
        if (layer === LAMP) setVoxelLocal(vol, px, ly, pz, GLOW, true, true);
        else if (layer >= 0) setVoxelLocal(vol, px, ly, pz, layer);
        else clearVoxelLocal(vol, px, ly, pz);
      }
    }
  }
  propagateVolumeSkyLight(vol, world);
  return vol;
};

/** The neighbourhood of a chunk with no neighbour chunk around it. */
const alone = (vol: ChunkVoxelVolume): OwnerNeighbourhood => ({
  vol,
  radius: 1,
  tiles: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((t) => (t === 4 ? vol : null)),
});

const levelAt = (f: LightBakeField, x: number, ly: number, z: number): number => {
  const src = f.vol;
  const col = (z - src.originZ + 1) * src.stride + (x - src.originX + 1);
  return f.block ? f.block[col * src.height + ly]! : 0;
};

/** `_LIGHT_ST` bytes of the four corners of the top face of floor cell `(x, z)`. */
const floorBytes = (f: LightBakeField, x: number, z: number): number[] => {
  const y = GROUND + 1;
  const out: number[] = [];
  const corners = [x, y, z + 1, x + 1, y, z + 1, x + 1, y, z, x, y, z];
  sampleQuadLightBake(f, corners, [0, 1, 0], out);
  return out;
};

const luma = (rgb: readonly number[]): number =>
  0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;

/** Ground, then one long room `z 1..3` and a sealed room `z 5..7` behind a 1-block wall `z = 4`. */
const roomStamp =
  (lamp: number): Stamp =>
  (x, ly, z) => {
    if (ly <= GROUND) return STONE;
    const inBox = x >= 0 && x <= 20 && z >= 0 && z <= 8 && ly <= GROUND + 5;
    if (!inBox) return -1;
    const shell = x === 0 || x === 20 || z === 0 || z === 4 || z === 8 || ly === GROUND + 5;
    if (shell) return STONE;
    return x === 1 && z === 3 && ly === GROUND + 2 ? lamp : -1;
  };

const testEnclosedRoomFalloff = (): void => {
  const field = bakeLightField(alone(stampVolume(roomStamp(LAMP), -4, -4)), world, true);
  assert.ok(field.block, 'the glowstone seeds block light');
  assert.equal(levelAt(field, 1, GROUND + 2, 3), LEVELS, 'the emitter holds the top level');
  for (let d = 1; d <= 18; d += 1) {
    const expected = Math.max(0, LEVELS - d);
    assert.equal(levelAt(field, 1 + d, GROUND + 2, 3), expected, `level ${d} blocks away`);
  }
  for (let x = 1; x <= 19; x += 1) {
    for (let z = 5; z <= 7; z += 1) {
      for (let ly = GROUND + 1; ly <= GROUND + 4; ly += 1) {
        assert.equal(levelAt(field, x, ly, z), 0, `no leak through the 1-block wall (${x}, ${z})`);
      }
    }
  }
  assert.equal(levelAt(field, 1, GROUND + 6, 3), 0, 'nothing leaks through the ceiling');
  assert.ok(floorBytes(field, 2, 3)[3]! > 0, 'the floor beside the lamp carries block light');
  const far = floorBytes(field, 18, 2).filter((_, i) => i % 4 === 3);
  assert.deepEqual(far, [0, 0, 0, 0]);
};

// A layer alone cannot seed block light without a stamped emitter.
const testLayerIdentityAndEmission = (): void => {
  const layers = [GLOW, testLayer('red_terracotta'), testLayer('torch'), testLayer('timber_trim')];
  assert.equal(new Set(layers).size, 4);
  const lit = stampVolume(roomStamp(LAMP), -4, -4);
  assert.equal(lit.lightEmitters.size, 1, 'exactly the lamp cell is an emitter');
  for (const layer of layers) {
    const dark = stampVolume(roomStamp(layer), -4, -4);
    assert.equal(dark.lightEmitters.size, 0, `layer ${layer} alone is not an emitter`);
    assert.equal(
      bakeLightField(alone(dark), world, true).block,
      null,
      `layer ${layer} floods nothing`,
    );
  }
  clearVoxelLocal(lit, 1 + 4, GROUND + 2, 3 + 4);
  assert.equal(lit.lightEmitters.size, 0, 'clearing the lamp cell drops its emitter');
};

/** A terracotta wall `x = 10` on stone ground; a stone roof shades its east side. */
const bounceStamp: Stamp = (x, ly, z) => {
  if (ly <= GROUND) return STONE;
  if (z < 0 || z > 10) return -1;
  if (x === 10 && ly <= GROUND + 4) return RED;
  return x >= 10 && x <= 16 && ly === GROUND + 5 ? STONE : -1;
};

const testRedWallBounceAndShadow = (): void => {
  const field = bakeLightField(alone(stampVolume(bounceStamp, -4, -8)), world, false);
  const lit = floorBytes(field, 9, 5).slice(4, 7);
  assert.ok(lit[0]! > NEUTRAL, 'the sunlit floor beside the red wall gets a warm bounce');
  assert.ok(lit[0]! > lit[1]! && lit[0]! > lit[2]!, 'the bounce is red-shifted');
  assert.deepEqual(floorBytes(field, 2, 5).slice(0, 3), [NEUTRAL, NEUTRAL, NEUTRAL]);
  const shade = floorBytes(field, 13, 5).slice(0, 3);
  for (let c = 0; c < 3; c += 1) assert.ok(shade[c]! <= lit[c]!, `shadow channel ${c} <= lit`);
  assert.ok(luma(shade) < luma(lit), 'the floor deep under the roof is darker than in the sun');
  const y0 = GROUND + 1;
  const [westFace, eastFace]: number[][] = [[], []];
  const west = [10, y0, 6, 10, y0, 5, 10, y0 + 1, 5, 10, y0 + 1, 6];
  sampleQuadLightBake(field, west, [-1, 0, 0], westFace);
  const east = [11, y0, 5, 11, y0, 6, 11, y0 + 1, 6, 11, y0 + 1, 5];
  sampleQuadLightBake(field, east, [1, 0, 0], eastFace);
  for (let c = 0; c < 3; c += 1) {
    assert.ok(eastFace[c]! <= westFace[c]!, `shadow-side wall channel ${c} <= lit side`);
  }
};

/**
 * Identical solids, different sky exposure: a leaf canopy over the red wall's sunlit side
 * attenuates the propagated `skyLight`, and the bounce tint follows it.
 */
const testCanopyShadesTheBounce = (): void => {
  const open = stampVolume(bounceStamp, -4, -8);
  const shaded = stampVolume(bounceStamp, -4, -8);
  const leaves = createEmptyLeafVolume(shaded);
  for (let x = 4; x <= 9; x += 1) {
    for (let z = 0; z <= 10; z += 1) {
      const [px, pz] = [x - shaded.originX + 1, z - shaded.originZ + 1];
      for (let ly = GROUND + 7; ly <= GROUND + 9; ly += 1) {
        leaves.cells[leafVoxelIndex(leaves, px, ly, pz)] = 1;
        leaves.count += 1;
      }
    }
  }
  attenuateSkyLightUnderLeaves(shaded, leaves);
  assert.equal(Buffer.compare(Buffer.from(open.layers), Buffer.from(shaded.layers)), 0);
  const sun = floorBytes(bakeLightField(alone(open), world, false), 9, 5).slice(4, 7);
  const canopy = floorBytes(bakeLightField(alone(shaded), world, false), 9, 5).slice(4, 7);
  assert.ok(luma(canopy) < luma(sun), 'the canopy floor gets less bounce than the open floor');
};

/** The bake writes exact corner samples and splits greedy quads along exact-affine boundaries. */
const testEmittedCornerSamples = (): void => {
  const surface = 255 | (1 << 20) | (3 << 21);
  const strip = faceAoRun(surface | (1 << 8) | (2 << 11) | (3 << 14) | (1 << 17));
  assert.ok(strip);
  assert.equal(strip.keyAt(1, 0), surface | (2 << 8) | (3 << 11) | (5 << 14) | (3 << 17));
  assert.equal(strip.keyAt(1, 1), null, 'a non-affine AO strip cannot grow in both axes');
  assert.equal(strip.mergedKey(2, 1), surface | (1 << 8) | (3 << 11) | (5 << 14) | (1 << 17));
  const lamped: Stamp = (x, ly, z) => {
    const room = roomStamp(LAMP)(x, ly, z);
    return room !== -1 || ly <= GROUND ? room : bounceStamp(x + 12, ly, z);
  };
  const vol = stampVolume(lamped, -4, -4);
  const field = bakeLightField(alone(vol), world, true);
  const exposure = bakeSkyExposureField(vol, world);
  const buf = createTerrainMeshBuffers();
  const disabled = createTerrainMeshBuffers();
  buf.lightSampler = (corners, normal, out) => sampleQuadLightBake(field, corners, normal, out);
  emitBitboardGreedyMesh(vol, world, disabled, 8, true, exposure);
  emitBitboardGreedyMesh(vol, world, buf, 8, true, exposure, field);
  assert.ok(buf.positions.length > disabled.positions.length, 'exact-affine key splits quads');
  assert.equal(buf.lightBake!.length, (buf.positions.length / 3) * 4);
  let [merged, lit, red] = [0, 0, 0];
  for (let q = 0; q < buf.positions.length / 12; q += 1) {
    const corners = buf.positions.slice(q * 12, q * 12 + 12);
    const normal = [0, 1, 2].map((i) => buf.normals[q * 12 + i]!) as [number, number, number];
    const own: number[] = [];
    sampleQuadLightBake(field, corners, normal, own);
    const bytes = buf.lightBake!.slice(q * 16, q * 16 + 16);
    assert.deepEqual(bytes, own, `quad ${q}`);
    if (corners.slice(0, 3).some((v, i) => Math.abs(corners[i + 3]! - v) > 1)) {
      merged += 1;
      for (let ch = 0; ch < 4; ch += 1) {
        assert.equal(bytes[ch]! + bytes[8 + ch]!, bytes[4 + ch]! + bytes[12 + ch]!, `quad ${q}`);
      }
    }
    if (bytes.some((b, i) => i % 4 === 3 && b > 0)) lit += 1;
    if (bytes[0]! > NEUTRAL) red += 1;
  }
  assert.ok(merged > 0 && lit > 0 && red > 0, 'merged, lamp-lit and red-bounce quads exist');
};

/** A stamped emitter two owner tiles west must seed the same full-reach flood. */
const testFarStampedOwner = (): void => {
  const stamp: Stamp = (x, y, z) =>
    y <= GROUND ? STONE : x === -11 && y === GROUND + 2 && z === -4 ? LAMP : -1;
  const n = 8;
  const radius = blockOwnerRadius(n, 1);
  const side = radius * 2 + 1;
  const vol = stampVolume(stamp, 0, -8, n);
  const tiles = new Array<ChunkVoxelVolume | null>(side * side).fill(null);
  const center = radius * side + radius;
  tiles[center] = vol;
  tiles[center - 1] = stampVolume(stamp, -8, -8, n);
  tiles[center - 2] = stampVolume(stamp, -16, -8, n);
  const field = bakeLightField({ vol, radius, tiles }, world, true);
  assert.equal(levelAt(field, 0, GROUND + 2, -4), LEVELS - 11);
  assert.equal(levelAt(field, -1, GROUND + 2, -4), LEVELS - 10);
};

testEnclosedRoomFalloff();
testLayerIdentityAndEmission();
testRedWallBounceAndShadow();
testCanopyShadesTheBounce();
testEmittedCornerSamples();
testFarStampedOwner();

const wallReads = (h: number, descending: boolean): number => {
  const height = h + 1;
  const cells = new Uint8Array(height * 2);
  cells.fill(1, 0, height + 1); // Solid wall and the adjacent column's floor.
  let reads = 0;
  const materials = new Proxy(cells, {
    get(target, key) {
      if (Number(key) >= height) reads += 1;
      return Reflect.get(target, key);
    },
  });
  const sampler = bakeVoxelBounce({
    size: [2, height, 1],
    columnAt: (x, z) =>
      x === 1 && z === 0
        ? { materials, sky: [], width: 2, depth: 1, height, x, z, y0: 0, base: height }
        : undefined,
    skyAt: () => 255,
    blockAt: () => 0,
    albedo: [1, 0, 0],
    groundAlbedo: [0, 0, 0],
  });
  for (let i = 1; i <= h; i += 1) {
    const y = descending ? height - i : i;
    assert.equal(sampler.latticeRgba(1, y, 0, 5), 2);
  }
  return reads;
};

const testShaftGround = (): void => {
  const high = 65537;
  const scratch = createVoxelScratch(high);
  const albedo = new Float32Array(high * 3);
  albedo[0] = 1;
  albedo[(high - 1) * 3 + 1] = 1;
  const materials = Uint32Array.of(1, 0, 0, 0, 0, high, 0, 0, 0, 0);
  const emptyOwner = new Uint32Array(10);
  const bake = () =>
    bakeVoxelBounce(
      {
        size: [2, 8, 1],
        columnAt: (x, z) =>
          (x === 0 || x === 1) && z === 0
            ? {
                materials: x === 0 ? materials : emptyOwner,
                sky: [],
                width: 1,
                depth: 1,
                height: 10,
                x: 0,
                z,
                y0: -2,
                base: 0,
              }
            : undefined,
        skyAt: () => 255,
        blockAt: () => 3,
        albedo,
        groundAlbedo: [0, 0, 1],
      },
      scratch,
    );
  const first = bake();
  assert.equal(first.latticeRgba(0, 7, 0, 5), 0x06000200);
  assert.equal(first.latticeRgba(1, 7, 0, 5), 0x06020000);
  assert.equal(first.latticeRgba(0, 1, 0, 5), 0x06000002);
  assert.equal(first.latticeRgba(0, 5, 0, 5), 0x06000200);
  materials.fill(0);
  const second = bake();
  assert.throws(() => first.latticeRgba(0, 7, 0, 5), /newer/);
  assert.equal(second.latticeRgba(0, 7, 0, 5), 0x06020000);
  assert.equal(second.latticeRgba(0, -2, 0, 5), 0x06020000);
  assert.equal(second.latticeRgba(0, -3, 0, 5), 0);
};

testShaftGround();
for (const descending of [false, true]) {
  const small = wallReads(64, descending);
  const large = wallReads(128, descending);
  assert.ok(
    small > 0 && large <= 2 * small + 2 && large <= 4 * 128,
    JSON.stringify({ descending, small, large }),
  );
}

// The volume reserves byte zero for air. Even the last solid layer must leave AO intact.
{
  const vol = stampVolume(() => -1, 0, 0, 4);
  const exposure = bakeSkyExposureField(vol, world);
  const keys = new Set<number>();
  for (let layer = 0; layer < 255; layer++) {
    setVoxelLocal(vol, 1, 1, 1, layer);
    const saved = getLayerLocal(vol, 1, 1, 1);
    assert.equal(saved, layer);
    const key = packFaceMergeKey(vol, 1, 1, 1, 0, saved, 8, exposure);
    keys.add(key);
    assert.equal(key & 255, layer + 1);
    const buffer = createTerrainMeshBuffers();
    emitFaceSliceQuad(vol, world, buffer, 0, 1, 1, 1, 1, 1, key, 8);
    const expected =
      layer === testLayer('arch_glass') || layer === testLayer('arch_window_glow')
        ? testLayer('arch_iron')
        : layer;
    for (let v = 0; v < 4; v++)
      assert.equal(Math.round(Math.fround(buffer.uv1![2 * v + 1]!) * 255), expected);
  }
  assert.equal(keys.size, 255);
}
