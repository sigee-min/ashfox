import { testLayer, testGlassLayer } from '../support/atlas';
import { surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { district } from '../support/district';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { checkWorldChunkByteBudget } from '../../src/audit/world/chunkPerf';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { weldPrimitiveGeometry } from '../../src/export/targets/gltf/mesh/weld';

import {
  createTerrainMeshBuffers,
  type TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import { buildWorldTerrainTextures } from '../../src/export/targets/gltf/world/worldChunk';
import {
  addSubVoxelLocal,
  clearVoxelLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import { emitChunkArchFace } from '../../src/export/targets/gltf/world/worldArchTrims';
import { emitWorldGlass } from '../../src/export/targets/gltf/world/worldWindows';
import {
  airCellSkyExposure,
  bakeSkyExposureField,
  faceSkyExposureSampler,
  lazySeamRing,
  SKY_EXPOSURE_MAX,
  type SkyExposureField,
} from '../../src/export/targets/gltf/world/worldSkyExposure';
import { emitChunkSubVoxels } from '../../src/export/targets/gltf/world/worldSubVoxel';
import { parseWorldSource } from '../../src/project/world';
import { parseGlb, readAccessor } from './blockglb';
import { compileTestWorld } from '../support/world';

const gltfValidator = createRequire(__filename)('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options?: { externalResourceFunction?: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number; readonly numWarnings: number } }>;
};

const N = 16;
const GROUND = 8;
const ROOF = GROUND + 5;
/** House walls `x ∈ [-5, 4]`, `z ∈ [2, 11]`; the roof overhangs one voxel on every side. */
const WALL = { x0: -5, x1: 4, z0: 2, z1: 11 } as const;
const DOOR_X = 2;
const STONE = testLayer('arch_stone_brick');

const world = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world sky_exposure_test {
  terrain { size = 64u; chunk_size = 32u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 4; climate = temperate; blend = 0; }
}`,
    'skyexposure.ashfox',
  ),
);

const insideWalls = (x: number, z: number): boolean =>
  x >= WALL.x0 && x <= WALL.x1 && z >= WALL.z0 && z <= WALL.z1;
const underRoof = (x: number, z: number): boolean =>
  x >= WALL.x0 - 1 && x <= WALL.x1 + 1 && z >= WALL.z0 - 1 && z <= WALL.z1 + 1;
const isWall = (x: number, z: number): boolean =>
  insideWalls(x, z) && (x === WALL.x0 || x === WALL.x1 || z === WALL.z0 || z === WALL.z1);

const FIXTURE_RANGE = { minY: 0, maxY: 24 } as const;

/** Stamps flat ground, a walled house with a north doorway, and a roof whose x ∈ {-1, 0} strip is stairs. */
const buildHouseChunk = (originX: number, originZ = -2, n = N): ChunkVoxelVolume => {
  const scratch = ensureChunkColumnScratch(null, (n + 2) * (n + 2));
  const vol = buildChunkVoxelVolume(world, scratch, originX, originZ, n, 1, 1, FIXTURE_RANGE);
  assert.ok(vol.height > ROOF + 2, 'fixture volume is tall enough for the roof');
  for (let pz = -1; pz <= n; pz += 1) {
    for (let px = -1; px <= n; px += 1) {
      for (let ly = 0; ly < vol.height; ly += 1) {
        if (ly <= GROUND) setVoxelLocal(vol, px, ly, pz, STONE);
        else clearVoxelLocal(vol, px, ly, pz);
      }
      const [x, z] = [originX + px, originZ + pz];
      for (let ly = GROUND + 1; ly < ROOF && isWall(x, z); ly += 1) {
        const doorway = z === WALL.z0 && x === DOOR_X && ly <= GROUND + 2;
        if (!doorway) setVoxelLocal(vol, px, ly, pz, STONE, true);
      }
      if (!underRoof(x, z)) continue;
      if (x === -1 || x === 0) {
        addSubVoxelLocal(vol, {
          ...{ x: px, y: ROOF, z: pz, kind: 'stair', layer: STONE, facing: 0 },
          ...{ half: 'bottom', connMask: 0 },
        });
      } else setVoxelLocal(vol, px, ROOF, pz, STONE, true);
    }
  }
  addSubVoxelLocal(vol, {
    ...{ x: -3 - originX, y: GROUND + 1, z: 7 - originZ, kind: 'slab', layer: STONE, facing: 0 },
    ...{ half: 'bottom', connMask: 0 },
  });
  return vol;
};

// Read a sheltered cell at the exposed west rim and compare mesh, seams and GLB against it.
const rim = buildHouseChunk(WALL.x0 - N);
const dampLevel = airCellSkyExposure(
  rim,
  bakeSkyExposureField(rim, world),
  N - 1,
  GROUND + 1,
  WALL.z0 + 2,
);
assert.ok(dampLevel > 0 && dampLevel < SKY_EXPOSURE_MAX);

/** Expected floor exposure level: open ground is wet, the eave ring is damp, indoors is dry. */
const expectedFloorLevel = (x: number, z: number): number => {
  if (!underRoof(x, z)) return SKY_EXPOSURE_MAX;
  return insideWalls(x, z) ? 0 : dampLevel;
};

interface FloorQuad {
  readonly level: number;
  readonly cells: readonly (readonly [number, number])[];
}

/** Rounded `_SKY_EDGE.y` levels of every quad whose normal matches `normal`. */
const quadLevels = (buf: TerrainMeshBuffers, normal: readonly number[]): number[] => {
  const out: number[] = [];
  for (let q = 0; q < buf.positions.length / 12; q += 1) {
    if (normal.some((v, i) => buf.normals[q * 12 + i] !== v)) continue;
    out.push(Math.round(buf.skyExposure![q * 4]! * SKY_EXPOSURE_MAX));
  }
  return out;
};

const floorQuads = (buf: TerrainMeshBuffers, floorY: number): FloorQuad[] => {
  const out: FloorQuad[] = [];
  for (let q = 0; q < buf.positions.length / 12; q += 1) {
    const p = buf.positions.slice(q * 12, q * 12 + 12);
    if (buf.normals[q * 12 + 1] !== 1 || [1, 4, 7, 10].some((i) => p[i] !== floorY)) continue;
    const levels = buf.skyExposure!.slice(q * 4, q * 4 + 4).map((v) => v * SKY_EXPOSURE_MAX);
    assert.ok(
      levels.every((v) => v === levels[0]),
      'a merged quad carries one exposure level on all four vertices',
    );
    const xs = [p[0]!, p[3]!, p[6]!, p[9]!];
    const zs = [p[2]!, p[5]!, p[8]!, p[11]!];
    const cells: (readonly [number, number])[] = [];
    for (let x = Math.min(...xs); x < Math.max(...xs); x += 1) {
      for (let z = Math.min(...zs); z < Math.max(...zs); z += 1) cells.push([x, z]);
    }
    out.push({ level: Math.round(levels[0]!), cells });
  }
  return out;
};

const assertHouseExposure = (vol: ChunkVoxelVolume, field: SkyExposureField): void => {
  const buf = createTerrainMeshBuffers();
  emitBitboardGreedyMesh(vol, world, buf, 8, true, field);
  const floorY = vol.minY + (GROUND + 1) * vol.stepY;
  const quads = floorQuads(buf, floorY);
  assert.ok(quads.length > 0, 'floor quads are emitted');
  const seen = new Map<number, number>();
  for (const q of quads) {
    for (const [x, z] of q.cells) {
      assert.equal(
        q.level,
        expectedFloorLevel(x, z),
        `floor cell (${x}, ${z}) at y=${floorY} in chunk ${vol.originX}: no dry/wet merge bleed`,
      );
      seen.set(q.level, (seen.get(q.level) ?? 0) + 1);
    }
  }
  for (const level of [0, dampLevel, SKY_EXPOSURE_MAX]) {
    assert.ok((seen.get(level) ?? 0) > 0, `chunk ${vol.originX} floor has level ${level} cells`);
  }
  const subs = createTerrainMeshBuffers();
  emitChunkSubVoxels(vol, world, subs, field);
  const subLevels = new Set(subs.skyExposure!.map((v) => Math.round(v * SKY_EXPOSURE_MAX)));
  assert.ok(subLevels.has(SKY_EXPOSURE_MAX), 'roof stairs under open sky are wet');
  const roof = createTerrainMeshBuffers();
  // Stairs over a wall rest on it: their hidden underside reuses the top level.
  const stairs = vol.subVoxels.filter(
    (sv) => sv.kind === 'stair' && !isWall(vol.originX + sv.x, vol.originZ + sv.z),
  );
  emitChunkSubVoxels({ ...vol, subVoxels: stairs }, world, roof, field);
  assert.deepEqual(new Set(quadLevels(roof, [0, 1, 0])), new Set([SKY_EXPOSURE_MAX]));
  const ceilings = new Set(quadLevels(roof, [0, -1, 0]));
  assert.ok(!ceilings.has(SKY_EXPOSURE_MAX), 'roof stair undersides are never wet');
  assert.ok(ceilings.has(0), 'roof stair ceilings over the interior are bone dry');
  if (vol.originX < 0) assert.ok(subLevels.has(0), 'an indoor slab is bone dry');
  assert.ok(
    subs.skyAccess!.every((v) => v === 1),
    '_SKY_EDGE.x stays cave-only: roofs never attenuate it',
  );
};

const testHouseAcrossTwoChunks = (): void => {
  const a = buildHouseChunk(-N);
  const b = buildHouseChunk(0);
  const fa = bakeSkyExposureField(a, world);
  const fb = bakeSkyExposureField(b, world);
  for (let pz = 0; pz < fa.stride; pz += 1) {
    assert.equal(
      fa.roofs[pz * fa.stride + (N + 1)],
      fb.roofs[pz * fb.stride + 1],
      `halo roof row ${pz} of chunk A matches chunk B's core (stair roofs included)`,
    );
    assert.equal(fb.roofs[pz * fb.stride], fa.roofs[pz * fa.stride + N]);
  }
  assertHouseExposure(a, fa);
  assertHouseExposure(b, fb);
};

