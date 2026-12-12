import { gableCellKey } from '../../compiler/structure/gableCoverage';
import type { CardinalFacing } from '../../project/structure/contract';
import type { GableCellKey, StructureGrid } from '../../compiler/structure/contract';
import type { PaletteStateMeta } from './paletteMeta';

interface GableWallDir {
  readonly dir: CardinalFacing;
  readonly ox: number;
  readonly oz: number;
  readonly alongX: boolean;
}

interface BlankGableStats {
  readonly area: number;
  readonly w: number;
  readonly h: number;
}

const isRoofSlopeAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  if (st <= 0) return false;
  const shape = paletteMeta[st]!.descriptor.shape;
  return shape === 'stair' || shape === 'slab';
};

const hasGableRoofFlank = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  axis: GableWallDir,
  v: number,
  u: number,
  y: number,
): boolean => {
  const ov = v + axis.ox + axis.oz;
  for (const fv of [v, ov]) {
    const x = axis.alongX ? u : fv;
    const z = axis.alongX ? fv : u;
    if (
      isRoofSlopeAt(grid, paletteMeta, x, y, z) ||
      isRoofSlopeAt(grid, paletteMeta, x, y + 1, z)
    ) {
      return true;
    }
  }
  return false;
};

const rowHasGableOpening = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  axis: GableWallDir,
  v: number,
  u0: number,
  u1: number,
  y: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (y < 0 || y >= h) return false;
  for (let u = u0; u <= u1; u += 1) {
    const x = axis.alongX ? u : v;
    const z = axis.alongX ? v : u;
    if (x < 0 || x >= w || z < 0 || z >= d) continue;
    const st = grid.voxels[(y * d + z) * w + x]!;
    if (st > 0 && paletteMeta[st]!.isOpening) return true;
  }
  return false;
};

const collectRowBounds = (cells: readonly number[], uLen: number, minY: number, hSpan: number) => {
  const minUs = new Int32Array(hSpan).fill(uLen);
  const maxUs = new Int32Array(hSpan).fill(-1);
  const counts = new Int32Array(hSpan);
  for (const idx of cells) {
    const ry = Math.floor(idx / uLen) - minY;
    const ru = idx % uLen;
    minUs[ry] = Math.min(minUs[ry]!, ru);
    maxUs[ry] = Math.max(maxUs[ry]!, ru);
    counts[ry] = counts[ry]! + 1;
  }
  return { minUs, maxUs, counts };
};

/** Detects blank unarticulated pitched-roof gable triangles lacking openings or truss articulation. */
export const detectBlankGable = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  axis: GableWallDir,
  v: number,
  uLen: number,
  _nearOpen: Uint8Array,
  minY: number,
  maxY: number,
  cells: readonly number[],
  articulatedSet: ReadonlySet<GableCellKey>,
): BlankGableStats | null => {
  if (cells.length < 6 || maxY - minY + 1 < 2) return null;
  const hSpan = maxY - minY + 1;
  const { minUs, maxUs, counts } = collectRowBounds(cells, uLen, minY, hSpan);
  let [gableArea, gableRows, maxRowW, lastRowW] = [0, 0, 0, 0];
  for (let ry = 0; ry < hSpan; ry += 1) {
    const count = counts[ry]!;
    if (count === 0) continue;
    const [y, u0, u1] = [minY + ry, minUs[ry]!, maxUs[ry]!];
    const flanked =
      hasGableRoofFlank(grid, paletteMeta, axis, v, u0 - 1, y) &&
      hasGableRoofFlank(grid, paletteMeta, axis, v, u1 + 1, y);
    if (!flanked) continue;
    if (rowHasGableOpening(grid, paletteMeta, axis, v, u0, u1, y)) return null;
    gableRows += 1;
    gableArea += count;
    lastRowW = u1 - u0 + 1;
    maxRowW = Math.max(maxRowW, lastRowW);
  }
  if (gableRows < 2 || gableArea < 9 || lastRowW >= maxRowW) return null;
  if (
    articulatedSet.size > 0 &&
    cells.some((idx) =>
      articulatedSet.has(gableCellKey(axis.dir, v, Math.floor(idx / uLen), idx % uLen)),
    )
  )
    return null;
  return { area: gableArea, w: maxRowW, h: gableRows };
};
