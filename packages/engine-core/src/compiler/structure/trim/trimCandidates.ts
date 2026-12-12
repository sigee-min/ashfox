import type { CardinalFacing } from '../../../project/structure/contract';
import { CARDINALS, OPPOSITE, nativeVoxelAt } from '../gridQuery';
import { buildBottomStairMask, buildMaskByPredicate } from '../mesh/greedyMask';
import { OUTWARD, isChimneyBrickTile } from '../mesh/subvoxelTrim';
import type { BlockDescriptor } from '../tiles/blocks';
import type { TrimCtx, V3 } from './context';

export type Span = { min: number; max: number };
type Slice = Map<number, Span>;
type StairLayer = {
  readonly cells: V3[];
  readonly rows: Map<CardinalFacing, Map<number, number[]>>;
};
export interface RoofCandidates {
  readonly slopes: Map<CardinalFacing, Map<number, Slice>>;
  readonly stairs: Map<number, StairLayer>;
  readonly bricks: V3[];
}

function bucket<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const value = create();
  map.set(key, value);
  return value;
}

export const orderedRows = <V>(map: ReadonlyMap<number, V>) => [...map].sort(([a], [b]) => a - b);

function addFlank(slices: Map<number, Slice>, v: number, y: number, u: number, maxY: number) {
  const rows = bucket(slices, v, () => new Map<number, Span>());
  for (let row = Math.max(1, y - 1); row <= Math.min(y, maxY - 2); row++) {
    const span = rows.get(row);
    if (!span) rows.set(row, { min: u, max: u });
    else {
      span.min = Math.min(span.min, u);
      span.max = Math.max(span.max, u);
    }
  }
}

// A flank can sit on the wall or one cell outward, at row height or one above.
function addSlope(index: RoofCandidates, ctx: TrimCtx['ctx'], x: number, y: number, z: number) {
  const [w, , d] = ctx.grid.size;
  for (const dir of CARDINALS) {
    const [ox, oz] = OUTWARD[dir];
    const v = oz ? z : x;
    const u = oz ? x : z;
    const inside = v - (oz || ox);
    const slices = bucket(index.slopes, dir, () => new Map<number, Slice>());
    addFlank(slices, v, y, u, ctx.maxY);
    if (inside >= 0 && inside < (oz ? d : w)) addFlank(slices, inside, y, u, ctx.maxY);
  }
}

function addStair(index: RoofCandidates, dir: CardinalFacing, x: number, y: number, z: number) {
  const layer = bucket(index.stairs, y, (): StairLayer => ({
    cells: [],
    rows: new Map(),
  }));
  layer.cells.push([x, y, z]);
  const rows = bucket(layer.rows, dir, () => new Map<number, number[]>());
  const ax = OUTWARD[dir][1] !== 0;
  bucket(rows, ax ? z : x, (): number[] => []).push(ax ? x : z);
}

const isSlope = (shape: BlockDescriptor['shape']) => shape === 'stair' || shape === 'slab';

export function indexRoofCandidates(ctx: TrimCtx['ctx']): RoofCandidates {
  const index: RoofCandidates = {
    slopes: new Map(),
    stairs: new Map(),
    bricks: [],
  };
  const { grid, descriptors, parsedStates, maxY } = ctx;
  const slopes = buildMaskByPredicate(descriptors, (d) => isSlope(d.shape));
  const bricks = buildMaskByPredicate(
    descriptors,
    (d) => d.shape === 'full' && isChimneyBrickTile(d.top),
  );
  if (!slopes.includes(1) && !bricks.includes(1)) return index;
  const stairs = buildBottomStairMask(descriptors, parsedStates);
  const [w, h, d] = grid.size;
  const plane = w * d;
  const limit = Math.min(maxY, h);
  // Preserve ascending y,z,x for bargeboards, chimney caps and each stair run.
  for (let i = plane; i < limit * plane; i++) {
    const state = grid.voxels[i]!;
    if (grid.customTags[i] !== null || (!slopes[state] && !bricks[state])) continue;
    const y = Math.floor(i / plane);
    const x = i % w;
    const z = Math.floor(i / w) % d;
    if (slopes[state]) addSlope(index, ctx, x, y, z);
    if (stairs[state]) addStair(index, OPPOSITE[parsedStates[state]!.facing], x, y, z);
    if (bricks[state] && y >= 3 && y < limit - 1) index.bricks.push([x, y, z]);
  }
  return index;
}

const isSlopeAt = (t: TrimCtx, x: number, y: number, z: number): boolean => {
  const st = nativeVoxelAt(t.ctx.grid, x, y, z);
  if (st <= 0) return false;
  const shape = t.ctx.descriptors[st]?.shape;
  return shape !== undefined && isSlope(shape);
};

export const hasRoofSlopeFlank = (
  t: TrimCtx,
  ax: boolean,
  v: number,
  ov: number,
  u: number,
  y: number,
): boolean => {
  const x = ax ? u : v;
  const z = ax ? v : u;
  if (isSlopeAt(t, x, y, z) || isSlopeAt(t, x, y + 1, z)) return true;
  const ox = ax ? u : v + ov;
  const oz = ax ? v + ov : u;
  return isSlopeAt(t, ox, y, oz) || isSlopeAt(t, ox, y + 1, oz);
};
