import { windowNightLevel } from '../../../../../../library/sdk/spec/timeStages';
import { getArtDirectionMaterial } from '../../../../../../../packages/library/sdk/spec/artDirection';
import { windowToneForBox } from '../../../../compiler/world/windowStyle';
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
import { doorPanelTile } from '../../../../compiler/structure/mesh/subvoxel';
import { describeBlockState } from '../../../../compiler/structure/tiles';
import { resolveStructureTrimProfile } from '../../../../compiler/structure/trim/gableTruss';
import { sourceTable } from './surfaceRegistry';
import { createArchFaceScratch, emitChunkArchFace, faceForNormal } from './worldArchTrims';

import { createTerrainMeshBuffers, type TerrainMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume, type WorldWindowTone } from './worldChunkVolume';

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

const GLASS_SPEC = getArtDirectionMaterial('glass_clear');
const GLASS_R0 = (GLASS_SPEC.ior - 1) / (GLASS_SPEC.ior + 1);
const GLASS_F0 = GLASS_R0 * GLASS_R0;
/** Two air-glass Fresnel interfaces at normal incidence (IOR 1.5 -> ~7.84% reflectance). */
const GLASS_PANE_ALPHA = Number((1 - (1 - GLASS_F0) * (1 - GLASS_F0)).toFixed(4));

/** One nonmetal dielectric pane law at all distances; lit emission follows the night schedule only. */
export const buildWorldWindowMaterial = (
  near: boolean,
  night: number,
  tone: WorldWindowTone = 'unlit',
): GltfMaterial => {
  const emissive = WINDOW_TONE_EMISSIVE[tone];
  const baseName = near ? 'world_window_glass' : 'world_window_distant';
  const isUnlit = tone === 'unlit';
  return {
    name: tone === 'amber' ? baseName : `${baseName}_${tone}`,
    pbrMetallicRoughness: {
      baseColorFactor: [
        GLASS_SPEC.albedoLinear[0],
        GLASS_SPEC.albedoLinear[1],
        GLASS_SPEC.albedoLinear[2],
        GLASS_PANE_ALPHA,
      ],
      metallicFactor: 0,
      roughnessFactor: GLASS_SPEC.roughness,
    },
    alphaMode: 'BLEND',
    doubleSided: true,
    ...(isUnlit ? { emissiveFactor: [0, 0, 0] } : scheduledWindowGlow(emissive, night)),
  };
};

export const getWindowToneBuffer = (
  map: WindowToneBufferMap,
  tone: ModernWindowTone,
): TerrainMeshBuffers => (map[tone] ??= createTerrainMeshBuffers());

interface FacadeOpening {
  readonly kind: 'window' | 'door';
  readonly min: Vec3;
  readonly max: Vec3;
  readonly axis: 0 | 2;
  readonly sign: number;
  readonly face: CubeFaceDirection;
  readonly tone: WorldWindowTone;
  readonly layer: number;
  readonly frameLayer: number;
  readonly backingLayer: number;
}

const FACADE_OPENINGS = new WeakMap<WorldProduct, WorldSpatialBins<FacadeOpening>>();

const DISTANT_BACKING_OFFSET_M = 0.03;
const DISTANT_FRAME_OFFSET_M = 0.05;
const DISTANT_GLASS_OFFSET_M = 0.07;
const DISTANT_FRAME_WIDTH_M = 0.14;

const isExteriorWindow = (opening: StructureGrid['openings'][number]): boolean =>
  (opening.kind === 'window' || opening.kind === 'bay_window') && !opening.connectsRooms?.length;

const isExteriorOpening = (opening: StructureGrid['openings'][number]): boolean =>
  !opening.connectsRooms?.length &&
  (opening.kind === 'window' || opening.kind === 'bay_window' || opening.kind === 'door');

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
    const tone = windowToneForBox(style, a, b, placement.padElevation);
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

const resolveOpeningDoorPanelLayer = (
  surface: ReturnType<typeof sourceTable>,
  grid: StructureGrid,
  opening: StructureGrid['openings'][number],
  fallbackTile: string,
): number => {
  const [w, , d] = grid.size;
  for (let gy = opening.from[1]; gy <= opening.to[1]; gy += 1) {
    for (let gz = opening.from[2]; gz <= opening.to[2]; gz += 1) {
      for (let gx = opening.from[0]; gx <= opening.to[0]; gx += 1) {
        const voxel = grid.voxels[(gy * d + gz) * w + gx]!;
        if (voxel <= 0) continue;
        const desc = describeBlockState(grid.states[voxel]!);
        if (desc.shape === 'door' && desc.doorParts) return surface.index(doorPanelTile(desc));
      }
    }
  }
  return surface.index(fallbackTile);
};

const indexPlacementOpenings = (
  index: WorldSpatialBins<FacadeOpening>,
  surface: ReturnType<typeof sourceTable>,
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
  style: WindowStyle | undefined,
): void => {
  const trim = resolveStructureTrimProfile(grid);
  const frameLayer = surface.index(trim.slots.opening.jambTile);
  const cavityLayer = surface.index(trim.slots.crown.eaveTile);
  const [dx, dy, dz] = structureFrameOffset(grid);
  const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
  for (const opening of grid.openings) {
    if (!isExteriorOpening(opening)) continue;
    const isDoor = opening.kind === 'door';
    const [x, y, z] = opening.to;
    const a = point(opening.from);
    const b = point([x + 1, y + 1, z + 1]);
    const normal = placementWorldDirection(placement, FACE_BASIS[opening.wall].normal);
    const [nx, , nz] = normal;
    const min: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
    const max: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
    const doorLayer = isDoor
      ? resolveOpeningDoorPanelLayer(surface, grid, opening, trim.slots.opening.jambTile)
      : undefined;
    index.add(
      { minX: min[0], maxX: max[0], minZ: min[2], maxZ: max[2] },
      {
        kind: isDoor ? 'door' : 'window',
        min,
        max,
        axis: nx ? 0 : 2,
        sign: nx || nz,
        face: faceForNormal(normal),
        tone: isDoor ? 'unlit' : windowToneForBox(style, a, b, placement.padElevation),
        layer: doorLayer ?? resolveOpeningWindowLayer(surface, grid, opening, style),
        frameLayer,
        backingLayer: doorLayer ?? cavityLayer,
      },
    );
  }
};

