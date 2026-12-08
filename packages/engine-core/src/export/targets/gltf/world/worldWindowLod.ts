import type { StructureGrid } from '../../../../compiler/structure/contract';
import { structureFrameOffset } from '../../../../compiler/structure/meta/frame';
import type { WorldCompiledPlacement, WorldProduct } from '../../../../compiler/world/contract';
import { placementWorldDirection, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins } from '../../../../compiler/world/spatialBins';
import type { Vec3 } from '../../../../model/identity';
import type { CubeFaceDirection } from '../../../../model/scene';
import type { CardinalFacing } from '../../../../project/structure/contract';
import { emitChunkArchFace, faceForNormal } from './worldArchTrims';
import { WORLD_WINDOW_GLOW_LAYER } from './worldAtlas';
import type { TerrainMeshBuffers } from './worldBuffer';
import type { ChunkVoxelVolume } from './worldChunkVolume';

const OUT: Readonly<Record<CardinalFacing, Vec3>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};

interface FacadeWindow {
  readonly min: Vec3;
  readonly max: Vec3;
  readonly axis: 0 | 2;
  readonly sign: number;
  readonly face: CubeFaceDirection;
}

const FACADE_WINDOWS = new WeakMap<WorldProduct, WorldSpatialBins<FacadeWindow>>();

function indexPlacementWindows(
  index: WorldSpatialBins<FacadeWindow>,
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
): void {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
  for (const opening of grid.openings) {
    if (opening.kind !== 'window' && opening.kind !== 'bay_window') continue;
    if (opening.connectsRooms?.length) continue;
    const [x, y, z] = opening.to;
    const a = point(opening.from);
    const b = point([x + 1, y + 1, z + 1]);
    const normal = placementWorldDirection(placement, OUT[opening.wall]);
    const [nx, , nz] = normal;
    const axis = nx ? 0 : 2;
    const sign = nx || nz;
    const face = faceForNormal(normal);
    const min: Vec3 = [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])];
    const max: Vec3 = [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])];
    index.add(
      { minX: min[0], maxX: max[0], minZ: min[2], maxZ: max[2] },
      { min, max, axis, sign, face },
    );
  }
}

function facadeWindows(product: WorldProduct): WorldSpatialBins<FacadeWindow> {
  const cached = FACADE_WINDOWS.get(product);
  if (cached) return cached;
  const index = new WorldSpatialBins<FacadeWindow>(product.heightfield.chunkSize);
  for (const settlement of product.settlements) {
    for (const placement of settlement.placements) {
      const grid = product.structures?.[placement.structure]?.grid;
      if (!grid) continue;
      indexPlacementWindows(index, placement, grid);
    }
  }
  FACADE_WINDOWS.set(product, index);
  return index;
}

/** Projects simple amber panels onto the containing coarse voxel's outer face. */
export function emitDistantWindows(
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  windows: TerrainMeshBuffers,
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
  for (const window of candidates) {
    const { min, max, axis, sign, face } = window;
    const origin = axis === 0 ? originX : originZ;
    const center = (min[axis] + max[axis]) * 0.5;
    const cell = Math.floor((center - origin) / stepM);
    const plane = origin + (cell + (sign > 0 ? 1 : 0)) * stepM + sign * 0.01;
    const low: [number, number, number] = [min[0] + 0.1, min[1] + 0.12, min[2] + 0.1];
    const high: [number, number, number] = [max[0] - 0.1, max[1] - 0.12, max[2] - 0.1];
    low[axis] = high[axis] = plane;
    emitChunkArchFace(windows, WORLD_WINDOW_GLOW_LAYER, low, high, face, bounds);
  }
}
