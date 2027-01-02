/**
 * Walks the tile tree of a world and gives each tile out after its children. Tiles are asked of the
 * pool in that order, ahead of the one given out by no more than one per worker; a parent is asked
 * of it once its four children are built, while others are built. Held at any time: the tiles asked
 * and not given out, the built siblings along one path to a root, and a fixed number of slices for
 * their halos.
 */
import { regionalTile, type RegionalPlan } from '../../../../../compiler/world/regional';
import type { TileRange } from '../../../../../compiler/world/regions';
import { wayErrors } from './way';
import { inBounds, type Exterior } from './exterior';
import { cutLeaf, sliceOf, type TileSlice } from './leafInput';
import type { BuiltTile, ChildTile, Decoration, Placement } from './types';
import type { RegionalContext, RegionalJob } from './types';

/** Slices kept for halos; Morton order comes back to a neighbour before this many others. */
const SLICES_KEPT = 64;

/** A finest tile and what it owns: all that the walk takes of its cut. */
export interface KeptLeaf {
  readonly built: BuiltTile;
  readonly placements: readonly Placement[];
  readonly decorations: readonly Decoration[];
}

/** Workers that build tiles; `run` may be called `size` times before the first result. */
export interface RegionalPool {
  readonly size: number;
  readonly run: (job: RegionalJob, owns?: Omit<KeptLeaf, 'built'>) => Promise<BuiltTile>;
  /** A finest tile that needs no cut. */
  readonly recall?: (tx: number, tz: number) => KeptLeaf | undefined;
  readonly close: () => Promise<void>;
}

