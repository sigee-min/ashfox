import type { Bounds2, LotSupport, UsableGrid } from './frontage/types';
import type { CardinalDir, WalkCell } from './access';
import type { Run } from './regional/volume';

export type SupportCell = WalkCell & { readonly owner?: string };
export type ResolvedSupport = {
  readonly interval: readonly [number, number];
  readonly facing: CardinalDir;
  readonly footprint: Bounds2;
  readonly clearance: number;
} & (
  | { readonly mode: 'floating'; readonly origin: WalkCell }
  | {
      readonly mode: 'contact';
      readonly predicate: LotSupport | 'socket';
      readonly normal: WalkCell;
      readonly tangent: WalkCell;
      readonly contacts: readonly [SupportCell, ...SupportCell[]];
    }
);

/** A loose block occupies both ticks of one voxel on the finished grade. */
export const freeVoxel = (y: number, occupied?: readonly Run[]) =>
  Number.isSafeInteger(y / 2) && !occupied?.some(({ low, high }) => low < y + 2 && high > y);

/** A signed contact interval is inclusive. Query the exposed face, never the column maximum. */
export function patch(
  runs: readonly Run[],
  low: number,
  high: number,
  down: boolean,
  clearance: number,
) {
  return runs.find((run, i) => {
    const y = down ? run.low : run.high;
    if (y < low || y > high) return false;
    const gap = down ? y - (runs[i - 1]?.high ?? -Infinity) : (runs[i + 1]?.low ?? Infinity) - y;
    return gap >= clearance;
  });
}

/** The street or pier belongs to the water touching its support face. */
export function groundLine(grid: UsableGrid, i: number) {
  const bed = grid.heightTicks[i]!;
  return grid.media[i]?.find((r) => r.low === bed)?.high ?? bed;
}

/** The grade locates the connected span. Grading may move that span's face, not its ceiling. */
export function groundPatch(
  grid: UsableGrid,
  i: number,
  predicate: LotSupport,
  grade = grid.heightTicks[i]!,
  clearance = 0,
  draft = 0,
) {
  const wet = grid.water[i] !== 0;
  if ((wet && predicate === 'land') || (!wet && predicate === 'water')) return null;
  const runs = grid.columns[i]!;
  const base = grid.heightTicks[i]!;
  const level = wet ? groundLine(grid, i) : grade;
  if (wet && level - base < draft) return null;
  if (!patch(runs, base, base, false, Math.max(0, level + clearance - base))) return null;
  return level;
}

export function binding(
  footprint: Bounds2,
  facing: CardinalDir,
  interval: readonly [number, number],
  clearance: number,
  predicate: LotSupport | 'socket',
  normal: WalkCell,
  contacts: SupportCell[],
): ResolvedSupport {
  const tangent = normal.y
    ? { x: facing.dz, y: 0, z: -facing.dx }
    : { x: normal.z, y: 0, z: -normal.x };
  const [first, ...rest] = contacts.sort((a, b) => {
    const left = a.owner ?? '',
      right = b.owner ?? '';
    return left < right ? -1 : left > right ? 1 : a.x - b.x || a.y - b.y || a.z - b.z;
  });
  if (!first) throw new Error('Empty contact patch');
  return {
    mode: 'contact',
    footprint,
    facing,
    interval,
    clearance,
    predicate,
    normal,
    tangent,
    contacts: [first, ...rest],
  };
}
