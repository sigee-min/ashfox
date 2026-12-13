import type { ChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldChunkVolume';

import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { testSurfaceCatalog } from './look';
export interface TestChunkVolumeOptions {
  readonly originX: number;
  readonly originZ: number;
  readonly n: number;
  readonly minY: number;
  readonly height: number;
  readonly terrainFloorY?: number;
  readonly skyLightFill?: number;
}

export const makeTestChunkVolume = ({
  originX,
  originZ,
  n,
  minY,
  height,
  terrainFloorY = minY,
  skyLightFill = 0,
}: TestChunkVolumeOptions): ChunkVoxelVolume => {
  const stride = n + 2;
  const wordsY = Math.ceil(height / 32);
  const skyLight = new Uint8Array(stride * stride * height);
  if (skyLightFill !== 0) skyLight.fill(skyLightFill);
  return {
    originX,
    originZ,
    n,
    stride,
    stepM: 1,
    stepY: 1,
    minY,
    terrainFloorY,
    height,
    wordsY,
    surface: sourceTable(testSurfaceCatalog),
    surfaceFlags: sourceTable(testSurfaceCatalog).flags,
    layers: new Uint16Array(stride * stride * height),
    opaqueBits: new Uint32Array(stride * stride * wordsY),
    skyLight,
    wetCol: new Uint8Array(stride * stride),
    waterTopLy: new Int16Array(stride * stride).fill(-1),
    colTops: new Int32Array(stride * stride),
    subVoxels: [],
    subMap: new Map(),
    haloSubKinds: new Map(),
    overhangColliders: [],
    sharedArchitectureVoxels: null,
    barkAxes: new Map(),
    lightEmitters: new Set(),
  };
};
