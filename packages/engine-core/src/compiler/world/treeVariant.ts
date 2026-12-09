import type { StructureGrid } from '../structure/contract';
import { isTreeBarkBlockName, isTreeLeafBlockName } from '../structure/tiles/treeBlocks';
import type { TreeSpeciesId } from '../../project/world/contract';

/**
 * One compiled `export design` variant of a catalog tree species: sparse block offsets from its
 * trunk anchor (`lx = lz = 0` the centre column, `ly = 0` the authored ground plane, `ly < 0`
 * buried roots). Plain arrays so the world product stays JSON-transferable to chunk workers.
 */
export interface WorldTreeVariant {
  readonly design: string;
  /** Bare bark-log and cutout-leaf block names the variant places. */
  readonly palette: readonly string[];
  /** Flat `[lx, ly, lz, paletteIndex]` quads in `(ly, lz, lx)` order. */
  readonly cells: readonly number[];
  /** Flat `[lx, lz, topLy]` bark columns standing on the ground plane (trunk collision). */
  readonly trunk: readonly number[];
  /** Top voxel above the ground plane, exclusive (metres, `1 block = 1 m`). */
  readonly heightM: number;
  /** Widest horizontal Chebyshev reach of any voxel from the anchor column (metres). */
  readonly maxRadius: number;
}

/**
 * Catalog trees a world stamps (`WorldProduct.trees`, one entry per imported `role = tree`
 * species), keyed by species; variants in design declaration order.
 */
export type WorldTreeCatalog = Readonly<
  Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>>
>;

const bareBlockName = (state: string): string => state.split('[')[0]!;

const isBark = (state: string | null): boolean =>
  state !== null && isTreeBarkBlockName(bareBlockName(state));

interface VariantPalette {
  readonly names: string[];
  /** Grid state index -> palette index (`-1` for air and non-tree states). */
  readonly remap: Int32Array;
}

const buildPalette = (grid: StructureGrid): VariantPalette => {
  const names: string[] = [];
  const byName = new Map<string, number>();
  const remap = new Int32Array(grid.states.length).fill(-1);
  grid.states.forEach((state, i) => {
    const name = bareBlockName(state);
    if (i === 0 || (!isTreeBarkBlockName(name) && !isTreeLeafBlockName(name))) return;
    let idx = byName.get(name);
    if (idx === undefined) {
      idx = names.length;
      names.push(name);
      byName.set(name, idx);
    }
    remap[i] = idx;
  });
  return { names, remap };
};

/**
 * Bark columns standing on the ground plane (stem, collar and buttresses; log axis is ignored
 * because overlapping limbs rewrite it): flat `[lx, lz, topLy]` triples, `topLy` the top of the
 * contiguous bark run above the ground row.
 */
const collectTrunk = (
  grid: StructureGrid,
  stateAt: (x: number, y: number, z: number) => string | null,
  ax: number,
  az: number,
): number[] => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const trunk: number[] = [];
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!isBark(stateAt(x, 0, z))) continue;
      let top = 0;
      while (top + 1 < h + oy && isBark(stateAt(x, top + 1, z))) top += 1;
      trunk.push(x - ax, z - az, top);
    }
  }
  return trunk;
};

/**
 * Compacts one evaluated `role = tree` design grid into the sparse block list world stamping
 * places: offsets from the trunk anchor (the grid's centre column, `ly = 0` the authored
 * ground plane), bark logs and cutout leaves only, in deterministic `(y, z, x)` order.
 */
interface VariantCells {
  readonly cells: number[];
  readonly heightM: number;
  readonly maxRadius: number;
}

/** Sparse `[lx, ly, lz, paletteIndex]` quads of every bark/leaf voxel, plus height and reach. */
const collectCells = (
  grid: StructureGrid,
  palette: VariantPalette,
  ax: number,
  az: number,
): VariantCells => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const cells: number[] = [];
  let [top, maxRadius] = [0, 0];
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    const code = v > 0 ? palette.remap[v]! : -1;
    if (code < 0) continue;
    const [x, z, y] = [i % w, Math.floor(i / w) % d, Math.floor(i / (w * d)) + oy];
    cells.push(x - ax, y, z - az, code);
    top = Math.max(top, y + 1);
    maxRadius = Math.max(maxRadius, Math.abs(x - ax), Math.abs(z - az));
  }
  return { cells, heightM: top, maxRadius };
};

/**
 * Compacts one evaluated `role = tree` design grid into the sparse block list world stamping
 * places: offsets from the trunk anchor (the grid's centre column, `ly = 0` the authored
 * ground plane), bark logs and cutout leaves only, in deterministic `(y, z, x)` order.
 */
export const compileWorldTreeVariant = (design: string, grid: StructureGrid): WorldTreeVariant => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const [ax, az] = [Math.floor(w / 2), Math.floor(d / 2)];
  const palette = buildPalette(grid);
  const stateAt = (x: number, y: number, z: number): string | null => {
    const v = grid.voxels[((y - oy) * d + z) * w + x]!;
    return v > 0 ? grid.states[v]! : null;
  };
  const { cells, heightM, maxRadius } = collectCells(grid, palette, ax, az);
  return {
    design,
    palette: palette.names,
    cells,
    trunk: collectTrunk(grid, stateAt, ax, az),
    heightM,
    maxRadius,
  };
};
