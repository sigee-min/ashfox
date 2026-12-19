import { windowNightLevel } from '../../../../../../library/sdk/spec/timeStages';
import { windowToneAt } from '../../../../compiler/world/windowStyle';
import type {
  WindowStyle,
  WorldCompiledPlacement,
  WorldProduct,
} from '../../../../compiler/world/contract';
import type { StructureGrid } from '../../../../compiler/structure/contract';
import { FACE_BASIS } from '../../../../compiler/structure/mesh/lighting';
import { structureFrameOffset } from '../../../../compiler/structure/spatial';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import type { GltfMaterial } from '../contract';
import { describeBlockState } from '../../../../compiler/structure/tiles';
import { resolveStructureTrimProfile } from '../../../../compiler/structure/trim/gableTruss';
import { sourceTable } from './surfaceRegistry';
import { createArchFaceScratch, emitChunkArchFace, faceForNormal } from './worldArchTrims';

import { createTerrainMeshBuffers, type TerrainMeshBuffers } from './worldBuffer';
import type { ChunkVoxelVolume, WorldWindowTone } from './worldChunkVolume';

export type { WorldWindowTone };
export type ModernWindowTone = Exclude<WorldWindowTone, 'amber'>;
export type WindowToneBufferMap = Partial<Record<ModernWindowTone, TerrainMeshBuffers>>;

export const MODERN_WINDOW_TONES: readonly ModernWindowTone[] = ['cool', 'warm', 'cyan', 'unlit'];

const WINDOW_TONE_EMISSIVE: Readonly<Record<WorldWindowTone, readonly [number, number, number]>> = {
  amber: [1, 0.37, 0.09],
  cool: [0.69, 0.86, 1],
  warm: [1, 0.67, 0.32],
  cyan: [0.33, 0.9, 1],
  unlit: [0, 0, 0],
};

/** Night weight of the authored default stage; the runtime worldLights stage re-schedules it. */
export const worldWindowNight = (product: WorldProduct) =>
  windowNightLevel(product.worldState?.defaultStage);

/**
 * Emissive window response baked at `night` plus the unscaled `ashfoxWindowGlow` the runtime
 * worldLights stage scheduler rescales; the single owner of window glow night scaling.
 */
export const scheduledWindowGlow = (
  glow: readonly [number, number, number],
  night: number,
): Pick<GltfMaterial, 'emissiveFactor' | 'extras'> => ({
  emissiveFactor: [glow[0] * night, glow[1] * night, glow[2] * night],
  extras: { ashfoxWindowGlow: [...glow] },
});

/** Window response is independently scheduled by the Three world lighting controller. */
export const buildWorldWindowMaterial = (
  near: boolean,
  night: number,
  tone: WorldWindowTone = 'amber',
): GltfMaterial => {
  const emissive = WINDOW_TONE_EMISSIVE[tone];
  const baseName = near ? 'world_window_glass' : 'world_window_distant';
  const isUnlit = tone === 'unlit';
  return {
    name: tone === 'amber' ? baseName : `${baseName}_${tone}`,
    pbrMetallicRoughness: {
      baseColorFactor: near
        ? isUnlit
          ? [0.16, 0.2, 0.24, 0.42]
          : [0.59, 0.76, 0.79, 0.29]
        : isUnlit
          ? [0.02, 0.025, 0.032, 1]
          : [0.033, 0.043, 0.052, 1],
      metallicFactor: near ? 0.03 : 0.32,
      roughnessFactor: near ? 0.22 : 0.31,
    },
    ...(near ? { alphaMode: 'BLEND', doubleSided: true } : {}),
    ...(isUnlit
      ? { emissiveFactor: [0, 0, 0] }
      : scheduledWindowGlow([emissive[0] * 0.85, emissive[1] * 0.85, emissive[2] * 0.85], night)),
  };
};

export const getWindowToneBuffer = (
  map: WindowToneBufferMap,
  tone: ModernWindowTone,
): TerrainMeshBuffers => (map[tone] ??= createTerrainMeshBuffers());

interface FacadeWindow {
  readonly min: Vec3;
  readonly max: Vec3;
  readonly axis: 0 | 2;
  readonly sign: number;
  readonly face: CubeFaceDirection;
  readonly tone: WorldWindowTone;
  readonly layer: number;
}

const FACADE_WINDOWS = new WeakMap<WorldProduct, WorldSpatialBins<FacadeWindow>>();

const isExteriorWindow = (opening: StructureGrid['openings'][number]): boolean =>
  (opening.kind === 'window' || opening.kind === 'bay_window') && !opening.connectsRooms?.length;

const openingWindowTone = (
  placement: WorldCompiledPlacement,
  a: Vec3,
  b: Vec3,
  style: WindowStyle | undefined,
): WorldWindowTone =>
  style
    ? windowToneAt(
        style,
        (a[0] + b[0]) * 0.5,
        (a[1] + b[1]) * 0.5,
        (a[2] + b[2]) * 0.5,
        a[1] - placement.padElevation <= 4,
      )
    : 'amber';

/**
 * Builds a local voxel-index -> canonical opening tone map for one placement so fine LOD0
 * pane stamping carries the exact owning opening tone with zero reverse-query tolerance drift.
 */
