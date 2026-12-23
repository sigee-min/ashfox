/**
 * The GLB of one tile: at most one ground primitive and one water primitive, on positions that are
 * exact on the half-block grid. It names the arrays of the header and holds no image.
 */
import { GltfBinaryWriter } from '../../mesh/binary';
import { finalizeGlbSync } from '../../mesh/glb';
import { compileQuantizedGltfPrimitive } from '../../mesh/primitive';
import type { GltfPrimitive } from '../../contract';
import type { RegionalTileRecord } from '../../../../../../../library/sdk/spec/regionalIndex';
import { TERRAIN_UV_UNIT_SCALE } from '../terrainMaterial';
import { compileWaterBodyPrimitives } from '../worldWaterLook';
import { usedLamps } from './bake';
import { appendClosing } from './faces';
import type { TileMesh } from './faces';
import type { RegionalContext } from './types';

const STEPS = 32767;
const GROUND_MATERIAL = 0;
const WATER_MATERIAL = 1;

interface TileGlb {
  readonly glb: Uint8Array;
  readonly triangles: number;
  readonly closing: RegionalTileRecord['closing'];
  readonly lamps: NonNullable<RegionalTileRecord['lamps']>;
}

export const tileGlb = (name: string, mesh: TileMesh, context: RegionalContext): TileGlb => {
  const { cell, blockMeters, originX, originZ } = mesh.spec;
  const extent = (STEPS * blockMeters) / 2;
  const bounds = {
    center: [0, 0, 0] as [number, number, number],
    halfExtent: [extent, extent, extent] as [number, number, number],
  };
  const writer = new GltfBinaryWriter({ deferVertexCache: true });
  const materials = [...context.materials];
  const primitives: GltfPrimitive[] = [];
  const closing = appendClosing(mesh);
  const { terrain, water } = mesh;
  const lamps = usedLamps(mesh.lamps, mesh.bake.rooms);
  if (terrain.indices.length > 0) {
    primitives.push(
      compileQuantizedGltfPrimitive(
        writer,
        terrain.positions,
        terrain.normals,
        terrain.uvs,
        terrain.indices,
        bounds,
        () => GROUND_MATERIAL,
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
        mesh.bake.rooms.length > 0 ? mesh.lamps : undefined,
      ),
    );
  }
  if (water.indices.length > 0) {
    const slot = new Map([[0, { surface: WATER_MATERIAL, cascade: -1 }]]);
    const slice = {
      bodyIndex: 0,
      isCascade: false,
      buf: water,
    };
    primitives.push(
      ...compileWaterBodyPrimitives(writer, [slice], slot, bounds, materials, new Map()),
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
  return {
    glb: finalizeGlbSync(document),
    closing,
    lamps,
    triangles: (terrain.indices.length + water.indices.length) / 3,
  };
};