const addSub = (
  vol: ChunkVoxelVolume,
  x: number,
  y: number,
  z: number,
  kind: 'slab' | 'fence' | 'pane',
  half: 'bottom' | 'top' = 'bottom',
): void =>
  addSubVoxelLocal(vol, {
    ...{ x: x - vol.originX, y, z: z - vol.originZ, kind, facing: 0 },
    layer: kind === 'pane' ? testGlassLayer : STONE,
    ...(kind === 'pane' ? { frameLayer: STONE } : {}),
    ...{ half, connMask: 0 },
  });

/** A top-half slab bridge deck in open sky: wet on top, dry (damp at its rim) underneath. */
const testDeckFacesSplitTopAndUnderside = (): void => {
  const vol = buildHouseChunk(0);
  for (let x = 8; x <= 12; x += 1) {
    for (let z = 4; z <= 8; z += 1) addSub(vol, x, GROUND + 3, z, 'slab', 'top');
  }
  const field = bakeSkyExposureField(vol, world);
  const deck = { ...vol, subVoxels: vol.subVoxels.filter((sv) => sv.half === 'top') };
  const subs = createTerrainMeshBuffers();
  emitChunkSubVoxels(deck, world, subs, field);
  const top = quadLevels(subs, [0, 1, 0]);
  assert.ok(top.length > 0 && top.every((v) => v === SKY_EXPOSURE_MAX), 'deck top is wet');
  const under = new Set(quadLevels(subs, [0, -1, 0]));
  assert.deepEqual(under, new Set([0, dampLevel]), 'deck underside: dry core, damp rim');
};

