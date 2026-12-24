/**
 * Walks the tile tree of a world: finest tiles in Morton order with one job per worker in work,
 * and each parent as soon as its four children are built. Held at any time: the tiles in work, the
 * finished siblings along one path to a root, and a fixed number of slices for their halos.
 */
import { regionalTile, type RegionalPlan } from '../../../../../compiler/world/regional';
import type { TileRange } from '../../../../../compiler/world/regions';
import { inBounds, type Exterior } from './exterior';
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
  readonly exterior: Exterior;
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

const childAt = (x: number, z: number, child: number): readonly [number, number] => [
  2 * x + (child & 1),
  2 * z + (child >> 1),
];

/** Finest tiles under `(level, x, z)` in the order the walk takes them. */
function* mortonLeaves(
  exterior: Exterior,
  level: number,
  x: number,
  z: number,
): Generator<readonly [number, number]> {
  if (level === 0) {
    yield [x, z];
    return;
  }
  if (!exterior.split(level, x, z)) return;
  for (let child = 0; child < 4; child += 1) {
    yield* mortonLeaves(exterior, level - 1, ...childAt(x, z, child));
  }
}

const leafCutter = ({ plan, context, bounds, exterior, marks }: WalkInput) => {
  const flights = new Set(plan.flights.map((flight) => flight.id));
  const kept = new Map<string, TileSlice>();
  const planned = (tx: number, tz: number) => sliceOf(regionalTile(plan, { tx, tz }), context);
  const slice = (tx: number, tz: number): TileSlice => {
    const key = `${tx},${tz}`;
    const made = inBounds(bounds, 0, tx, tz) ? planned : exterior.slice;
    const found = kept.get(key) ?? made(tx, tz);
    kept.delete(key);
    kept.set(key, found);
    if (kept.size > SLICES_KEPT) kept.delete(kept.keys().next().value!);
    marks.slices = Math.max(marks.slices, kept.size);
    return found;
  };
  return ([tx, tz]: readonly [number, number]): LeafInput => {
    const around: TileSlice[] = [];
    for (let at = 0; at < 9; at += 1) {
      around.push(slice(tx + (at % 3) - 1, tz + Math.floor(at / 3) - 1));
    }
    return cutLeaf(around, context, flights);
  };
};

/** What a parent takes from a child. */
type Visited = Pick<WalkedTile, 'built' | 'placements'>;

/** What a parent is built from and holds: every placement of its children, by id. */
const gathered = (visited: readonly Visited[]) => ({
  children: visited.map(({ built }) => ({
    columns: built.columns,
    lights: built.lights,
    errorTicks: built.errorTicks,
  })),
  placements: visited
    .flatMap((child) => child.placements)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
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
  const { pool, exterior, signal, marks } = input;
  const cut = leafCutter(input);
  const leaves = (function* () {
    for (const [x, z] of roots) yield* mortonLeaves(exterior, rootLevel, x, z);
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
  async function* visit(level: number, x: number, z: number): AsyncGenerator<WalkedTile, Visited> {
    signal?.throwIfAborted();
    if (level > 0 && !exterior.split(level, x, z)) {
      const built = await pool.run(exterior.jobOf(level, x, z));
      yield { level, x, z, built, children: 0, placements: [], decorations: [] };
      return { built, placements: [] };
    }
    if (level === 0) {
      submit();
      const next = inWork.shift()!;
      const built = await next.built;
      submit();
      const { placements, decorations } = next;
      yield { level, x, z, built, children: 0, placements, decorations };
      return { built, placements };
    }
    const visited: Visited[] = [];
    for (let child = 0; child < 4; child += 1) {
      visited.push(yield* visit(level - 1, ...childAt(x, z, child)));
      waiting += 1;
    }
    const { children, placements } = gathered(visited);
    const built = await pool.run({ kind: 'parent', level, x, z, children });
    waiting -= visited.length;
    yield { level, x, z, built, children: 15, placements, decorations: [] };
    return { built, placements };
  }
  for (const [x, z] of roots) yield* visit(rootLevel, x, z);
}
