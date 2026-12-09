import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { weldIndexedMesh } from '../../src/export/targets/gltf/mesh/weld';
import { resolveAnyTileLayer } from '../../src/export/targets/gltf/world/worldAtlas';
import {
  createTerrainMeshBuffers,
  type TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import { buildWorldTerrainTextures } from '../../src/export/targets/gltf/world/worldChunk';
import {
  addSubVoxelLocal,
  buildChunkVoxelVolume,
  clearVoxelLocal,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import { ensureChunkColumnScratch } from '../../src/export/targets/gltf/world/worldColumns';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { emitBitboardGreedyMesh } from '../../src/export/targets/gltf/world/worldGreedyMesh';
import {
  bakeSkyExposureField,
  SKY_EXPOSURE_EAVE,
  SKY_EXPOSURE_MAX,
  type SkyExposureField,
} from '../../src/export/targets/gltf/world/worldSkyExposure';
import { emitChunkSubVoxels } from '../../src/export/targets/gltf/world/worldSubVoxel';
import { parseWorldSource } from '../../src/project/world';
import { parseGlb, readAccessor } from './blockglb';
import { compileShowcaseWorld } from '../support/showworld';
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
const STONE = resolveAnyTileLayer('arch_stone_brick');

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

/** Stamps flat ground, a walled house with a north doorway, and a roof whose x ∈ {-1, 0} strip is stairs. */
const buildHouseChunk = (originX: number): ChunkVoxelVolume => {
  const scratch = ensureChunkColumnScratch(null, (N + 2) * (N + 2));
  const vol = buildChunkVoxelVolume(world, scratch, originX, -2, N, 1, 1);
  assert.ok(vol.height > ROOF + 2, 'fixture volume is tall enough for the roof');
  for (let pz = -1; pz <= N; pz += 1) {
    for (let px = -1; px <= N; px += 1) {
      for (let ly = 0; ly < vol.height; ly += 1) {
        if (ly <= GROUND) setVoxelLocal(vol, px, ly, pz, STONE);
        else clearVoxelLocal(vol, px, ly, pz);
      }
      const [x, z] = [originX + px, -2 + pz];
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
    ...{ x: -3 - originX, y: GROUND + 1, z: 7 + 2, kind: 'slab', layer: STONE, facing: 0 },
    ...{ half: 'bottom', connMask: 0 },
  });
  return vol;
};

/** Expected floor exposure level: open ground is wet, the eave ring is damp, indoors is dry. */
const expectedFloorLevel = (x: number, z: number): number => {
  if (!underRoof(x, z)) return SKY_EXPOSURE_MAX;
  return insideWalls(x, z) ? 0 : SKY_EXPOSURE_EAVE;
};

interface FloorQuad {
  readonly level: number;
  readonly cells: readonly (readonly [number, number])[];
}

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
  for (const level of [0, SKY_EXPOSURE_EAVE, SKY_EXPOSURE_MAX]) {
    assert.ok((seen.get(level) ?? 0) > 0, `chunk ${vol.originX} floor has level ${level} cells`);
  }
  const subs = createTerrainMeshBuffers();
  emitChunkSubVoxels(vol, world, subs, field);
  const subLevels = new Set(subs.skyExposure!.map((v) => Math.round(v * SKY_EXPOSURE_MAX)));
  assert.ok(subLevels.has(SKY_EXPOSURE_MAX), 'roof stairs under open sky are wet');
  if (vol.originX < 0) assert.ok(subLevels.has(0), 'an indoor slab is bone dry');
  assert.ok(
    subs.skyAccess!.every((v) => v === 1),
    '_SKY_ACCESS stays cave-only: roofs never attenuate it',
  );
};

const testHouseAcrossTwoChunks = (): void => {
  const a = buildHouseChunk(-N);
  const b = buildHouseChunk(0);
  const fa = bakeSkyExposureField(a);
  const fb = bakeSkyExposureField(b);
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

const testWeldUsesEncodedBytes = (): void => {
  const positions = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0];
  const normals = Array.from({ length: 6 }, () => [0, 0, 1]).flat();
  const indices = [0, 1, 2, 3, 4, 5];
  const near = weldIndexedMesh({
    positions,
    normals,
    skyExposure: [0.5, 0.5, 0.5, 0.5 + 1e-6, 0.5, 0.5],
    indices,
  });
  assert.equal(near.vertexCountAfter, 3, 'equal encoded bytes weld');
  const apart = weldIndexedMesh({ positions, normals, skyExposure: [0, 0, 0, 1, 1, 1], indices });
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
      assert.equal(acc.type, 'SCALAR');
      const view = doc.bufferViews[acc.bufferView]!;
      const stride = view.extensions?.EXT_meshopt_compression?.byteStride ?? view.byteStride;
      assert.equal(stride, 4, `${name} elements are 4-byte aligned`);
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
  const prod = compileShowcaseWorld('thornhold_basin');
  const [cx, cz] = firstSettlementChunk(prod);
  const chunk = buildWorldChunkArtifact(prod, cx, cz);
  assert.ok(chunk.glbBytes.length <= 1536 * 1024, 'showcase chunk GLB stays within 1536 KB');
  const exposure = attributeBytes(chunk.glbBytes, '_SKY_EXPOSURE');
  assert.ok(exposure.length > 0, 'a settlement chunk emits _SKY_EXPOSURE on world_terrain');
  const levels = new Set(exposure.flatMap((b) => [...b]));
  const eave = Math.round((SKY_EXPOSURE_EAVE / SKY_EXPOSURE_MAX) * 255);
  assert.deepEqual(
    [...levels].sort((x, y) => x - y),
    [0, eave, 255],
    'dry, eave, and wet bytes',
  );
  if (prod.caves.length === 0) {
    assert.equal(attributeBytes(chunk.glbBytes, '_SKY_ACCESS').length, 0, 'no cave channel');
  }
  const textures = new Map(
    buildWorldTerrainTextures().map((t) => [t.path.replace(/^chunks\//, ''), t.bytes]),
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
testWeldUsesEncodedBytes();
const pending = testShowcaseChunkGlb().then(() => console.log('world sky exposure tests ok'));
(
  globalThis as typeof globalThis & { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