/** A cave-masked column under open sky stays dry; the adjacent open ground stays wet. */
const testCaveMaskBeforeKeyPacking = (): void => {
  const cx = 10;
  const cz = 8;
  const cave = {
    openings: [],
    chambers: [],
    portals: [],
    segments: [{ center: [cx, GROUND + 2, cz], radius: 0.8, floorY: GROUND, ceilingY: GROUND + 2 }],
  };
  const caveWorld = { ...world, caves: [cave] } as unknown as WorldProduct;
  const vol = buildHouseChunk(0);
  const field = bakeSkyExposureField(vol, caveWorld);
  const masked = (x: number, z: number) => Math.hypot(x + 0.5 - cx, z + 0.5 - cz) <= 0.8 + 1.2;
  const buf = createTerrainMeshBuffers();
  emitBitboardGreedyMesh(vol, caveWorld, buf, 8, true, field);
  let [dry, wet] = [0, 0];
  for (const q of floorQuads(buf, vol.minY + (GROUND + 1) * vol.stepY)) {
    for (const [x, z] of q.cells) {
      if (underRoof(x, z)) continue;
      assert.equal(q.level, masked(x, z) ? 0 : SKY_EXPOSURE_MAX, `cave mask at (${x}, ${z})`);
      if (masked(x, z)) dry += 1;
      else wet += 1;
    }
  }
  assert.ok(dry > 0 && wet > 0, 'the fixture covers both cave and open floor');
  const [lx, lz] = [cx - vol.originX, cz - vol.originZ];
  const beside = airCellSkyExposure(vol, field, lx + 3, GROUND + 1, lz);
  assert.equal(beside, SKY_EXPOSURE_MAX, 'outdoor air beside the opening stays wet');
  assert.equal(airCellSkyExposure(vol, field, lx, GROUND + 1, lz), 0, 'cave air under a shaft');
};

