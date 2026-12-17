import { emitTreeWoodQuads, type TreeWoodQuad } from '../../../../compiler/structure/tree/woodMesh';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { createTerrainMeshBuffers, type TerrainMeshBuffers } from './worldBuffer';
import { type ChunkVoxelVolume } from './worldChunkVolume';
import { sampleQuadLightBake, type LightBakeField } from './worldLightBake';
import { aoQuadUv1 } from './worldTerrainAo';
import { getChunkBlockProps } from './worldTreeIndex';
import { isWorldPointOwnedByChunk, resolveWorldTreeHierarchy } from './worldTreeResolve';

const clampCoord = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const sampleVolumeSkyAccess = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
): number => {
  const cx = clampCoord(Math.floor((wx - vol.originX) / vol.stepM) + 1, 0, vol.stride - 1);
  const cz = clampCoord(Math.floor((wz - vol.originZ) / vol.stepM) + 1, 0, vol.stride - 1);
  const ly = clampCoord(Math.floor((wy - vol.minY) / vol.stepY), 0, vol.height - 1);
  return vol.skyLight[(cz * vol.stride + cx) * vol.height + ly]! / 255;
};

const pushTreeWoodQuad = (
  buf: TerrainMeshBuffers,
  vol: ChunkVoxelVolume,
  q: TreeWoodQuad,
  surfaceLayer: number,
  hasCaves: boolean,
  light: LightBakeField | undefined,
): void => {
  const base = buf.positions.length / 3;
  const corners = [
    q.p0[0],
    q.p0[1],
    q.p0[2],
    q.p1[0],
    q.p1[1],
    q.p1[2],
    q.p2[0],
    q.p2[1],
    q.p2[2],
    q.p3[0],
    q.p3[1],
    q.p3[2],
  ];
  for (let i = 0; i < 12; i += 1) buf.positions.push(corners[i]!);
  buf.normals.push(
    q.n0[0],
    q.n0[1],
    q.n0[2],
    q.n1[0],
    q.n1[1],
    q.n1[2],
    q.n2[0],
    q.n2[1],
    q.n2[2],
    q.n3[0],
    q.n3[1],
    q.n3[2],
  );
  buf.uvs.push(q.u0, q.v0, q.u1, q.v0, q.u1, q.v1, q.u0, q.v1);
  const uv1 = aoQuadUv1(q.aoBottom, q.aoBottom, q.aoTop, q.aoTop, surfaceLayer);
  for (let i = 0; i < 8; i += 1) buf.uv1!.push(uv1[i]!);
  const midX = (q.p0[0] + q.p2[0]) * 0.5;
  const midY = (q.p0[1] + q.p2[1]) * 0.5;
  const midZ = (q.p0[2] + q.p2[2]) * 0.5;
  const sky = hasCaves ? sampleVolumeSkyAccess(vol, midX, midY, midZ) : 1;
  buf.skyAccess!.push(sky, sky, sky, sky);
  buf.skyExposure!.push(1, 1, 1, 1);
  if (light) {
    const nx = q.n0[0] + q.n1[0] + q.n2[0] + q.n3[0];
    const ny = q.n0[1] + q.n1[1] + q.n2[1] + q.n3[1];
    const nz = q.n0[2] + q.n1[2] + q.n2[2] + q.n3[2];
    const len = Math.hypot(nx, ny, nz) || 1;
    sampleQuadLightBake(light, corners, [nx / len, ny / len, nz / len], buf.lightBake!);
  }
  buf.faceEdge!.push(0, 0, 0, 0, 0, 0, 0, 0);
  buf.faceSt!.push(0, 0, 0, 0, 0, 0, 0, 0);
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

/**
 * Emits tapered tree wood geometry (root flares, trunks, boughs, branches, and twigs) for every
 * tree owned by chunk `[vol.originX, vol.originX + spanM) × [vol.originZ, vol.originZ + spanM)`
 * across LOD0, LOD1, and LOD2 using the shared `world_voxel_terrain_pbr` bark surface array.
 */
export const emitWorldTreeWood = (
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  lod: 0 | 1 | 2,
  light?: LightBakeField,
): TerrainMeshBuffers | null => {
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  if (entries.length === 0) return null;
  const spanM = vol.n * vol.stepM;
  const half = product.heightfield.size * 0.5;
  const buf = createTerrainMeshBuffers();
  const hasCaves = product.caves.length > 0;
  for (const entry of entries) {
    if (!entry.tree?.variant.hierarchy) continue;
    if (!isWorldPointOwnedByChunk(entry.x, entry.z, vol.originX, vol.originZ, spanM, half)) {
      continue;
    }
    const worldHierarchy = resolveWorldTreeHierarchy(product, entry);
    if (!worldHierarchy) continue;
    emitTreeWoodQuads(
      worldHierarchy,
      { lod, unitSquareUv: false, groundY: entry.groundY },
      (limb, quad) => {
        const layer = vol.surface.index(limb.barkSurface);
        pushTreeWoodQuad(buf, vol, quad, layer, hasCaves, light);
      },
    );
  }
  return buf.indices.length > 0 ? buf : null;
};
