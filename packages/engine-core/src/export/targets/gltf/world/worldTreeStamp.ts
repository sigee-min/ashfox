import { visitPlacementColumns } from '../../../../compiler/world/placement';
import type { ColumnGrid } from '../../../../compiler/world/columnGrid';
/**
 * Deterministic world natural-prop block stamping & tree canopy skylight shade projection.
 *
 * - Living trees (`WorldProduct.trees`) NEVER stamp solid bark blocks into `ChunkVoxelVolume`;
 *   their geometry is emitted continuously from `TreeHierarchy` (`worldTreeWood.ts` +
 *   `worldLeafBlocks.ts`). Here trees only mark their ground trunk footprint occupied for flora
 *   and project soft canopy shade into `ChunkLeafVolume` for dappled forest-floor skylight.
 * - Natural props (`WorldProduct.naturalProps`: boulders, fallen logs, shrubs/hedges) continue
 *   to stamp their compiled block variants into `ChunkVoxelVolume` / `ChunkLeafVolume`.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import type { WorldTreeVariant } from '../../../../compiler/world/treeVariant';
import {
  voxelIndex,
  getLayerWorld,
  setVoxelLocal,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkColumnScratch } from './worldColumns';
import {
  createEmptyLeafVolume,
  hasSubVoxelLocal,
  setLeafWorld,
  type ChunkLeafVolume,
} from './worldLeafVolume';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';
import { resolveWorldTreeHierarchy } from './worldTreeResolve';
import { placementPartBox } from '../../../../compiler/world/footprint';
import { stampCell } from '../../../../compiler/world/stampShape';

export type { ChunkLeafVolume };

/** Palette entry of a natural prop variant: a solid layer, or a leaf species. */
type TreeBlockCode = { readonly solid: string } | { readonly leaf: number };

type SurfaceTable = ChunkVoxelVolume['surface'];
const codeCache = new WeakMap<SurfaceTable, WeakMap<WorldTreeVariant, readonly TreeBlockCode[]>>();
const variantCodes = (
  surface: SurfaceTable,
  variant: WorldTreeVariant,
): readonly TreeBlockCode[] => {
  const cache = codeCache.get(surface) ?? new WeakMap<WorldTreeVariant, readonly TreeBlockCode[]>();
  codeCache.set(surface, cache);
  const hit = cache.get(variant);
  if (hit) return hit;
  const codes = variant.palette.map((name): TreeBlockCode => {
    const leaf = surface.leaves.codes.get(name);
    if (leaf) return { leaf };
    return { solid: name };
  });
  cache.set(variant, codes);
  return codes;
};

const localCell = (vol: ChunkVoxelVolume, wx: number, wy: number, wz: number) =>
  [
    Math.floor((wx - vol.originX) / vol.stepM),
    Math.floor((wy - vol.minY) / vol.stepY),
    Math.floor((wz - vol.originZ) / vol.stepM),
  ] as const;

/** Flags a ground column as occupied so flora and ground cover skip it. */
const markGroundOccupied = (
  vol: ChunkVoxelVolume,
  scratch: ChunkColumnScratch | undefined,
  wx: number,
  wz: number,
): void => {
  if (!scratch) return;
  const cx = Math.floor((wx - vol.originX) / vol.stepM);
  const cz = Math.floor((wz - vol.originZ) / vol.stepM);
  if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) return;
  scratch.flags[cz * vol.n + cx] = (scratch.flags[cz * vol.n + cx]! | 8) & 0xff;
};

const isInsideWorld = (wx: number, wz: number, half: number): boolean =>
  wx >= -half && wx < half && wz >= -half && wz < half;

/** Places one solid natural-prop voxel unless outside bounds or architecture/sub-voxel owns it. */
const placePropSolid = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  half: number,
  axis: number,
): boolean => {
  if (!isInsideWorld(wx, wz, half)) return false;
  const [cx, ly, cz] = localCell(vol, wx, wy, wz);
  if (ly < 0 || ly >= vol.height || cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) return false;
  if (vol.surfaceFlags[getLayerWorld(vol, wx, wy, wz)]?.architecture) return false;
  if (hasSubVoxelLocal(vol, cx, ly, cz)) return false;
  setVoxelLocal(vol, cx, ly, cz, layer);
  if (axis >= 0) vol.barkAxes.set(voxelIndex(vol, cx + 1, ly, cz + 1), axis);
  return true;
};

const placeLeaf = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  wx: number,
  wy: number,
  wz: number,
  species: number,
  groundY: number,
  half: number,
): void => {
  if (!isInsideWorld(wx, wz, half)) return;
  setLeafWorld(vol, lv, wx, wy, wz, species, groundY);
};

