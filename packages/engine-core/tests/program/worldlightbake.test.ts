import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_BAKE_ATTRIBUTE,
} from '../../../../library/sdk/spec/worldManifest';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { chunkLodBlockSizes, chunkLodSteps } from '../../src/export/targets/gltf/world/worldBorder';
import {
  blockLightReaches,
  blockOwnerRadius,
} from '../../src/export/targets/gltf/world/worldBlockLight';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import {
  createTerrainMeshBuffers,
  type TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import {
  clearVoxelLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  buildWorldTerrainTextures,
  encodeChunkHeightBin,
} from '../../src/export/targets/gltf/world/worldChunk';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { faceAoRun } from '../../src/export/targets/gltf/world/worldGreedyFace';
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
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { compileShowcaseWorld } from '../support/showworld';
import { buildSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { parseGlb, readAccessorBytes } from './blockglb';

const gltfValidator = createRequire(__filename)('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number; readonly numWarnings: number } }>;
};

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
const STONE = resolveAnyTileLayer('stone');
const RED = resolveAnyTileLayer('terracotta');
const GLOW = resolveAnyTileLayer('glowstone');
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
/** `_LIGHT_BAKE` bytes of the four corners of the top face of floor cell `(x, z)`. */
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

/**
 * Glowstone shares its atlas layer with clay roofs, gold and copper (`arch_roof_clay`) and torches
 * share `arch_timber_trim` with timber trim: only the stamped descriptor identity seeds light.
 */
const testAliasedLayersDoNotEmit = (): void => {
  assert.equal(resolveAnyTileLayer('red_terracotta'), GLOW, 'clay roofs alias glowstone');
  assert.equal(resolveAnyTileLayer('torch'), resolveAnyTileLayer('timber_trim'));
  const lit = stampVolume(roomStamp(LAMP), -4, -4);
  assert.equal(lit.lightEmitters.size, 1, 'exactly the lamp cell is an emitter');
  for (const layer of [GLOW, resolveAnyTileLayer('timber_trim')]) {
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
  const surface = 1 | (1 << 19) | (3 << 20);
  const strip = faceAoRun(surface | (1 << 7) | (2 << 10) | (3 << 13) | (1 << 16));
  assert.ok(strip);
  assert.equal(strip.keyAt(1, 0), surface | (2 << 7) | (3 << 10) | (5 << 13) | (3 << 16));
  assert.equal(strip.keyAt(1, 1), null, 'a non-affine AO strip cannot grow in both axes');
  assert.equal(strip.mergedKey(2, 1), surface | (1 << 7) | (3 << 10) | (5 << 13) | (1 << 16));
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

const compareAccessor = (
  a: ReturnType<typeof parseGlb>,
  b: ReturnType<typeof parseGlb>,
  first: number,
  second: number,
  label: string,
): void => {
  const [x, y] = [a.doc.accessors[first]!, b.doc.accessors[second]!];
  assert.deepEqual(
    [x.type, x.componentType, x.normalized, x.count],
    [y.type, y.componentType, y.normalized, y.count],
  );
  const [ba, bb] = [
    readAccessorBytes(a.doc, a.bin, first),
    readAccessorBytes(b.doc, b.bin, second),
  ];
  assert.equal(Buffer.compare(ba, bb), 0, label);
};

const compareChunkStreams = (disabled: Uint8Array, enabled: Uint8Array): void => {
  const [a, b] = [parseGlb(disabled), parseGlb(enabled)];
  assert.deepEqual(a.doc.nodes, b.doc.nodes);
  assert.equal(a.doc.meshes.length, b.doc.meshes.length);
  let [baked, baseTris, splitTris] = [0, 0, 0];
  a.doc.meshes.forEach((mesh, m) => {
    const other = b.doc.meshes[m]!;
    assert.equal(mesh.primitives.length, other.primitives.length);
    mesh.primitives.forEach((p, i) => {
      const q = other.primitives[i]!;
      assert.equal(p.attributes[WORLD_LIGHT_BAKE_ATTRIBUTE], undefined);
      const { [WORLD_LIGHT_BAKE_ATTRIBUTE]: light, ...attrs } = q.attributes;
      assert.deepEqual(Object.keys(attrs).sort(), Object.keys(p.attributes).sort());
      const isTerrain = mesh.extras?.ashfoxRole === 'terrain';
      assert.equal(light !== undefined, isTerrain || mesh.extras?.ashfoxRole === 'leaf_shell');
      if (light !== undefined) {
        baked += 1;
        const acc = b.doc.accessors[light]!;
        assert.equal(acc.count, b.doc.accessors[q.attributes.POSITION!]!.count);
        assert.deepEqual([acc.type, acc.componentType, acc.normalized], ['VEC4', 5121, true]);
      }
      if (isTerrain) {
        baseTris += a.doc.accessors[p.indices!]!.count / 3;
        splitTris += b.doc.accessors[q.indices!]!.count / 3;
        return;
      }
      compareAccessor(a, b, p.indices!, q.indices!, `mesh ${m}/${i} indices`);
      for (const [k, idx] of Object.entries(p.attributes))
        compareAccessor(a, b, idx, attrs[k]!, `mesh ${m}/${i} ${k}`);
    });
  });
  assert.ok(baked >= 3 && splitTris >= baseTris);
  const growth = (splitTris - baseTris) / Math.max(1, baseTris);
  assert.ok(growth <= 0.12, `quad growth <= 12%: ${baseTris} -> ${splitTris}`);
};

/** Real camera-containing showcase chunks exercise welding and the final meshopt streams. */
const testShowcasePartition = (): void => {
  for (const [id, cx, cz] of [
    ['metro_crossing', 2, 3],
    ['thornhold_basin', 2, 2],
  ] as const) {
    const product = compileShowcaseWorld(id);
    const hf = product.heightfield;
    const [x, z] = [cx, cz].map((c) => c * hf.chunkSize - hf.size / 2) as [number, number];
    const heights = encodeChunkHeightBin(product, x, z);
    const build = (bake: boolean) =>
      buildSingleChunkGlb(product, cx, cz, x, z, heights.min, heights.max, [], undefined, bake)
        .glbBytes;
    compareChunkStreams(build(false), build(true));
  }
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

/** A legal 8m-chunk world, flattened to isolate light travel from terrain relief. */
const smallChunkWorld = (): WorldProduct => {
  const product = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world small_light {
  terrain { size = 64u; chunk_size = 8u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 8; climate = temperate; blend = 0; }
}`,
      'small_light.ashfox',
    ),
  );
  const hf = product.heightfield;
  return {
    ...product,
    heightfield: {
      ...hf,
      heights: hf.heights.slice().fill(8),
      heightMin: 8,
      heightMax: 8,
      waterLevel: hf.waterLevel.slice().fill(-1e6),
    },
    worldState: {
      ...product.worldState,
      nightLights: [
        {
          id: 'distant_lantern',
          sourceKind: 'poi',
          fixture: 'door_lantern',
          position: [-10.5, 8.5, -4.5],
          color: '#ffb060',
          radius: 15,
          intensity: 1,
        },
      ],
    },
  };
};

/** Exact encoded top-face samples at the east/west seam, keyed by world position. */
const topSeam = (buf: TerrainMeshBuffers): Map<string, string> => {
  const result = new Map<string, string>();
  for (let v = 0; v < buf.positions.length / 3; v += 1) {
    const [x, y, z] = buf.positions.slice(v * 3, v * 3 + 3);
    if (x !== 0 || buf.normals[v * 3 + 1] !== 1) continue;
    const key = `${y},${z}`;
    const bytes = buf.lightBake!.slice(v * 4, v * 4 + 4).join();
    if (result.has(key)) assert.equal(bytes, result.get(key), `same-chunk vertex ${key}`);
    result.set(key, bytes);
  }
  return result;
};

const assertSmallChunkSeam = (product: WorldProduct, tier: number): void => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const step = steps[tier]!;
  const n = Math.round(hf.chunkSize / step);
  assert.ok(blockOwnerRadius(n, step) > 1, `LOD${tier}: requires a wider owner window`);
  assert.ok(blockLightReaches(product, 0, -8, n, step), `LOD${tier}: distant light opens gate`);
  const mesh = (x: number) =>
    buildVoxelRegionMesh(
      product,
      x,
      -8,
      hf.chunkSize,
      step,
      tier === 0
        ? {}
        : {
            downsample: { mode: 'ceilMax', layerM: blocks[tier]!, baseStepM: blocks[0]! },
          },
    );
  const west = topSeam(mesh(-8).terrain);
  const east = topSeam(mesh(0).terrain);
  let lit = 0;
  for (const [key, bytes] of east) {
    if (!west.has(key)) continue;
    assert.equal(bytes, west.get(key), `LOD${tier}: seam vertex ${key}`);
    if (Number(bytes.split(',')[3]) > 0) lit += 1;
  }
  assert.ok(lit > 0, `LOD${tier}: light from a non-adjacent owner reaches shared vertices`);
};

const testSmallChunkReach = (): void => {
  const product = smallChunkWorld();
  assert.equal(product.heightfield.chunkSize, 8);
  assert.equal(product.heightfield.chunksPerAxis, 8);
  for (const tier of [0, 1, 2]) assertSmallChunkSeam(product, tier);
  // Actual chunk export exercises every LOD, including the seeded receiving chunk two owners away.
  for (const cx of [3, 4]) {
    const json = parseGlb(buildWorldChunkArtifact(product, cx, 3).glbBytes).doc;
    const terrain = json.meshes.filter((m) => m.extras?.ashfoxRole === 'terrain');
    assert.equal(terrain.length, 3);
    for (const mesh of terrain) {
      const attr = mesh.primitives[0]?.attributes[WORLD_LIGHT_BAKE_ATTRIBUTE];
      assert.ok(attr !== undefined);
      assert.deepEqual(
        [json.accessors[attr]!.type, json.accessors[attr]!.componentType],
        ['VEC4', 5121],
      );
    }
  }
};

const testChunkGlbCarriesLightBake = async (): Promise<void> => {
  const first = buildWorldChunkArtifact(world, 1, 1);
  const second = buildWorldChunkArtifact(world, 1, 1);
  assert.equal(Buffer.compare(first.glbBytes, second.glbBytes), 0, 'two builds are identical');
  const json = parseGlb(first.glbBytes).doc;
  const terrain = json.meshes.find((m) => m.extras?.ashfoxRole === 'terrain');
  const attr = terrain?.primitives[0]?.attributes[WORLD_LIGHT_BAKE_ATTRIBUTE];
  assert.ok(attr !== undefined, 'chunk terrain carries _LIGHT_BAKE');
  const acc = json.accessors[attr]!;
  assert.deepEqual([acc.type, acc.componentType, acc.normalized], ['VEC4', 5121, true]);
  const textures = new Map(
    buildWorldTerrainTextures().map((t) => [t.path.replace(/^chunks\//, ''), t.bytes]),
  );
  const report = await gltfValidator.validateBytes(first.glbBytes, {
    externalResourceFunction: async (uri: string) => {
      const bytes = textures.get(uri);
      if (!bytes) throw new Error(`Missing external resource ${uri}`);
      return bytes;
    },
  });
  assert.deepEqual([report.issues.numErrors, report.issues.numWarnings], [0, 0]);
};

testEnclosedRoomFalloff();
testAliasedLayersDoNotEmit();
testRedWallBounceAndShadow();
testCanopyShadesTheBounce();
testEmittedCornerSamples();
testShowcasePartition();
testFarStampedOwner();
testSmallChunkReach();
const pending = testChunkGlbCarriesLightBake();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
