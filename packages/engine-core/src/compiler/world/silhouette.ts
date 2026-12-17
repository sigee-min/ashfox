import type { StructureGrid } from '../structure/contract';
import { doorPanelTile } from '../structure/mesh/subvoxel';
import { isInteriorVoxelDescriptor, type BlockDescriptor } from '../structure/tiles/blocks';

export const exteriorTile = (desc: BlockDescriptor) => {
  if (desc.shape === 'air' || isInteriorVoxelDescriptor(desc)) return null;
  if (desc.shape === 'door') return doorPanelTile(desc);
  return desc.shape === 'trapdoor' ? desc.top : desc.side;
};

export interface Silhouette {
  readonly offset: readonly [number, number];
  readonly footprint: readonly [number, number];
  readonly height: number;
  readonly surface: string;
}

const dominant = (counts: Map<string, number>) => {
  let best = '',
    max = 0;
  for (const [tile, n] of counts)
    if (n > max) {
      best = tile;
      max = n;
    }
  return best;
};

// Count the exposed skin rather than interior partitions, foundations or furniture.
export const measureSilhouette = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): Silhouette | undefined => {
  const [width, height, depth] = grid.size;
  const origin = grid.originY ?? 0;
  const tiles = descriptors.map(exteriorTile);
  const counts = new Map<string, number>();
  let x0 = width,
    x1 = 0,
    z0 = depth,
    z1 = 0,
    top = 0;
  const stride = width * depth;
  const vox = grid.voxels;
  const visible = (idx: number) => !!tiles[vox[idx]!];
  for (let idx = Math.max(0, -origin) * stride; idx < vox.length; idx++) {
    const tile = tiles[vox[idx]!];
    if (!tile) continue;
    const x = idx % width,
      z = Math.floor(idx / width) % depth,
      y = Math.floor(idx / stride);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x + 1);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z + 1);
    top = y + 1 + origin;
    const faces =
      Number(x === 0 || !visible(idx - 1)) +
      Number(x === width - 1 || !visible(idx + 1)) +
      Number(z === 0 || !visible(idx - width)) +
      Number(z === depth - 1 || !visible(idx + width)) +
      Number(y === height - 1 || !visible(idx + stride));
    if (faces) counts.set(tile, (counts.get(tile) ?? 0) + faces);
  }
  if (!top) return;
  return {
    offset: [(x0 + x1 - width) / 2, (z0 + z1 - depth) / 2],
    footprint: [x1 - x0, z1 - z0],
    height: top,
    surface: dominant(counts),
  };
};
