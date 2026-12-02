import type { WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '../../../../math/scalar';
import type { GltfDocument } from '../contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { pushQuadFlat, type GreedyMeshBuffers } from './worldBuffer';

const emitFlatCanopyQuad = (
  buf: GreedyMeshBuffers,
  x0: number,
  x1: number,
  y: number,
  z0: number,
  z1: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void => {
  pushQuadFlat(
    buf,
    x0,
    y,
    z0,
    x0,
    y,
    z1,
    x1,
    y,
    z1,
    x1,
    y,
    z0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    r,
    g,
    b,
    alpha,
  );
};

const emitValleyMistQuad = (
  buf: GreedyMeshBuffers,
  half: number,
  y: number,
  density: number,
): void => {
  const mistAlpha = clamp01(density);
  const tint = 0.86 + mistAlpha * 0.14;
  emitFlatCanopyQuad(buf, -half, half, y, -half, half, 0.9 * tint, 0.94 * tint, 1, mistAlpha);
};

const appendDeclaredClouds = (
  buf: GreedyMeshBuffers,
  size: number,
  seed: number,
  altitude: number,
  coverage: number,
): void => {
  const half = size * 0.5;
  const step = 16;
  const n = Math.max(2, Math.floor(size / step));
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const hash = Math.abs(Math.sin(x * 12.9898 + z * 78.233 + seed + 71) * 43758.5453) % 1;
      if (hash >= coverage) continue;
      const [x0, z0] = [-half + x * step, -half + z * step];
      emitFlatCanopyQuad(buf, x0, x0 + step, altitude, z0, z0 + step, 1, 0.98, 0.96, 1);
    }
  }
};

/** Emits optional 1-draw-call voxel cloud canopy & valley-mist sheet ONLY when declared. */
export const buildDeclaredCanopyMesh = (product: WorldProduct): GreedyMeshBuffers | null => {
  const { clouds, valleyMist } = product.source.atmosphere;
  if (!clouds && !valleyMist) return null;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const half = product.heightfield.size * 0.5;
  if (valleyMist && valleyMist.density > 0) {
    emitValleyMistQuad(buf, half, valleyMist.altitude, valleyMist.density);
  }
  if (clouds) {
    appendDeclaredClouds(
      buf,
      product.heightfield.size,
      product.source.terrain.seed,
      clouds.altitude,
      clouds.coverage,
    );
  }
  return buf.indices.length > 0 ? buf : null;
};

/** Builds optional 1-draw-call `world_canopy.glb` when `clouds` or `valley_mist` is declared. */
export const buildDeclaredCanopyGlb = (product: WorldProduct): Uint8Array | undefined => {
  const canopy = buildDeclaredCanopyMesh(product);
  if (!canopy) return undefined;
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    canopy.positions,
    canopy.normals,
    undefined,
    undefined,
    0,
    canopy.indices,
    canopy.colors,
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name: `${product.id}_canopy`, nodes: [0] }],
    nodes: [{ name: `${product.id}_canopy`, mesh: 0 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [{ name: `${product.id}_canopy`, primitives: [prim] }],
    materials: [
      {
        name: 'world_canopy',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 0.42],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
        alphaMode: 'BLEND',
        doubleSided: true,
      },
    ],
  };
  return buildGlb(doc, bin);
};
