import type { StructureGrid } from '../structure/contract';
import { isInteriorVoxelDescriptor } from '../structure/tiles';
import {
  extractStructureCrownLobes,
  structureLobesToVariantSpace,
  type CrownLobe,
} from '../structure/tree/crownLobes';
import { shiftTreeHierarchyXZ } from '../structure/tree/hierarchy';
import type { TreeHierarchy } from '../structure/tree/limbSample';

import type { TreeSpeciesId } from '../../project/world/contract';

/**
 * One compiled `export design` variant of a catalog tree species or natural prop family: sparse
 * block offsets from its anchor (`lx = lz = 0` the centre column, `ly = 0` the authored ground plane, `ly < 0`
 * buried roots). Plain arrays so the world product stays JSON-transferable to chunk workers.
 */
export interface WorldTreeVariant extends VariantCells {
  /** Palette-aligned local grain axes, 0=x, 1=y, 2=z, -1=non-bark. */
  readonly grain: readonly number[];
  readonly design: string;
  /** Bare block names the variant places (bark logs and cutout leaves for trees). */
  readonly palette: readonly string[];
  /** Flat `[lx, lz, topLy]` solid columns standing on the ground plane (trunk/footprint). */
  readonly trunk: readonly number[];
  /** Variant-local seeded crown lobes anchored at the trunk origin (omitted for leafless props). */
  readonly lobes?: readonly CrownLobe[];
  /** Variant-local deterministic subvoxel tree hierarchy (present for all tapered tree variants). */
  readonly hierarchy?: TreeHierarchy;
}

/**
 * Catalog trees a world stamps (`WorldProduct.trees`, one entry per imported tree-tagged
 * species), keyed by species; variants in design declaration order.
 */
export type WorldTreeCatalog = Readonly<
  Partial<Record<TreeSpeciesId, readonly WorldTreeVariant[]>>
>;

type Cell = StructureGrid['states'][number];
type KeepBlock = (state: Cell) => boolean;
const keepPropBlock: KeepBlock = ({ descriptor }) =>
  descriptor.shape !== 'air' && !isInteriorVoxelDescriptor(descriptor);
interface VariantPalette {
  readonly names: string[];
  readonly grain: number[];
  /** Grid state index -> palette index (`-1` for air and non-tree states). */
  readonly remap: Int32Array;
}

const grainAxis = (state: Cell) => (state.descriptor.bark ? (state.axis ?? 'y') : null);
const buildPalette = (
  grid: StructureGrid,
  keep: KeepBlock,
  leafBlocks: ReadonlyMap<string, string>,
): VariantPalette => {
  const names: string[] = [];
  const grain: number[] = [];
  const byName = new Map<string, number>();
  const remap = new Int32Array(grid.states.length).fill(-1);
  grid.states.forEach((state, i) => {
    const name = state.block;
    if (i === 0 || !keep(state)) return;
    const axis = grainAxis(state);
    const key = axis ? name + ':' + axis : name;
    let idx = byName.get(key);
    if (idx === undefined) {
      idx = names.length;
      names.push(leafBlocks.has(name) ? name : state.descriptor.side);
      grain.push(axis === null ? -1 : 'xyz'.indexOf(axis));
      byName.set(key, idx);
    }
    remap[i] = idx;
  });
  return { names, remap, grain };
};

/**
 * Grounded columns standing on the ground plane (tree stem, collar and buttresses; log axis is
 * ignored because overlapping limbs rewrite it): flat `[lx, lz, topLy]` triples, `topLy` the
 * top of the contiguous `isGrounded` run above the ground row.
 */
const collectTrunk = (
  grid: StructureGrid,
  stateAt: (x: number, y: number, z: number) => Cell | null,
  isGrounded: (state: Cell | null) => boolean,
  ax: number,
  az: number,
): number[] => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const trunk: number[] = [];
  for (let z = 0; z < d; z += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!isGrounded(stateAt(x, 0, z))) continue;
      let top = 0;
      while (top + 1 < h + oy && isGrounded(stateAt(x, top + 1, z))) top += 1;
      trunk.push(x - ax, z - az, top);
    }
  }
  return trunk;
};