const stampBox = (entry: BlockPropEntry, i: number) =>
  placementPartBox(
    { position: [entry.x, entry.groundY, entry.z], facingDeg: 0 },
    stampCell(entry.stamp, i),
  );

const stampPropSolid = (
  vol: ChunkVoxelVolume,
  e: BlockPropEntry,
  grid: ColumnGrid,
  scratch?: ChunkColumnScratch,
): void => {
  const plan = e.stamp;
  const codes = variantCodes(vol.surface, plan.variant);
  const { cells } = plan.variant;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('solid' in code)) continue;
    const grain = plan.variant.grain[cells[i + 3]!]!;
    const axis = grain >= 0 && plan.rotSteps % 2 ? 2 - grain : grain;
    visitPlacementColumns(grid, stampBox(e, i), (wx, wy, wz) => {
      const placed = placePropSolid(
        vol,
        wx,
        wy,
        wz,
        vol.surface.index(code.solid),
        grid.size / 2,
        axis,
      );
      if (placed && wy === e.groundY) markGroundOccupied(vol, scratch, wx, wz);
    });
  }
};

const stampPropLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  e: BlockPropEntry,
  grid: ColumnGrid,
): void => {
  const plan = e.stamp;
  const codes = variantCodes(vol.surface, plan.variant);
  const { cells } = plan.variant;
  for (let i = 0; i < cells.length; i += 4) {
    const code = codes[cells[i + 3]!]!;
    if (!('leaf' in code)) continue;
    visitPlacementColumns(grid, stampBox(e, i), (wx, wy, wz) =>
      placeLeaf(vol, lv, wx, wy, wz, code.leaf, e.groundY, grid.size / 2),
    );
  }
};

const projectLobeShade = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  lobe: NonNullable<WorldTreeVariant['hierarchy']>['lobes'][number],
  code: number,
  groundY: number,
  half: number,
): void => {
  const [cx, cy, cz] = lobe.center;
  const [rx, ry, rz] = lobe.extent;
  const minX = vol.originX - vol.stepM;
  const maxX = vol.originX + (vol.n + 1) * vol.stepM;
  const minZ = vol.originZ - vol.stepM;
  const maxZ = vol.originZ + (vol.n + 1) * vol.stepM;
  if (cx + rx < minX || cx - rx > maxX || cz + rz < minZ || cz - rz > maxZ) return;
  const x0 = Math.max(Math.floor(minX), Math.floor(cx - rx));
  const x1 = Math.min(Math.ceil(maxX), Math.ceil(cx + rx));
  const z0 = Math.max(Math.floor(minZ), Math.floor(cz - rz));
  const z1 = Math.min(Math.ceil(maxZ), Math.ceil(cz + rz));
  const y0 = Math.floor(cy - ry * 0.75);
  const y1 = Math.ceil(cy + ry * 0.75);
  const invRx = 1 / Math.max(0.5, rx);
  const invRy = 1 / Math.max(0.5, ry);
  const invRz = 1 / Math.max(0.5, rz);
  const stepY = Math.max(1, vol.stepY);
  for (let wz = z0; wz <= z1; wz += vol.stepM) {
    const dz = (wz + 0.5 - cz) * invRz;
    const dz2 = dz * dz;
    for (let wx = x0; wx <= x1; wx += vol.stepM) {
      const dx = (wx + 0.5 - cx) * invRx;
      const horiz2 = dx * dx + dz2;
      if (horiz2 > 0.95) continue;
      for (let wy = y0; wy <= y1; wy += stepY) {
        const dy = (wy + 0.5 - cy) * invRy;
        if (horiz2 + dy * dy <= 0.95) placeLeaf(vol, lv, wx, wy, wz, code, groundY, half);
      }
    }
  }
};

/**
 * Projects continuous `TreeHierarchy` crown lobes into `ChunkLeafVolume` strictly for dappled
 * skylight attenuation on terrain below; never writes solid bark voxels into `vol`.
 */
const projectTreeCanopyShade = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  product: WorldProduct,
  e: BlockPropEntry,
  scratch?: ChunkColumnScratch,
): void => {
  const worldHierarchy = resolveWorldTreeHierarchy(product, e);
  if (!worldHierarchy) return;
  markGroundOccupied(vol, scratch, e.x, e.z);
  const half = product.heightfield.size * 0.5;
  for (const lobe of worldHierarchy.lobes) {
    const code = vol.surface.leaves.codes.get(lobe.species);
    if (code) projectLobeShade(vol, lv, lobe, code, e.groundY, half);
  }
};

/**
 * Stamps natural block props into `vol` / `lv` and projects living tree canopy shade into `lv`
 * for skylight attenuation. Living trees never stamp solid bark blocks into `vol`.
 */
