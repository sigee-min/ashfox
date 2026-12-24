/**
 * Walks the tile tree of a world: finest tiles in Morton order with one job per worker in work,
 * and each parent as soon as its four children are built. Held at any time: the tiles in work, the
 * finished siblings along one path to a root, and a fixed number of slices for their halos.
 */
import { regionalTile, type RegionalPlan } from '../../../../../compiler/world/regional';
import type { TileRange } from '../../../../../compiler/world/regions';
import { cutLeaf, sliceOf, type TileSlice } from './leafInput';
import type { BuiltTile, Decoration, LeafInput, Placement } from './types';
import type { RegionalContext, RegionalJob } from './types';

/** Slices kept for halos; Morton order comes back to a neighbour before this many others. */
const SLICES_KEPT = 64;

/** Workers that build tiles; `run` may be called `size` times before the first result. */
export interface RegionalPool {
  readonly size: number;
  readonly run: (job: RegionalJob) => Promise<BuiltTile>;
  readonly close: () => Promise<void>;
}

/** The largest amounts held at once. */
export interface RegionalMarks {
  slices: number;
  inWork: number;
  /** Built tiles whose columns wait for their parent, with those in work. */
  tiles: number;
}

export interface WalkInput {
  readonly plan: RegionalPlan;
  readonly context: RegionalContext;
  readonly pool: RegionalPool;
  readonly bounds: TileRange;
  readonly signal?: AbortSignal;
  readonly marks: RegionalMarks;
}

export interface WalkedTile {
  readonly level: number;
  readonly x: number;
  readonly z: number;
  readonly built: BuiltTile;
  /** Bit `dz * 2 + dx` for each child that exists; 0 for a finest tile. */
  readonly children: number;
  /** What a finest tile owns. */
  readonly placements: readonly Placement[];
  readonly decorations: readonly Decoration[];
}

/** Whether the tile `(level, x, z)` covers a finest tile of the world. */
export const inBounds = (bounds: TileRange, level: number, x: number, z: number): boolean => {
  const side = 2 ** level;
  return (
    x * side < bounds.maxTx &&
    (x + 1) * side > bounds.minTx &&
    z * side < bounds.maxTz &&
    (z + 1) * side > bounds.minTz
  );
};

const childAt = (x: number, z: number, child: number): readonly [number, number] => [
  2 * x + (child & 1),
  2 * z + (child >> 1),
];

/** Finest tiles under `(level, x, z)` in the order the walk takes them. */
function* mortonLeaves(
  bounds: TileRange,
  level: number,
  x: number,
  z: number,
): Generator<readonly [number, number]> {
  if (!inBounds(bounds, level, x, z)) return;
  if (level === 0) {
    yield [x, z];
    return;
  }
  for (let child = 0; child < 4; child += 1) {
    yield* mortonLeaves(bounds, level - 1, ...childAt(x, z, child));
  }
}

const leafCutter = ({ plan, context, bounds, marks }: WalkInput) => {
  const flights = new Set(plan.flights.map((flight) => flight.id));
  const kept = new Map<string, TileSlice>();
  const slice = (tx: number, tz: number): TileSlice | null => {
    if (!inBounds(bounds, 0, tx, tz)) return null;
    const key = `${tx},${tz}`;
    const found = kept.get(key) ?? sliceOf(regionalTile(plan, { tx, tz }), context);
    kept.delete(key);
    kept.set(key, found);
    if (kept.size > SLICES_KEPT) kept.delete(kept.keys().next().value!);
    marks.slices = Math.max(marks.slices, kept.size);
    return found;
  };
  return ([tx, tz]: readonly [number, number]): LeafInput => {
    const around: (TileSlice | null)[] = [];
    for (let at = 0; at < 9; at += 1) {
      around.push(slice(tx + (at % 3) - 1, tz + Math.floor(at / 3) - 1));
    }
    return cutLeaf(around, context, flights);
  };
};

/** What a parent takes from a child. */
type Visited = Pick<WalkedTile, 'built' | 'placements'>;

/** What a parent is built from and holds: every placement of its children, by id. */
const gathered = (visited: readonly (Visited | null)[]) => ({
  children: visited.map(
    (child) =>
      child && {
        columns: child.built.columns,
        lights: child.built.lights,
        errorTicks: child.built.errorTicks,
      },
  ),
  placements: visited
    .flatMap((child) => child?.placements ?? [])
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  mask: visited.reduce((all, child, at) => all | (child ? 1 << at : 0), 0),
});

type Pending = Pick<WalkedTile, 'placements' | 'decorations'> & {
  readonly built: Promise<BuiltTile>;
};

/** Every tile under the roots, each after its children. */
export async function* walkTiles(
  input: WalkInput,
  rootLevel: number,
  roots: readonly (readonly [number, number])[],
): AsyncGenerator<WalkedTile, void> {
  const { pool, bounds, signal, marks } = input;
  const cut = leafCutter(input);
  const leaves = (function* () {
    for (const [x, z] of roots) yield* mortonLeaves(bounds, rootLevel, x, z);
  })();
  const inWork: Pending[] = [];
  let waiting = 0;
  const submit = (): void => {
    while (inWork.length < pool.size) {
      const next = leaves.next();
      if (next.done) return;
      const leaf = cut(next.value);
      const built = pool.run({ kind: 'leaf', input: leaf });
      // A later tile may fail while an earlier one is awaited; it is awaited in its turn.
      built.catch(() => undefined);
      const owned = new Set(leaf.owned);
      inWork.push({
        built,
        placements: leaf.placements.filter(({ id }) => owned.has(id)),
        decorations: leaf.decorations,
      });
      marks.inWork = Math.max(marks.inWork, inWork.length);
      marks.tiles = Math.max(marks.tiles, inWork.length + waiting);
    }
  };
  async function* visit(
    level: number,
    x: number,
    z: number,
  ): AsyncGenerator<WalkedTile, Visited | null> {
    if (!inBounds(bounds, level, x, z)) return null;
    signal?.throwIfAborted();
    if (level === 0) {
      submit();
      const next = inWork.shift()!;
      const built = await next.built;
      submit();
      const { placements, decorations } = next;
      yield { level, x, z, built, children: 0, placements, decorations };
      return { built, placements };
    }
    const visited: (Visited | null)[] = [];
    for (let child = 0; child < 4; child += 1) {
      const found = yield* visit(level - 1, ...childAt(x, z, child));
      visited.push(found);
      if (found) waiting += 1;
    }
    const { children, placements, mask } = gathered(visited);
    const built = await pool.run({ kind: 'parent', level, x, z, children });
    waiting -= visited.filter(Boolean).length;
    yield { level, x, z, built, children: mask, placements, decorations: [] };
    return { built, placements };
  }
  for (const [x, z] of roots) yield* visit(rootLevel, x, z);
}