/**
 * Compacts one evaluated tree-tagged design grid into the sparse block list world stamping
 * places: offsets from the trunk anchor (the grid's centre column, `ly = 0` the authored
 * ground plane), bark logs and cutout leaves only, in deterministic `(y, z, x)` order.
 */
interface VariantCells {
  /** Occupied local bounds, inclusive. Empty variants and bare snags have no canopy. */
  readonly bounds: readonly [number, number, number, number, number, number] | null;
  readonly canopyClearanceM: number | null;
  /** All solid root columns at or below grade, flat [x,z] pairs. */
  readonly rootFootprint: readonly number[];
  /** Flat [x,y,z,paletteIndex] quads in y,z,x order. */
  readonly cells: readonly number[];
  readonly heightM: number;
  readonly maxRadius: number;
}

/** Sparse `[lx, ly, lz, paletteIndex]` quads of every bark/leaf voxel, plus height and reach. */
const collectCells = (
  grid: StructureGrid,
  palette: VariantPalette,
  ax: number,
  az: number,
  leafBlocks: ReadonlyMap<string, string>,
): VariantCells => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const cells: number[] = [];
  const roots = new Set<number>();
  const rootFootprint: number[] = [];
  const leaves = palette.names.map((name) => leafBlocks.has(name));
  let low = Infinity,
    x0 = Infinity,
    x1 = -Infinity,
    z0 = Infinity,
    z1 = -Infinity;
  let [top, maxRadius] = [0, 0];
  for (let i = 0; i < grid.voxels.length; i += 1) {
    const v = grid.voxels[i]!;
    const code = v > 0 ? palette.remap[v]! : -1;
    if (code < 0) continue;
    const [x, z, y] = [i % w, Math.floor(i / w) % d, Math.floor(i / (w * d)) + oy];
    cells.push(x - ax, y, z - az, code);
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    z0 = Math.min(z0, z);
    z1 = Math.max(z1, z);
    if (leaves[code]) low = Math.min(low, y);
    else if (y <= 0 && !roots.has(z * w + x)) {
      roots.add(z * w + x);
      rootFootprint.push(x - ax, z - az);
    }
    top = Math.max(top, y + 1);
    maxRadius = Math.max(maxRadius, Math.abs(x - ax), Math.abs(z - az));
  }
  return {
    cells,
    heightM: top,
    maxRadius,
    rootFootprint,
    canopyClearanceM: Number.isFinite(low) ? low : null,
    bounds: cells.length
      ? [x0 - ax, cells[1]!, z0 - az, x1 - ax, cells[cells.length - 3]!, z1 - az]
      : null,
  };
};

const compileBlockVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
  keep: KeepBlock,
  isGrounded: KeepBlock,
): WorldTreeVariant => {
  const [w, , d] = grid.size;
  const oy = grid.originY ?? 0;
  const [ax, az] = [Math.floor(w / 2), Math.floor(d / 2)];
  const palette = buildPalette(grid, keep, leafBlocks);
  const stateAt = (x: number, y: number, z: number): Cell | null => {
    const v = grid.voxels[((y - oy) * d + z) * w + x]!;
    return v > 0 ? grid.states[v]! : null;
  };
  const grounded = (state: Cell | null): boolean => state !== null && isGrounded(state);

  const lobes = structureLobesToVariantSpace(
    extractStructureCrownLobes(grid, leafBlocks),
    grid.size,
  );
  return {
    design,
    palette: palette.names,
    grain: palette.grain,
    ...collectCells(grid, palette, ax, az, leafBlocks),
    trunk: collectTrunk(grid, stateAt, grounded, ax, az),
    ...(lobes.length > 0 ? { lobes } : {}),
  };
};