function facadeOpenings(product: WorldProduct): WorldSpatialBins<FacadeOpening> {
  const cached = FACADE_OPENINGS.get(product);
  if (cached) return cached;
  const surface = sourceTable(product);
  const index = new WorldSpatialBins<FacadeOpening>(product.heightfield.chunkSize);
  for (const settlement of product.settlements) {
    for (const placement of stackedPlacements(settlement.placements)) {
      const grid = product.structures?.[placement.structure]?.grid;
      if (grid) indexPlacementOpenings(index, surface, placement, grid, settlement.windowStyle);
    }
  }
  FACADE_OPENINGS.set(product, index);
  return index;
}

const resolveCoarseWallCell = (vol: ChunkVoxelVolume, opening: FacadeOpening): number => {
  const { min, max, axis, sign } = opening;
  const origin = axis === 0 ? vol.originX : vol.originZ;
  const cell = Math.floor(((min[axis] + max[axis]) * 0.5 - origin) / vol.stepM);
  const other = axis === 0 ? 2 : 0;
  const oOrigin = other === 0 ? vol.originX : vol.originZ;
  const oCell = Math.floor(((min[other] + max[other]) * 0.5 - oOrigin) / vol.stepM);
  const ly = Math.floor(((min[1] + max[1]) * 0.5 - vol.minY) / vol.stepY);
  const cx = axis === 0 ? cell : oCell;
  const cz = axis === 0 ? oCell : cell;
  if (getLayerLocal(vol, cx, ly, cz) >= 0) return cell;
  const prevX = axis === 0 ? cell - sign : oCell;
  const prevZ = axis === 0 ? oCell : cell - sign;
  return getLayerLocal(vol, prevX, ly, prevZ) >= 0 ? cell - sign : cell;
};

const emitOpeningFrame = (
  terrain: TerrainMeshBuffers,
  opening: FacadeOpening,
  wallPlane: number,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  scratch: ReturnType<typeof createArchFaceScratch>,
): void => {
  const { min, max, axis, sign, face, frameLayer } = opening;
  const other = axis === 0 ? 2 : 0;
  const framePlane = wallPlane + sign * DISTANT_FRAME_OFFSET_M;
  const { low, high } = scratch;
  const emitStrip = (u0: number, u1: number, y0: number, y1: number): void => {
    if (u1 <= u0 || y1 <= y0) return;
    low[axis] = high[axis] = framePlane;
    low[other] = u0;
    high[other] = u1;
    low[1] = y0;
    high[1] = y1;
    emitChunkArchFace(terrain, frameLayer, low, high, face, bounds, undefined, scratch);
  };
  const [u0, u1, y0, y1] = [min[other], max[other], min[1], max[1]];
  const t = Math.min(DISTANT_FRAME_WIDTH_M, (u1 - u0) * 0.25, (y1 - y0) * 0.25);
  emitStrip(u0, u0 + t, y0, y1);
  emitStrip(u1 - t, u1, y0, y1);
  emitStrip(u0 + t, u1 - t, y1 - t, y1);
  emitStrip(u0 + t, u1 - t, y0, y0 + t);
};

/** Projects recessed door silhouettes and translucent depth-aware room window proxies onto coarse outer faces. */
export function emitDistantOpenings(
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  terrain: TerrainMeshBuffers,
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
  const candidates = facadeOpenings(product).query({
    minX: bounds.minX - stepM,
    maxX: bounds.maxX + stepM,
    minZ: bounds.minZ - stepM,
    maxZ: bounds.maxZ + stepM,
  });
  if (candidates.length === 0) return;
  const scratch = createArchFaceScratch();
  const { low, high } = scratch;
  for (const opening of candidates) {
    const { min, max, axis, sign, face, tone, layer, backingLayer, kind } = opening;
    const origin = axis === 0 ? originX : originZ;
    const cell = resolveCoarseWallCell(vol, opening);
    const wallPlane = origin + (cell + (sign > 0 ? 1 : 0)) * stepM;
    const other = axis === 0 ? 2 : 0;
    const inset = kind === 'door' ? 0.08 : 0.1;
    low[other] = min[other] + inset;
    low[1] = min[1] + 0.1;
    high[other] = max[other] - inset;
    high[1] = max[1] - 0.1;
    low[axis] = high[axis] = wallPlane + sign * DISTANT_BACKING_OFFSET_M;
    emitChunkArchFace(terrain, backingLayer, low, high, face, bounds, undefined, scratch);
    emitOpeningFrame(terrain, opening, wallPlane, bounds, scratch);
    if (kind === 'window') {
      low[axis] = high[axis] = wallPlane + sign * DISTANT_GLASS_OFFSET_M;
      const target =
        tone !== 'amber' && windowTones ? getWindowToneBuffer(windowTones, tone) : windows;
      emitChunkArchFace(target, layer, low, high, face, bounds, undefined, scratch);
    }
  }
}