export const buildPlacementWindowToneGrid = (
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
  style: WindowStyle | undefined,
): ReadonlyMap<number, WorldWindowTone> | undefined => {
  if (!style) return undefined;
  const [w, , d] = grid.size;
  const [dx, dy, dz] = structureFrameOffset(grid);
  const map = new Map<number, WorldWindowTone>();
  for (const opening of grid.openings) {
    if (!isExteriorWindow(opening)) continue;
    const a = placementWorldPoint(placement, [
      opening.from[0] + dx,
      opening.from[1] + dy,
      opening.from[2] + dz,
    ]);
    const b = placementWorldPoint(placement, [
      opening.to[0] + 1 + dx,
      opening.to[1] + 1 + dy,
      opening.to[2] + 1 + dz,
    ]);
    const tone = openingWindowTone(placement, a, b, style);
    for (let gy = opening.from[1]; gy <= opening.to[1]; gy += 1) {
      for (let gz = opening.from[2]; gz <= opening.to[2]; gz += 1) {
        for (let gx = opening.from[0]; gx <= opening.to[0]; gx += 1) {
          map.set((gy * d + gz) * w + gx, tone);
        }
      }
    }
  }
  return map.size > 0 ? map : undefined;
};

const resolveOpeningWindowLayer = (
  surface: ReturnType<typeof sourceTable>,
  grid: StructureGrid,
  opening: StructureGrid['openings'][number],
  style: WindowStyle | undefined,
): number => {
  if (style && style.glass !== 'source') {
    const glassLayer = surface.index(style.glass);
    return surface.traits[glassLayer]?.paneLod ?? glassLayer;
  }
  const [w, , d] = grid.size;
  for (let gy = opening.from[1]; gy <= opening.to[1]; gy += 1) {
    for (let gz = opening.from[2]; gz <= opening.to[2]; gz += 1) {
      for (let gx = opening.from[0]; gx <= opening.to[0]; gx += 1) {
        const voxel = grid.voxels[(gy * d + gz) * w + gx]!;
        if (voxel <= 0) continue;
        const desc = describeBlockState(grid.states[voxel]!);
        if (!desc.glazed && desc.material !== 'glass') continue;
        const layer = surface.index(desc.front);
        return surface.traits[layer]?.paneLod ?? surface.index(desc.paneGlow);
      }
    }
  }
  return surface.index(resolveStructureTrimProfile(grid).slots.opening.paneTile);
};

function facadeWindows(product: WorldProduct): WorldSpatialBins<FacadeWindow> {
  const cached = FACADE_WINDOWS.get(product);
  if (cached) return cached;
  const surface = sourceTable(product);
  const index = new WorldSpatialBins<FacadeWindow>(product.heightfield.chunkSize);
  for (const settlement of product.settlements) {
    const style = settlement.windowStyle;
    for (const placement of stackedPlacements(settlement.placements)) {
      const grid = product.structures?.[placement.structure]?.grid;
      if (!grid) continue;
      const [dx, dy, dz] = structureFrameOffset(grid);
      const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
      for (const opening of grid.openings) {
        if (!isExteriorWindow(opening)) continue;
        const [x, y, z] = opening.to;
        const a = point(opening.from);
        const b = point([x + 1, y + 1, z + 1]);
        const normal = placementWorldDirection(placement, FACE_BASIS[opening.wall].normal);
        const [nx, , nz] = normal;
        const min: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
        const max: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
        index.add(
          { minX: min[0], maxX: max[0], minZ: min[2], maxZ: max[2] },
          {
            min,
            max,
            axis: nx ? 0 : 2,
            sign: nx || nz,
            face: faceForNormal(normal),
            tone: openingWindowTone(placement, a, b, style),
            layer: resolveOpeningWindowLayer(surface, grid, opening, style),
          },
        );
      }
    }
  }
  FACADE_WINDOWS.set(product, index);
  return index;
}

/** Projects window glow panels onto the containing coarse voxel's outer face. */
export function emitDistantWindows(
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  windows: TerrainMeshBuffers,
  windowTones?: WindowToneBufferMap,
): void {
  const { originX, originZ, n, stepM } = vol;
  const bounds = {
    minX: originX,
    maxX: originX + n * stepM,
    minZ: originZ,
    maxZ: originZ + n * stepM,
  };
  const candidates = facadeWindows(product).query({
    minX: bounds.minX - stepM,
    maxX: bounds.maxX + stepM,
    minZ: bounds.minZ - stepM,
    maxZ: bounds.maxZ + stepM,
  });
  if (candidates.length === 0) return;
  const scratch = createArchFaceScratch();
  const { low, high } = scratch;
  for (const window of candidates) {
    const { min, max, axis, sign, face, tone, layer } = window;
    const origin = axis === 0 ? originX : originZ;
    const center = (min[axis] + max[axis]) * 0.5;
    const cell = Math.floor((center - origin) / stepM);
    const plane = origin + (cell + (sign > 0 ? 1 : 0)) * stepM + sign * 0.01;
    low[0] = min[0] + 0.1;
    low[1] = min[1] + 0.12;
    low[2] = min[2] + 0.1;
    high[0] = max[0] - 0.1;
    high[1] = max[1] - 0.12;
    high[2] = max[2] - 0.1;
    low[axis] = high[axis] = plane;
    const target =
      tone !== 'amber' && windowTones ? getWindowToneBuffer(windowTones, tone) : windows;
    emitChunkArchFace(target, layer, low, high, face, bounds, undefined, scratch);
  }
}
