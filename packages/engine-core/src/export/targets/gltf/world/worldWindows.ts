import type { WindowStyle } from '../../../../compiler/world/contract';
import { createArchFaceScratch, emitChunkArchFace, type ArchFaceScratch } from './worldArchTrims';

import type { TerrainMeshBuffers } from './worldBuffer';
import type { FaceExposureSampler } from './worldSkyExposure';
import { getLayerLocal, type ChunkVoxelVolume, type SubVoxelEntry } from './worldChunkVolume';
import { getWindowToneBuffer, type WindowToneBufferMap } from './worldWindowLod';

const GLASS_INSET = 1 / 16;
const BAR_HALF = 1 / 32;

export const resolveWindowFrameLayer = (
  surface: ChunkVoxelVolume['surface'],
  style: Pick<WindowStyle, 'frame'>,
): number => surface.index(style.frame);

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
  windowTones: WindowToneBufferMap | undefined,
  exposure: FaceExposureSampler | undefined,
  scratch: ArchFaceScratch,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
): void => {
  if (pane.frameLayer === undefined) {
    throw new Error(
      `Missing resolved window frameLayer for glazing pane at (${pane.x}, ${pane.y}, ${pane.z}).`,
    );
  }
  const frameLayer = pane.frameLayer;
  const alongX = paneRunsAlongX(vol, pane);
  const x = vol.originX + pane.x * vol.stepM;
  const y = vol.minY + pane.y * vol.stepY;
  const z = vol.originZ + pane.z * vol.stepM;
  bounds.minX = x;
  bounds.maxX = x + 1;
  bounds.minZ = z;
  bounds.maxZ = z + 1;
  const { low, high } = scratch;
  const setBox = (u0: number, v0: number, d0: number, u1: number, v1: number, d1: number) => {
    low[0] = x + (alongX ? u0 : d0);
    low[1] = y + v0;
    low[2] = z + (alongX ? d0 : u0);
    high[0] = x + (alongX ? u1 : d1);
    high[1] = y + v1;
    high[2] = z + (alongX ? d1 : u1);
  };
  const front = alongX ? 'south' : 'east';
  const back = alongX ? 'north' : 'west';
  const tone = pane.windowTone ?? 'unlit';
  const glassTarget =
    tone !== 'amber' && windowTones ? getWindowToneBuffer(windowTones, tone) : windows;
  setBox(0, 0, 0.5, 1, 1, 0.5);
  emitChunkArchFace(glassTarget, pane.layer, low, high, front, bounds, undefined, scratch);
  const bar = (u0: number, v0: number, u1: number, v1: number): void => {
    setBox(u0, v0, 0.5 - GLASS_INSET, u1, v1, 0.5 + GLASS_INSET);
    emitChunkArchFace(opaque, frameLayer, low, high, front, bounds, exposure, scratch);
    emitChunkArchFace(opaque, frameLayer, low, high, back, bounds, exposure, scratch);
  };
  bar(0, 0, BAR_HALF, 1);
  bar(1 - BAR_HALF, 0, 1, 1);
  bar(BAR_HALF, 0, 1 - BAR_HALF, BAR_HALF);
  bar(BAR_HALF, 1 - BAR_HALF, 1 - BAR_HALF, 1);
  const columns = pane.paneGrid ? pane.paneGrid[0] : 2;
  const rows = pane.paneGrid ? pane.paneGrid[1] : 1;
  for (let i = 1; i < columns; i++)
    bar(i / columns - BAR_HALF, BAR_HALF, i / columns + BAR_HALF, 1 - BAR_HALF);
  for (let i = 1; i < rows; i++)
    bar(BAR_HALF, i / rows - BAR_HALF, 1 - BAR_HALF, i / rows + BAR_HALF);
};

/**
 * Split transparent panes from the opaque subvoxel pass and install their solid mullions, which
 * carry the baked `_SKY_EXPOSURE` when `exposure` is supplied.
 */
export const emitWorldGlass = (
  vol: ChunkVoxelVolume,
  terrain: TerrainMeshBuffers,
  windows: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
  exposure?: FaceExposureSampler,
): ChunkVoxelVolume => {
  const opaque: SubVoxelEntry[] = [];
  let scratch: ArchFaceScratch | undefined;
  let bounds: { minX: number; maxX: number; minZ: number; maxZ: number } | undefined;
  for (const voxel of vol.subVoxels) {
    if (vol.surface.traits[voxel.layer]?.paneLod !== undefined) {
      scratch ??= createArchFaceScratch();
      bounds ??= { minX: 0, maxX: 0, minZ: 0, maxZ: 0 };
      emitPane(vol, voxel, terrain, windows, windowTones, exposure, scratch, bounds);
    } else opaque.push(voxel);
  }
  return { ...vol, subVoxels: opaque };
};