/**
 * The west wall `x = -5` is chunk B's first core column, its overhang `x = -6` is B's halo, and
 * open sky at `x = -7` lies beyond it: both chunks must agree that the overhang air is damp.
 */
const testLateralEaveAtSeam = (): void => {
  const b = buildHouseChunk(WALL.x0);
  const a = buildHouseChunk(WALL.x0 - N);
  const ring = lazySeamRing(() => {
    const wide = buildHouseChunk(WALL.x0 - 2, -4, N + 4);
    return { vol: wide, field: bakeSkyExposureField(wide, world), offset: 2 };
  });
  const fb = bakeSkyExposureField(b, world, ring);
  const fa = bakeSkyExposureField(a, world);
  for (let z = WALL.z0; z <= WALL.z1; z += 1) {
    for (let ly = GROUND + 1; ly < ROOF; ly += 1) {
      const fromB = airCellSkyExposure(b, fb, -1, ly, z + 2);
      assert.equal(fromB, airCellSkyExposure(a, fa, N - 1, ly, z + 2), `seam (${z}, ${ly})`);
      assert.equal(fromB, dampLevel, 'overhang air beside open sky is damp');
    }
  }
  const buf = createTerrainMeshBuffers();
  emitBitboardGreedyMesh(b, world, buf, 8, true, fb);
  const west = quadLevels(buf, [-1, 0, 0]);
  assert.ok(west.includes(dampLevel), 'the west wall face under the eave is damp');
};

/** Replacing a sheltering slab with a fence drops its roof, in the core and in the halo. */
const testFinalOccupancyDropsStaleShelter = (): void => {
  const vol = buildHouseChunk(0);
  for (const z of [6, -3]) {
    addSub(vol, 10, GROUND + 2, z, 'slab');
    addSub(vol, 10, GROUND + 2, z, 'fence');
  }
  addSub(vol, 12, GROUND + 2, -3, 'slab');
  const field = bakeSkyExposureField(vol, world);
  const col = (x: number, z: number) => (z - vol.originZ + 1) * field.stride + x - vol.originX + 1;
  assert.equal(field.roofs[col(10, 6)], GROUND, 'core: a replaced slab no longer roofs its column');
  assert.equal(field.roofs[col(10, -3)], GROUND, 'halo: a replaced slab no longer roofs');
  assert.equal(field.roofs[col(12, -3)], GROUND + 2, 'halo: a final slab still roofs');
};

/** Opaque trim and window mullions carry the exposure of the air they face. */
const testTrimAndMullionExposure = (): void => {
  const vol = buildHouseChunk(0);
  addSub(vol, 0, GROUND + 2, WALL.z0, 'pane');
  const exposure = faceSkyExposureSampler(vol, bakeSkyExposureField(vol, world));
  const terrain = createTerrainMeshBuffers();
  emitWorldGlass(vol, terrain, createTerrainMeshBuffers(), undefined, exposure);
  assert.deepEqual(new Set(quadLevels(terrain, [0, 0, 1])), new Set([0]), 'indoor mullions dry');
  const outward = new Set(quadLevels(terrain, [0, 0, -1]));
  assert.deepEqual(outward, new Set([dampLevel]), 'mullions under the eave are damp');
  const trims = createTerrainMeshBuffers();
  const bounds = { minX: 0, maxX: N, minZ: -2, maxZ: N - 2 };
  const y = vol.minY + (GROUND + 1) * vol.stepY;
  emitChunkArchFace(trims, STONE, [1, y, 5], [2, y + 0.25, 6], 'up', bounds, exposure);
  emitChunkArchFace(trims, STONE, [10, y, 5], [11, y + 0.25, 6], 'up', bounds, exposure);
  assert.deepEqual(quadLevels(trims, [0, 1, 0]), [0, SKY_EXPOSURE_MAX], 'sheltered vs open trim');
};

