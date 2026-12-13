import assert from 'node:assert/strict';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { consumeGreedyRectangle } from '../../src/math/greedyRectangle';
import { blockLightReaches } from '../../src/export/targets/gltf/world/worldBlockLight';
import { chunkLodBlockSizes, chunkLodSteps } from '../../src/export/targets/gltf/world/worldBorder';
import {
  createTerrainMeshBuffers,
  type TerrainMeshBuffers,
} from '../../src/export/targets/gltf/world/worldBuffer';
import {
  getLayerLocal,
  type ChunkVoxelVolume,
} from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  FACE_SPECS,
  emitFaceSliceQuad,
  faceAoRun,
  packFaceLightMergeKey,
  packFaceMergeKey,
} from '../../src/export/targets/gltf/world/worldGreedyFace';
import {
  TERRAIN_AO_STEPS,
  emitBitboardGreedyMesh,
  terrainMaxRun,
} from '../../src/export/targets/gltf/world/worldGreedyMesh';
import {
  bakeLightField,
  sampleQuadLightBake,
  type LightBakeField,
} from '../../src/export/targets/gltf/world/worldLightBake';
import { finePipeline, coarsePipeline } from '../../src/export/targets/gltf/world/worldMesh';
import {
  preparedRegion,
  regionNeighbourhood,
} from '../../src/export/targets/gltf/world/worldRegionCache';
import {
  bakeSkyExposureField,
  type SkyExposureField,
} from '../../src/export/targets/gltf/world/worldSkyExposure';
import { district, transitGrid } from '../support/district';

interface Scene {
  readonly vol: ChunkVoxelVolume;
  readonly product: WorldProduct;
  readonly field: SkyExposureField;
  readonly light: LightBakeField;
  readonly fine: boolean;
}

// Traverse a slice directly in face coordinates, independently of the bitboard scan.
const plainSlice = (scene: Scene, buf: TerrainMeshBuffers, face: number, slice: number) => {
  const { vol, field, light, product } = scene;
  const n = vol.n,
    rows = face < 2 ? n : vol.height;
  const mask = new Int32Array(n * rows),
    detail = new Int32Array(mask.length);
  const [dx, dy, dz] = FACE_SPECS[face]!.normal;
  for (let i = 0; i < mask.length; i++) {
    const u = i % n,
      v = Math.floor(i / n);
    const along = face === 3 || face === 4 ? n - 1 - u : u;
    const x = dx ? slice : along,
      y = dy ? slice : v,
      z = dz ? slice : dy ? (face === 0 ? n - 1 - v : v) : along;
    const layer = getLayerLocal(vol, x, y, z);
    if (layer < 0 || getLayerLocal(vol, x + dx, y + dy, z + dz) >= 0) continue;
    mask[i] = packFaceMergeKey(vol, x, y, z, face, layer, TERRAIN_AO_STEPS, field);
    detail[i] = packFaceLightMergeKey(light, x, y, z, face, i);
  }
  const limit = terrainMaxRun(vol);
  for (let i = 0; i < mask.length; i++) {
    const key = mask[i]!;
    if (!key) continue;
    const u = i % n,
      v = Math.floor(i / n);
    const ao = detail[i]! >= 0 ? faceAoRun(key) : null;
    const span = consumeGreedyRectangle(
      mask,
      n,
      i,
      Math.min(n - u, limit),
      Math.min(rows - v, limit),
      detail,
      ao?.keyAt,
    );
    const w = span >>> 16,
      h = span & 65535;
    emitFaceSliceQuad(
      vol,
      product,
      buf,
      face,
      slice,
      face === 3 || face === 4 ? n - u - w : u,
      face === 0 ? n - v - h : v,
      w,
      h,
      ao?.mergedKey(w, h) ?? key,
      TERRAIN_AO_STEPS,
    );
  }
};

