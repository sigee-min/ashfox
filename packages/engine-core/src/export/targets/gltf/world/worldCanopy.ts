import type { WorldProduct } from '../../../../compiler/world/contract';
import type { GltfDocument } from '../contract';
import { GltfBinaryWriter } from '../mesh/binary';
import { buildGlb } from '../mesh/glb';
import { compressGltfWithMeshoptSync, isMeshoptEncoderReady } from '../mesh/meshopt';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { computePositionsBounds } from '../mesh/vertexLayout';
import { linearVertexColors } from '../../../../textures/vertexColor';
import { buildDeclaredCanopyMesh } from './canopyMesh';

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
  const compressed = compressGltfWithMeshoptSync({ document: doc, binary: bin });
  return buildGlb(compressed.document, compressed.binary);
};