const testWeldUsesEncodedBytes = (): void => {
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0];
  const normals = Array.from({ length: 6 }, () => [0, 0, 1]).flat();
  const indices = [0, 1, 2, 3, 4, 5];
  const near = weldPrimitiveGeometry({
    positions,
    normals,
    skyExposure: [0.5, 0.5, 0.5, 0.5 + 1e-6, 0.5, 0.5],
    indices,
  });
  assert.equal(near.vertexCountAfter, 3, 'equal encoded bytes weld');
  const apart = weldPrimitiveGeometry({
    positions,
    normals,
    skyExposure: [0, 0, 0, 1, 1, 1],
    indices,
  });
  assert.equal(apart.vertexCountAfter, 6, 'dry and wet vertices never weld');
};

const attributeBytes = (glb: Uint8Array, name: string): Uint8Array[] => {
  const { doc, bin } = parseGlb(glb);
  const out: Uint8Array[] = [];
  for (const mesh of doc.meshes ?? []) {
    for (const prim of mesh.primitives) {
      const idx = (prim.attributes as Record<string, number | undefined>)[name];
      if (idx === undefined) continue;
      const acc = doc.accessors[idx]!;
      assert.equal(acc.componentType, 5121, `${name} is UNSIGNED_BYTE`);
      assert.equal(acc.normalized, true, `${name} is normalized`);
      assert.equal(acc.type, 'VEC4');
      const view = doc.bufferViews[acc.bufferView]!;
      const stride = view.extensions?.EXT_meshopt_compression?.byteStride ?? view.byteStride;
      assert.equal(stride, 4, `${name} uses one packed byte vector`);
      const bytes = Uint8Array.from(readAccessor(doc, bin, idx), (v) => Math.round(v * 255));
      out.push(bytes);
    }
  }
  return out;
};

const firstSettlementChunk = (prod: WorldProduct): readonly [number, number] => {
  const p = prod.settlements.flatMap((s) => s.placements)[0]!;
  const hf = prod.heightfield;
  const toChunk = (v: number) => Math.floor((v + hf.size * 0.5) / hf.chunkSize);
  return [toChunk(p.position[0]), toChunk(p.position[2])];
};

const testShowcaseChunkGlb = async (): Promise<void> => {
  const prod = district();
  const [cx, cz] = firstSettlementChunk(prod);
  const chunk = buildWorldChunkArtifact(prod, cx, cz);
  assert.ok(
    checkWorldChunkByteBudget({ chunkSize: 64, chunks: [chunk] }).gate.passed,
    'fixture chunk GLB within budget',
  );
  const skyEdge = attributeBytes(chunk.glbBytes, '_SKY_EDGE');
  assert.ok(skyEdge.length > 0, 'a settlement chunk emits _SKY_EDGE on world_terrain');
  const expLevels = new Set(
    skyEdge.flatMap((b) => Array.from({ length: b.length / 4 }, (_, i) => b[i * 4 + 1]!)),
  );
  const eave = Math.round((dampLevel / SKY_EXPOSURE_MAX) * 255);
  assert.deepEqual(
    [...expLevels].sort((x, y) => x - y),
    [0, eave, 255],
    'dry, eave, and wet bytes in _SKY_EDGE.y',
  );
  if (prod.caves.length === 0) {
    const accessLevels = new Set(
      skyEdge.flatMap((b) => Array.from({ length: b.length / 4 }, (_, i) => b[i * 4]!)),
    );
    assert.deepEqual([...accessLevels], [255], 'no cave attenuation in _SKY_EDGE.x');
  }
  const textures = new Map(
    buildWorldTerrainTextures({ records: chunk.surfaceIds.map((id) => surfaceOf(prod, id)) }).map(
      (t) => [t.path.replace(/^chunks\//, ''), t.bytes],
    ),
  );
  const report = await gltfValidator.validateBytes(chunk.glbBytes, {
    externalResourceFunction: async (uri: string) => {
      const bytes = textures.get(uri);
      if (!bytes) throw new Error(`Missing external resource ${uri}`);
      return bytes;
    },
  });
  assert.equal(report.issues.numErrors, 0, 'Khronos validator: 0 errors');
  assert.equal(report.issues.numWarnings, 0, 'Khronos validator: 0 warnings');
};

testHouseAcrossTwoChunks();
testDeckFacesSplitTopAndUnderside();
testCaveMaskBeforeKeyPacking();
testLateralEaveAtSeam();
testFinalOccupancyDropsStaleShelter();
testTrimAndMullionExposure();
testWeldUsesEncodedBytes();
const pending = testShowcaseChunkGlb().then(() => console.log('world sky exposure tests ok'));
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