const mesh = (scene: Scene, aware: boolean) => {
  const { vol, product, light, field, fine } = scene;
  const buf = createTerrainMeshBuffers();
  buf.lightSampler = (corners, normal, out) => sampleQuadLightBake(light, corners, normal, out);
  if (aware) emitBitboardGreedyMesh(vol, product, buf, TERRAIN_AO_STEPS, fine, field, light);
  else
    for (let face = 0; face < 6; face++) {
      if (face === 1 && !fine && !product.caves.length) continue;
      for (let s = 0; s < (face < 2 ? vol.height : vol.n); s++) plainSlice(scene, buf, face, s);
    }
  return buf;
};

const round = (x: number) => Math.round(x * 1e7);
const unitFaces = (buf: TerrainMeshBuffers, vol: ChunkVoxelVolume) => {
  const faces = new Map<string, string>();
  for (let q = 0; q < buf.positions.length / 3; q += 4) {
    const normal = buf.normals.slice(3 * q, 3 * q + 3);
    const p = buf.positions.slice(3 * q, 3 * q + 12);
    const length = (j: number) => Math.hypot(...[0, 1, 2].map((i) => p[i + j]! - p[i]!));
    const w = Math.round(length(3) / vol.stepM),
      h = Math.round(length(9) / (normal[1] ? vol.stepM : vol.stepY));
    const corner = (x: number, y: number) => {
      const at = (a: number[], stride: number, k: number) => {
        const i = q * stride + k,
          u = x / w,
          v = y / h;
        return (
          (1 - v) * ((1 - u) * a[i]! + u * a[i + stride]!) +
          v * ((1 - u) * a[i + 3 * stride]! + u * a[i + 2 * stride]!)
        );
      };
      const uv = (k: number) => round(at(buf.uvs, 2, k)) % 1e7;
      return [0, 1, 2]
        .map((k) => at(buf.positions, 3, k))
        .map(round)
        .concat(
          uv(0),
          uv(1),
          [
            at(buf.uv1!, 2, 0),
            at(buf.uv1!, 2, 1),
            at(buf.skyAccess!, 1, 0),
            at(buf.skyExposure!, 1, 0),
            ...[0, 1, 2, 3].map((k) => at(buf.lightBake!, 4, k)),
          ].map(round),
        );
    };
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const a = corner(x, y),
          key = [...normal, ...a.slice(0, 3)].join();
        assert.ok(!faces.has(key), key);
        faces.set(key, [a, corner(x + 1, y), corner(x + 1, y + 1), corner(x, y + 1)].join());
      }
  }
  return faces;
};

const verify = (product: WorldProduct, tier: number, x: number, z: number) => {
  const hf = product.heightfield;
  const blocks = chunkLodBlockSizes(hf),
    step = chunkLodSteps(hf)[tier]!,
    n = hf.chunkSize / step;
  const fine = tier === 0;
  const pipeline = fine
    ? finePipeline(product, n, step)
    : coarsePipeline(product, n, step, {
        mode: 'ceilMax',
        layerM: blocks[tier]!,
        baseStepM: blocks[0]!,
      });
  const { vol } = preparedRegion(product, pipeline, x, z);
  const seeded = blockLightReaches(product, x, z, n, step);
  const light = bakeLightField(
    regionNeighbourhood(product, pipeline, vol, seeded),
    product,
    seeded,
  );
  const scene = { vol, light, field: bakeSkyExposureField(vol, product), product, fine };
  const plain = mesh(scene, false),
    aware = mesh(scene, true);
  assert.ok(aware.positions.length > plain.positions.length, 'fixture exercises splits');
  const expected = unitFaces(plain, vol),
    actual = unitFaces(aware, vol);
  assert.equal(actual.size, expected.size);
  for (const [key, value] of expected) assert.equal(actual.get(key), value, key);
};

// Current street fixtures retain the avenue and plaza after gallery replacement.
const plaza = district();
verify(transitGrid(), 0, -32, -32);
verify(plaza, 0, -32, -32);
verify(plaza, 1, -32, -32);
