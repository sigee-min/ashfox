import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../../project/structure/state';
import { withStairFacing, type StateResolve, type VoxelPut } from '../ops/octagon';

export interface DeckRoofSpec {
  readonly style: 'flat_parapet' | 'cantilever' | 'armored_bulkhead';
  readonly axis: 'x' | 'z';
  readonly stair: string;
  readonly trim?: string;
  readonly ridge: string;
  readonly gable?: string;
  readonly overhang: number;
  readonly battlement?: boolean;
}

const putResolved = (
  x: number,
  y: number,
  z: number,
  key: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  const res = resolve(key, owner, [x, y, z]);
  put(x, y, z, res.state, res.assetAlias);
  cells.push([x, y, z]);
};

const putInwardCoping = (
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing | null,
  key: string,
  fallbackKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  const res = resolve(key, owner, [x, y, z]);
  const parsed = parseBlockState(res.state);
  if (facing && parsed.name.endsWith('_stairs')) {
    put(x, y, z, withStairFacing(res.state, facing), null);
    cells.push([x, y, z]);
    return;
  }
  putResolved(x, y, z, facing ? key : fallbackKey, resolve, owner, put, cells);
};

const inwardFacing = (
  x: number,
  z: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
): CardinalFacing | null => {
  const onX = x === x0 || x === x1;
  const onZ = z === z0 || z === z1;
  if (onX && onZ) return null;
  if (z === z0) return 'south';
  if (z === z1) return 'north';
  return x === x0 ? 'east' : 'west';
};

const toTopSlabIfSlab = (state: string): string => {
  const parsed = parseBlockState(state);
  if (!parsed.name.endsWith('_slab')) return state;
  return formatBlockState({ name: parsed.name, properties: { ...parsed.properties, type: 'top' } });
};

const isSkylightCell = (x: number, z: number, min: IntVec3, max: IntVec3): boolean => {
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (w < 5 || d < 5) return false;
  const cx = Math.floor((min[0] + max[0]) / 2);
  const cz = Math.floor((min[2] + max[2]) / 2);
  const rx = w >= 8 ? 1 : 0;
  const rz = d >= 8 ? 1 : 0;
  return (
    x >= Math.max(min[0] + 2, cx - rx) &&
    x <= Math.min(max[0] - 2, cx + rx) &&
    z >= Math.max(min[2] + 2, cz - rz) &&
    z <= Math.min(max[2] - 2, cz + rz)
  );
};

const emitParapetMechanical = (
  min: IntVec3,
  max: IntVec3,
  y: number,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (w < 6 || d < 6 || y > max[1]) return;
  const mx = min[0] + 2;
  const mz = min[2] + 2;
  const mw = w >= 8 ? 2 : 1;
  for (let dx = 0; dx < mw; dx += 1) {
    put(mx + dx, y, mz, 'minecraft:smooth_stone', null);
    cells.push([mx + dx, y, mz]);
  }
  if (y + 1 <= max[1]) {
    put(mx, y + 1, mz, 'minecraft:iron_bars', null);
    cells.push([mx, y + 1, mz]);
  }
};

const emitParapetDeck = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const y0 = min[1];
  const deckKey = op.gable ?? op.ridge;
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      if (isSkylightCell(x, z, min, max)) {
        put(x, y0, z, 'minecraft:glass', null);
      } else {
        const res = resolve(deckKey, owner, [x, y0, z]);
        const state = y0 + 1 <= max[1] ? toTopSlabIfSlab(res.state) : res.state;
        put(x, y0, z, state, res.assetAlias);
      }
      cells.push([x, y0, z]);
    }
  }
};

const emitParapetRim = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const y = min[1] + 1;
  const deckKey = op.gable ?? op.ridge;
  const rimKey = op.trim ?? deckKey;
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      if (x !== min[0] && x !== max[0] && z !== min[2] && z !== max[2]) continue;
      const dir = inwardFacing(x, z, min[0], max[0], min[2], max[2]);
      putInwardCoping(x, y, z, dir, rimKey, deckKey, resolve, owner, put, cells);
      if (op.battlement && y + 1 <= max[1] && (!dir || (x + z) % 2 === 0)) {
        putResolved(x, y + 1, z, op.ridge, resolve, owner, put, cells);
      }
    }
  }
};

/** Emits flat_parapet roof: weatherproof deck + skylight + perimeter parapet + rooftop mechanical unit. */
export const emitFlatParapetRoof = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  emitParapetDeck(op, min, max, put, resolve, owner, cells);
  if (min[1] + 1 > max[1]) return;
  emitParapetRim(op, min, max, put, resolve, owner, cells);
  emitParapetMechanical(min, max, min[1] + 1, put, cells);
};