/** The largest amounts held at once. */
export interface RegionalMarks {
  slices: number;
  /** Tiles asked of the walk's pool and not built yet. */
  inWork: number;
  /** Built tiles that wait to be given out. */
  ready?: number;
  /** Tiles given out whose columns wait for their parent. */
  kept?: number;
  /** The three together. */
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
  readonly wayEdgeErrorBlocks: number;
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

const leafCutter = ({ plan, context, bounds, exterior, marks }: WalkInput) => {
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
  return (tile: readonly [number, number]) => cutLeaf(tile, slice, context);
};

/** A tile asked of the pool. */
type Asked = Omit<WalkedTile, 'built' | 'wayEdgeErrorBlocks'> & {
  readonly built: Promise<ChildTile>;
  /** It has been given out. */
  given: boolean;
  /** Its parent is built. */
  used: boolean;
};

/** Only the output queue holds the mesh and sidecars. Siblings keep the parent input. */
interface Pending {
  readonly tile: Asked;
  readonly output: Promise<BuiltTile>;
}

/** Counts what the walk holds: asked, built and not given out, given out and kept for a parent. */
const holdings = (marks: RegionalMarks) => {
  let inWork = 0;
  let ready = 0;
  let kept = 0;
  const mark = (): void => {
    marks.inWork = Math.max(marks.inWork, inWork);
    marks.ready = Math.max(marks.ready ?? 0, ready);
    marks.kept = Math.max(marks.kept ?? 0, kept);
    marks.tiles = Math.max(marks.tiles, inWork + ready + kept);
  };
  return {
    asked: (): void => {
      inWork += 1;
      mark();
    },
    built: (below: readonly Asked[]): void => {
      inWork -= 1;
      ready += 1;
      for (const child of below) {
        child.used = true;
        if (child.given) kept -= 1;
      }
      mark();
    },
    given: (tile: Asked, root: boolean): void => {
      ready -= 1;
      tile.given = true;
      if (!root && !tile.used) kept += 1;
      mark();
    },
  };
};

/** What the tiles of one walk are asked with. */
interface Asking {
  readonly input: WalkInput;
  readonly cut: ReturnType<typeof leafCutter>;
  readonly held: ReturnType<typeof holdings>;
  /** The walk gives out no more. */
  over: boolean;
}

const ask = (
  { held }: Asking,
  tile: Omit<WalkedTile, 'built' | 'wayEdgeErrorBlocks'>,
  job: Promise<BuiltTile>,
  below: readonly Asked[] = [],
): Pending => {
  held.asked();
  const built = job.then((done) => {
    held.built(below);
    const { columns, lights, errorTicks } = done;
    return { columns, lights, errorTicks };
  });
  // A later tile may fail while an earlier one is awaited; it is awaited in its turn.
  built.catch(() => undefined);
  return { tile: { ...tile, built, given: false, used: false }, output: job };
};

const askLeaf = (asking: Asking, x: number, z: number): Pending => {
  const { pool } = asking.input;
  const at = { level: 0, x, z, children: 0 };
  const kept = pool.recall?.(x, z);
  if (kept) {
    const { built, placements, decorations } = kept;
    return ask(asking, { ...at, placements, decorations }, Promise.resolve(built));
  }
  const leaf = asking.cut([x, z]);
  const owned = new Set(leaf.owned);
  const placements = leaf.placements.filter(({ id, cell }) => !cell && owned.has(id));
  const { decorations } = leaf;
  const job = pool.run({ kind: 'leaf', input: leaf }, { placements, decorations });
  return ask(asking, { ...at, placements, decorations }, job);
};

/** A parent holds every placement of its children, by id, and is built from what they were. */
const askParent = (
  asking: Asking,
  { level, x, z }: Pick<WalkedTile, 'level' | 'x' | 'z'>,
  below: readonly Asked[],
): Pending => {
  const { pool, signal } = asking.input;
  const placements = below
    .flatMap((child) => child.placements)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const job = Promise.all(below.map((child) => child.built)).then((children) => {
    // The walk may have ended or been cancelled while the children were built.
    signal?.throwIfAborted();
    if (asking.over) throw new Error('The walk has ended');
    return pool.run({
      kind: 'parent',
      level,
      x,
      z,
      children,
      rim: asking.input.exterior.rimOf(level, x, z),
    });
  });
  const tile = { level, x, z, children: 15, placements, decorations: [] };
  return ask(asking, tile, job, below);
};

/** The tiles under `(level, x, z)` and that one, each asked as the walk comes to it. */
function* under(asking: Asking, level: number, x: number, z: number): Generator<Pending, Asked> {
  const { exterior, pool } = asking.input;
  let asked: Pending;
  if (level > 0 && !exterior.split(level, x, z)) {
    const tile = { level, x, z, children: 0, placements: [], decorations: [] };
    asked = ask(asking, tile, pool.run(exterior.jobOf(level, x, z)));
  } else if (level === 0) {
    asked = askLeaf(asking, x, z);
  } else {
    const below: Asked[] = [];
    for (let child = 0; child < 4; child += 1) {
      below.push(yield* under(asking, level - 1, ...childAt(x, z, child)));
    }
    asked = askParent(asking, { level, x, z }, below);
  }
  yield asked;
  return asked.tile;
}

/** Every tile under the roots, each after its children. */
export async function* walkTiles(
  input: WalkInput,
  rootLevel: number,
  roots: readonly (readonly [number, number])[],
): AsyncGenerator<WalkedTile, void> {
  const { pool, signal, marks } = input;
  const error = wayErrors(input.plan, rootLevel);
  const asking: Asking = { input, cut: leafCutter(input), held: holdings(marks), over: false };
  const all = (function* () {
    for (const [x, z] of roots) yield* under(asking, rootLevel, x, z);
  })();
  /** Asked and not given out, in the order of the output. */
  const ahead: Pending[] = [];
  const fill = (): void => {
    while (!signal?.aborted && ahead.length < pool.size) {
      const next = all.next();
      if (next.done) return;
      ahead.push(next.value);
    }
  };
  try {
    fill();
    for (;;) {
      signal?.throwIfAborted();
      const next = ahead.shift();
      if (!next) return;
      const { tile, output } = next;
      const built = await output;
      fill();
      const { level, x, z, children, placements, decorations } = tile;
      asking.held.given(tile, level === rootLevel);
      yield {
        level,
        x,
        z,
        wayEdgeErrorBlocks: error(level, x, z),
        built,
        children,
        placements,
        decorations,
      };
    }
  } finally {
    asking.over = true;
  }
}
