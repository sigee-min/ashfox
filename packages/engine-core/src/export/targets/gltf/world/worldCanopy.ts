import type { WorldProduct } from '../../../../compiler/world/contract';
import { clamp01 } from '@ashfox/internal-contracts';
import type { GltfDocument } from '../contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { computePositionsBounds } from '../mesh/vertexLayout';
import { linearVertexColors } from '../../../../textures/vertexColor';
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

/** Emits optional 1-draw-call valley-mist sheet when declared (clouds hard-cut to zero). */
export const buildDeclaredCanopyMesh = (product: WorldProduct): GreedyMeshBuffers | null => {
  const { valleyMist } = product.source.atmosphere;
  if (!valleyMist || valleyMist.density <= 0) return null;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const half = product.heightfield.size * 0.5;
  emitValleyMistQuad(buf, half, valleyMist.altitude, valleyMist.density);
  return buf.indices.length > 0 ? buf : null;
};

/** Builds optional 1-draw-call `world_canopy.glb` when `valley_mist` is declared. */
export const buildDeclaredCanopyGlb = (product: WorldProduct): Uint8Array | undefined => {
  const canopy = buildDeclaredCanopyMesh(product);
  if (!canopy) return undefined;
  const writer = new GltfBinaryWriter({ deferVertexCache: isMeshoptEncoderReady() });
  const bounds = computePositionsBounds([canopy.positions]);
  const prim = compileQuantizedGltfPrimitive(
    writer,
    canopy.positions,
    canopy.normals,
    undefined,
    canopy.indices,
    bounds,
    () => 0,
    linearVertexColors(canopy.colors, 4),
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    extensionsUsed: ['KHR_mesh_quantization'],
    extensionsRequired: ['KHR_mesh_quantization'],
    scene: 0,
    scenes: [{ name: `${product.id}_canopy`, nodes: [0] }],
    nodes: [
      {
        name: `${product.id}_canopy`,
        mesh: 0,
        translation: [...bounds.center],
        scale: [...bounds.halfExtent],
      },
    ],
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
  const compressed = compressGltfWithMeshoptSync({ document: doc, binary: bin, textureFiles: [] });
  return buildGlb(compressed.document, compressed.binary);
};