const emitCantileverFin = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  y: number,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (y > max[1] || w < 6 || d < 6) return;
  const finKey = op.gable ?? op.ridge;
  if (op.axis === 'x') {
    const cz = Math.floor((min[2] + max[2]) / 2);
    for (let x = min[0] + 1; x <= max[0] - 1; x += 1) {
      putResolved(x, y, cz, finKey, resolve, owner, put, cells);
    }
    return;
  }
  const cx = Math.floor((min[0] + max[0]) / 2);
  for (let z = min[2] + 1; z <= max[2] - 1; z += 1) {
    putResolved(cx, y, z, finKey, resolve, owner, put, cells);
  }
};

/** Emits cantilever roof: recessed structural neck + thin cantilevered overhang canopy. */
export const emitCantileverRoof = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const y0 = min[1];
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  const inset = op.overhang > 0 && w >= 5 && d >= 5 ? 1 : 0;
  const neckKey = op.gable ?? op.ridge;
  for (let z = min[2] + inset; z <= max[2] - inset; z += 1) {
    for (let x = min[0] + inset; x <= max[0] - inset; x += 1) {
      putResolved(x, y0, z, neckKey, resolve, owner, put, cells);
    }
  }
  if (y0 + 1 > max[1]) return;
  const edgeKey = op.trim ?? op.ridge;
  for (let z = min[2]; z <= max[2]; z += 1) {
    for (let x = min[0]; x <= max[0]; x += 1) {
      const onEdge = x === min[0] || x === max[0] || z === min[2] || z === max[2];
      putResolved(x, y0 + 1, z, onEdge ? edgeKey : op.ridge, resolve, owner, put, cells);
    }
  }
  emitCantileverFin(op, min, max, y0 + 2, put, resolve, owner, cells);
};

const emitArmorTier = (
  y: number,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  slopeKey: string,
  deckKey: string,
  resolve: StateResolve,
  owner: string,
  put: VoxelPut,
  cells: IntVec3[],
): void => {
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const onPerim = x === x0 || x === x1 || z === z0 || z === z1;
      if (!onPerim) {
        putResolved(x, y, z, deckKey, resolve, owner, put, cells);
        continue;
      }
      const dir = inwardFacing(x, z, x0, x1, z0, z1);
      putInwardCoping(x, y, z, dir, slopeKey, deckKey, resolve, owner, put, cells);
    }
  }
};

const emitBulkheadVentsAndAntenna = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  y: number,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (y > max[1] || w < 6 || d < 6) return;
  const cx = Math.floor((min[0] + max[0]) / 2);
  const cz = Math.floor((min[2] + max[2]) / 2);
  const xSpan: readonly [number, number] = op.axis === 'x' ? [min[0] + 2, max[0] - 2] : [cx, cx];
  const zSpan: readonly [number, number] = op.axis === 'z' ? [min[2] + 2, max[2] - 2] : [cz, cz];
  for (let z = zSpan[0]; z <= zSpan[1]; z += 1) {
    for (let x = xSpan[0]; x <= xSpan[1]; x += 1) {
      putResolved(x, y, z, op.ridge, resolve, owner, put, cells);
    }
  }
  const ax = min[0] + 2;
  const az = min[2] + 2;
  put(ax, y, az, 'minecraft:iron_bars', null);
  cells.push([ax, y, az]);
  if (y + 1 <= max[1]) {
    put(ax, y + 1, az, 'minecraft:iron_bars', null);
    cells.push([ax, y + 1, az]);
  }
};

/** Emits armored_bulkhead roof: stepped chamfered armor tiers with rooftop spine vents & antenna. */
export const emitArmoredBulkheadRoof = (
  op: DeckRoofSpec,
  min: IntVec3,
  max: IntVec3,
  put: VoxelPut,
  resolve: StateResolve,
  owner: string,
  cells: IntVec3[],
): void => {
  const deckKey = op.gable ?? op.ridge;
  emitArmorTier(
    min[1],
    min[0],
    max[0],
    min[2],
    max[2],
    op.stair,
    deckKey,
    resolve,
    owner,
    put,
    cells,
  );
  const w = max[0] - min[0] + 1;
  const d = max[2] - min[2] + 1;
  if (min[1] + 1 <= max[1] && w >= 5 && d >= 5) {
    emitArmorTier(
      min[1] + 1,
      min[0] + 1,
      max[0] - 1,
      min[2] + 1,
      max[2] - 1,
      op.trim ?? op.stair,
      deckKey,
      resolve,
      owner,
      put,
      cells,
    );
    emitBulkheadVentsAndAntenna(op, min, max, min[1] + 2, put, resolve, owner, cells);
  }
};
