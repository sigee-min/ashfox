import type { CivilRegime, WorldProduct } from '../../../../compiler/world/contract';
import type { Vec3 } from '../../../../model/identity';
import type { WorldSettlementPalette } from '../../../../project/world/contract';
import { emitChunkArchFace } from './worldArchTrims';
import { resolveAnyTileLayer, WORLD_GLASS_LAYER } from './worldAtlas';
import type { TerrainMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume, type SubVoxelEntry } from './worldChunkVolume';

const TIMBER_FRAME_LAYER = resolveAnyTileLayer('timber_trim');
const ANODIZED_FRAME_LAYER = resolveAnyTileLayer('arch_anodized_metal');
const GLASS_INSET = 1 / 16;
const BAR_HALF = 1 / 32;

/** Resolves window mullion frame layer from settlement regime and palette. */
export const resolveWindowFrameLayerForRegime = (
  regime?: CivilRegime,
  palette?: WorldSettlementPalette,
): number =>
  regime === 'modern_urban' || palette === 'concrete_glass' || palette === 'modular_alloy'
    ? ANODIZED_FRAME_LAYER
    : TIMBER_FRAME_LAYER;

/** Resolves window mullion frame layer for a world-space pane position. */
export const resolveWindowFrameLayer = (
  product: WorldProduct | undefined,
  wx: number,
  wz: number,
): number => {
  if (!product || product.settlements.length === 0) return TIMBER_FRAME_LAYER;
  let bestDist = Infinity;
  let bestLayer = TIMBER_FRAME_LAYER;
  for (const s of product.settlements) {
    const dist = Math.hypot(wx - s.at[0], wz - s.at[1]);
    if (dist <= s.radius + 16 && dist < bestDist) {
      bestDist = dist;
      bestLayer = resolveWindowFrameLayerForRegime(s.regime, s.village?.palette);
    }
  }
  return bestLayer;
};

const paneRunsAlongX = (vol: ChunkVoxelVolume, pane: SubVoxelEntry): boolean => {
  const { x, y, z } = pane;
  const hasWall = (cx: number, cz: number) =>
    getLayerLocal(vol, cx, y, cz) >= 0 ||
    (cx >= 0 &&
      cx < vol.n &&
      cz >= 0 &&
      cz < vol.n &&
      vol.subMap.has((cz * vol.n + cx) * vol.height + y));
  const xSupport = Number(hasWall(x - 1, z)) + Number(hasWall(x + 1, z));
  const zSupport = Number(hasWall(x, z - 1)) + Number(hasWall(x, z + 1));
  return xSupport === zSupport ? pane.facing === 0 || pane.facing === 180 : xSupport > zSupport;
};

const emitPane = (
  vol: ChunkVoxelVolume,
  pane: SubVoxelEntry,
  opaque: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  frameLayer: number,
): void => {
  const alongX = paneRunsAlongX(vol, pane);
  const x = vol.originX + pane.x * vol.stepM;
  const y = vol.minY + pane.y * vol.stepY;
  const z = vol.originZ + pane.z * vol.stepM;
  const point = (u: number, v: number, depth: number): Vec3 =>
    alongX ? [x + u, y + v, z + depth] : [x + depth, y + v, z + u];
  const bounds = { minX: x, maxX: x + 1, minZ: z, maxZ: z + 1 };
  const front = alongX ? 'south' : 'east';
  const back = alongX ? 'north' : 'west';
  emitChunkArchFace(windows, WORLD_GLASS_LAYER, point(0, 0, 0.5), point(1, 1, 0.5), front, bounds);
  for (const [u0, v0, u1, v1] of [
    [0, 0, BAR_HALF, 1],
    [1 - BAR_HALF, 0, 1, 1],
    [BAR_HALF, 0, 1 - BAR_HALF, BAR_HALF],
    [BAR_HALF, 1 - BAR_HALF, 1 - BAR_HALF, 1],
    [0.5 - BAR_HALF, BAR_HALF, 0.5 + BAR_HALF, 1 - BAR_HALF],
  ]) {
    const low = point(u0!, v0!, 0.5 - GLASS_INSET);
    const high = point(u1!, v1!, 0.5 + GLASS_INSET);
    emitChunkArchFace(opaque, frameLayer, low, high, front, bounds);
    emitChunkArchFace(opaque, frameLayer, low, high, back, bounds);
  }
};

/** Split transparent panes from the opaque subvoxel pass and install their solid mullions. */
export const emitWorldGlass = (
  vol: ChunkVoxelVolume,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  product?: WorldProduct,
): ChunkVoxelVolume => {
  const opaque: SubVoxelEntry[] = [];
  for (const voxel of vol.subVoxels) {
    if (voxel.layer === WORLD_GLASS_LAYER) {
      const wx = vol.originX + (voxel.x + 0.5) * vol.stepM;
      const wz = vol.originZ + (voxel.z + 0.5) * vol.stepM;
      emitPane(vol, voxel, terrain, windows, resolveWindowFrameLayer(product, wx, wz));
    } else {
      opaque.push(voxel);
    }
  }
  return { ...vol, subVoxels: opaque };
};
