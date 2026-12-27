/**
 * The GLB of one tile: at most one ground primitive and one water primitive, on positions
 * exact on the grid of half columns across and half blocks in height. It names the arrays of the
 * header and holds no image.
 */
import { compressGltfWithMeshoptSync } from '../../mesh/meshopt';
import { GltfBinaryWriter } from '../../mesh/binary';
import { encodeRegionalGlb } from '../../mesh/glb';
import { compileQuantizedGltfPrimitive } from '../../mesh/primitive';
import type { GltfPrimitive } from '../../contract';
import type { RegionalTileRecord } from '../../../../../../../library/sdk/spec/regionalIndex';
import { TERRAIN_UV_UNIT_SCALE } from '../terrainMaterial';
import { compileWaterBodyPrimitives } from '../worldWaterLook';
import { appendClosing } from './faces';
import type { TileMesh } from './faces';
import type { RegionalContext } from './types';

const STEPS = 32767;
const GROUND_MATERIAL = 0;
const WATER_MATERIAL = 1;

interface TileGlb {
  readonly glb: Uint8Array;
  readonly triangles: number;
  readonly terrainLayers: readonly number[];
  readonly deckIndices: number;
  readonly closing: RegionalTileRecord['closing'];
}

export const tileGlb = (name: string, mesh: TileMesh, context: RegionalContext): TileGlb => {
  const { cell, blockMeters, originX, originZ } = mesh.spec;
  // One step of a position is half a column across and half a block up: int16 then holds a tile of
  // any level, and a finest tile counts half blocks all three ways.
  const up = (STEPS * blockMeters) / 2;
  const bounds = {
    center: [0, 0, 0] as [number, number, number],
    halfExtent: [up * cell, up, up * cell] as [number, number, number],
  };
  const writer = new GltfBinaryWriter({ deferVertexCache: true });
  const materials = [...context.materials];
  const primitives: GltfPrimitive[] = [];
  const closing = appendClosing(mesh);
  const { terrain, water } = mesh;
  if (terrain.indices.length > 0) {
    primitives.push(
      compileQuantizedGltfPrimitive(
        writer,
        terrain.positions,
        terrain.normals,
        terrain.uvs,
        terrain.indices,
        bounds,
        (transform) => {
          if (transform) throw new RangeError(`${name}: ground UVs exceed the integer range.`);
          return GROUND_MATERIAL;
        },
        undefined,
        () => false,
        terrain.uv1,
        terrain.skyAccess,
        terrain.skyExposure,
        terrain.lightBake,
        undefined,
        terrain.faceEdge,
        terrain.faceSt,
        TERRAIN_UV_UNIT_SCALE,
      ),
    );
  }
  if (water.indices.length > 0) {
    const slice = { bodyIndex: 0, isCascade: false, buf: water };
    const slots = new Map([[0, { surface: WATER_MATERIAL, cascade: -1 }]]);
    primitives.push(
      ...compileWaterBodyPrimitives(writer, [slice], slots, bounds, materials, new Map()),
    );
  }
  const half = (mesh.side * cell * blockMeters) / 2;
  const node = {
    name,
    translation: [originX * blockMeters + half, 0, originZ * blockMeters + half] as [
      number,
      number,
      number,
    ],
    scale: bounds.halfExtent,
    ...(primitives.length > 0 ? { mesh: 0 } : {}),
  };
  const document = writer.assembleDocument({
    name,
    nodes: [node],
    meshes: primitives.length > 0 ? [{ name, primitives }] : [],
    materials,
    usesTextureTransform: false,
  });
  const layers = new Set<number>();
  const uv = terrain.uv1!;
  for (let i = 1; i < uv.length; i += 2) layers.add(Math.round(uv[i]! * 255));
  return {
    terrainLayers: [...layers],
    glb: encodeRegionalGlb(compressGltfWithMeshoptSync(document)),
    deckIndices: mesh.decks.length * 6,
    closing,
    triangles: (terrain.indices.length + water.indices.length) / 3,
  };
};