const collectHierarchyPalette = (
  hierarchy: TreeHierarchy,
): { readonly palette: readonly string[]; readonly grain: readonly number[] } => {
  const palette: string[] = [];
  const grain: number[] = [];
  const seen = new Set<string>();
  const add = (name: string, axis: number): void => {
    if (seen.has(name)) return;
    seen.add(name);
    palette.push(name);
    grain.push(axis);
  };
  for (const limb of hierarchy.limbs) add(limb.barkSurface, 1);
  for (const lobe of hierarchy.lobes) add(lobe.species, -1);
  return { palette, grain };
};

const collectHierarchyRootFootprint = (hierarchy: TreeHierarchy): readonly number[] => {
  const rootSet = new Set<string>();
  const rootFootprint: number[] = [];
  const pushRoot = (rx: number, rz: number): void => {
    const key = `${rx},${rz}`;
    if (rootSet.has(key)) return;
    rootSet.add(key);
    rootFootprint.push(rx, rz);
  };
  pushRoot(0, 0);
  for (const [rx, rz] of hierarchy.rootAnchors) pushRoot(Math.round(rx), Math.round(rz));
  for (const limb of hierarchy.limbs) {
    for (const s of limb.samples) {
      if (s.pos[1] <= 0.25) pushRoot(Math.round(s.pos[0]), Math.round(s.pos[2]));
    }
  }
  return rootFootprint;
};

const compileHierarchyTreeVariant = (design: string, grid: StructureGrid): WorldTreeVariant => {
  const [w, , d] = grid.size;
  const dx = w * 0.5 - Math.floor(w / 2) - 0.5;
  const dz = d * 0.5 - Math.floor(d / 2) - 0.5;
  const hierarchy = shiftTreeHierarchyXZ(grid.treeHierarchy!, dx, dz);
  const { palette, grain } = collectHierarchyPalette(hierarchy);
  const rootFootprint = collectHierarchyRootFootprint(hierarchy);
  const trunkTop = hierarchy.limbs
    .filter((l) => l.kind === 'trunk')
    .reduce((top, l) => Math.max(top, ...l.samples.map((s) => s.pos[1])), 0);
  const trunk = trunkTop > 0 ? [0, 0, Math.floor(trunkTop)] : [];
  return {
    design,
    palette,
    grain,
    cells: [],
    bounds: hierarchy.limbs.length > 0 || hierarchy.lobes.length > 0 ? hierarchy.bounds : null,
    heightM: hierarchy.heightM,
    maxRadius: hierarchy.maxRadius,
    canopyClearanceM: hierarchy.canopyClearanceM,
    rootFootprint,
    trunk,
    ...(hierarchy.lobes.length > 0 ? { lobes: hierarchy.lobes } : {}),
    hierarchy,
  };
};

/**
 * Compiles one evaluated tree-tagged design grid into a canonical `WorldTreeVariant` backed by
 * its continuous `TreeHierarchy` (with zero live voxel block stamping).
 */
export const compileWorldTreeVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
): WorldTreeVariant => {
  if (grid.treeHierarchy) return compileHierarchyTreeVariant(design, grid);
  return compileBlockVariant(
    design,
    grid,
    leafBlocks,
    (state) => state.descriptor.bark || leafBlocks.has(state.block),
    (state) => state.descriptor.bark,
  );
};

/**
 * Compacts one evaluated prop-tagged natural design grid (boulder, fallen log, shrub/hedge)
 * the same way: every solid block from the centre column anchor; its footprint is every
 * column holding a block on the authored ground plane.
 */
export const compileWorldPropVariant = (
  design: string,
  grid: StructureGrid,
  leafBlocks: ReadonlyMap<string, string>,
): WorldTreeVariant => compileBlockVariant(design, grid, leafBlocks, keepPropBlock, keepPropBlock);