export const stampWorldTrees = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  scratch?: ChunkColumnScratch,
  stampSolids = true,
): ChunkLeafVolume => {
  const lv = createEmptyLeafVolume(vol);
  const entries = getChunkBlockProps(product, vol.originX, vol.originZ);
  if (entries.length === 0) return lv;

  if (stampSolids) {
    for (const e of entries) {
      if (e.tree?.variant.hierarchy) {
        markGroundOccupied(vol, scratch, e.x, e.z);
        continue;
      }
      stampPropSolid(vol, e, product.heightfield, scratch);
    }
  }
  for (const e of entries) {
    if (e.tree?.variant.hierarchy) {
      projectTreeCanopyShade(vol, lv, product, e, scratch);
      continue;
    }
    stampPropLeaves(vol, lv, e, product.heightfield);
  }
  return lv;
};

const mostFrequent = <T>(counts: ReadonlyMap<T, number>): T | null => {
  let best: T | null = null;
  let bestCount = 0;
  for (const [item, count] of counts) {
    if (count > bestCount) {
      best = item;
      bestCount = count;
    }
  }
  return best;
};

const hierarchyCanopyLayer = (
  surface: SurfaceTable,
  hierarchy: NonNullable<WorldTreeVariant['hierarchy']>,
): number | null => {
  const leafCounts = new Map<number, number>();
  for (const lobe of hierarchy.lobes) {
    const code = surface.leaves.codes.get(lobe.species);
    if (code) leafCounts.set(code, (leafCounts.get(code) ?? 0) + 1);
  }
  const topLeaf = mostFrequent(leafCounts);
  if (topLeaf !== null) return surface.leaves.slots[topLeaf - 1]!;
  const firstBark = hierarchy.limbs[0]?.barkSurface;
  return firstBark ? surface.index(firstBark) : null;
};

const cellCanopyLayer = (surface: SurfaceTable, variant: WorldTreeVariant): number | null => {
  const codes = variantCodes(surface, variant);
  const leafCounts = new Map<number, number>();
  const solidCounts = new Map<string, number>();
  for (let i = 3; i < variant.cells.length; i += 4) {
    const code = codes[variant.cells[i]!]!;
    if ('leaf' in code) leafCounts.set(code.leaf, (leafCounts.get(code.leaf) ?? 0) + 1);
    else solidCounts.set(code.solid, (solidCounts.get(code.solid) ?? 0) + 1);
  }
  const topLeaf = mostFrequent(leafCounts);
  if (topLeaf !== null) return surface.leaves.slots[topLeaf - 1]!;
  const topSolid = mostFrequent(solidCounts);
  return topSolid !== null ? surface.index(topSolid) : null;
};

const canopyCache = new WeakMap<SurfaceTable, WeakMap<WorldTreeVariant, number | null>>();
const horizonCanopyLayer = (surface: SurfaceTable, variant: WorldTreeVariant): number | null => {
  const cache = canopyCache.get(surface) ?? new WeakMap<WorldTreeVariant, number | null>();
  canopyCache.set(surface, cache);
  if (cache.has(variant)) return cache.get(variant)!;
  const layer = variant.hierarchy
    ? hierarchyCanopyLayer(surface, variant.hierarchy)
    : cellCanopyLayer(surface, variant);
  cache.set(variant, layer);
  return layer;
};

const stampCanopyDisc = (
  vol: ChunkVoxelVolume,
  ax: number,
  ly: number,
  az: number,
  r: number,
  layer: number,
): void => {
  if (ly < 0) return;
  for (let dz = -r; dz <= r; dz += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      const [cx, cz] = [ax + dx, az + dz];
      if (dx * dx + dz * dz > r * r || cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) continue;
      setVoxelLocal(vol, cx, ly, cz, layer);
    }
  }
};

/** Horizon helper: one coarse canopy disc per tree at its true scaled variant height and crown width. */
export const stampHorizonTreeSilhouettes = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  for (const e of getChunkBlockProps(product, vol.originX, vol.originZ)) {
    if (!e.tree) continue;
    const layer = horizonCanopyLayer(vol.surface, e.tree.variant);
    if (layer === null) continue;
    const { heightM, maxRadius } = e.tree.variant;
    const scale = e.tree.scale;
    const topY = e.groundY + e.tree.yEmbed + heightM * scale - 1;
    const ly = Math.min(vol.height - 1, Math.floor((topY - vol.minY) / vol.stepY));
    const [ax, , az] = localCell(vol, e.x, topY, e.z);
    stampCanopyDisc(vol, ax, ly, az, Math.floor((maxRadius * scale) / vol.stepM), layer);
  }
};
