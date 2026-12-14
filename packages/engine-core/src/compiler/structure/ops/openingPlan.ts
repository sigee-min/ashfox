import { AIR_STATE, type BlockState, stateKey } from '../../../project/structure/block';
import type { IntVec3 } from '../../../project/structure/contract';
import type { MassingOpeningCtx } from './massing';
import type { BayGlazingFootprint, StructureOpeningMeta } from '../contract';
import { packVoxelKey, voxelBoundsError } from '../tiles/voxelKey';

type BlockWrite = ReturnType<MassingOpeningCtx['resolve']>;

type OpeningCells = Map<number, StructureOpeningMeta | BlockWrite>;

type Fail = (code: string, message: string) => never;

const coreConflict = (
  prev: StructureOpeningMeta | BlockWrite,
  meta: StructureOpeningMeta,
  pos: IntVec3,
  fail: Fail,
): never => {
  const prior = 'kind' in prev ? ` with ${prev.room}.${prev.wall} ${prev.kind}` : '';
  return fail(
    'structure.opening-overlap',
    `Opening conflict on ${meta.room}.${meta.wall} at ${pos}${prior}`,
  );
};

const reserveCore = (
  cells: OpeningCells,
  existing: ReadonlyMap<number, StructureOpeningMeta | BlockWrite>,
  meta: StructureOpeningMeta,
  fail: Fail,
): void => {
  const { from, to } = meta;
  for (let x = from[0]; x <= to[0]; x++) {
    for (let y = from[1]; y <= to[1]; y++) {
      for (let z = from[2]; z <= to[2]; z++) {
        const key = packVoxelKey(x, y, z);
        const prev = cells.get(key) ?? existing.get(key);
        if (prev) coreConflict(prev, meta, [x, y, z], fail);
        cells.set(key, meta);
      }
    }
  }
};

interface TrimWrite {
  readonly pos: IntVec3;
  readonly block: BlockWrite;
}

const mergeTrim = (
  existing: OpeningCells,
  fail: Fail,
  cells: OpeningCells,
  meta: StructureOpeningMeta,
  trim: ReadonlyMap<number, TrimWrite>,
  writes: { pos: IntVec3; block: BlockWrite | null }[],
) => {
  for (const [key, write] of trim) {
    const prev = cells.get(key) ?? existing.get(key);
    if (!prev) {
      cells.set(key, write.block);
      writes.push(write);
    } else if (
      'kind' in prev ||
      stateKey(prev.state) !== stateKey(write.block.state) ||
      prev.assetAlias !== write.block.assetAlias
    ) {
      fail(
        'structure.opening-overlap',
        `Trim conflict on ${meta.room}.${meta.wall} at ${write.pos}`,
      );
    }
  }
};

export type OpeningDelta = ReturnType<typeof stageWrites>['delta'];
const stageWrites = (existing: OpeningCells, fail: Fail) => {
  const added: StructureOpeningMeta[] = [];
  const cells: OpeningCells = new Map();
  const writes: { pos: IntVec3; block: BlockWrite | null }[] = [];
  const stage = (meta: StructureOpeningMeta) => {
    // A single porch can layer steps over its own floor. Compare the final
    // resolved trim at each position across distinct openings.
    const trim = new Map<number, TrimWrite>();
    const carve = (x: number, y: number, z: number) => writes.push({ pos: [x, y, z], block: null });
    const put = (x: number, y: number, z: number, state: BlockState, assetAlias: string | null) => {
      const key = packVoxelKey(x, y, z);
      const write: TrimWrite = { pos: [x, y, z], block: { state, assetAlias } };
      if (cells.get(key) === meta) writes.push(write);
      else trim.set(key, write);
    };
    const finish = (bayGlazingFootprint: readonly BayGlazingFootprint[]) => {
      mergeTrim(existing, fail, cells, meta, trim, writes);
      added.push(bayGlazingFootprint.length ? { ...meta, bayGlazingFootprint } : meta);
    };
    return { carve, put, finish };
  };
  return {
    cells,
    writes,
    added,
    delta: {
      reserve: (meta: StructureOpeningMeta) => reserveCore(cells, existing, meta, fail),
      stage,
    },
  };
};

interface OpeningContext {
  readonly fail: Fail;
  readonly putVoxel: (pos: IntVec3, state: BlockState, alias: string | null) => void;
}

export const createOpeningPlan = (size: IntVec3) => {
  const occupied: OpeningCells = new Map();
  const committed: StructureOpeningMeta[] = [];
  const apply = (ctx: OpeningContext, prepare: (delta: OpeningDelta) => void) => {
    const { cells, writes, added, delta } = stageWrites(occupied, ctx.fail);
    prepare(delta);
    for (const { pos } of writes) {
      const error = voxelBoundsError(size, pos);
      if (error) ctx.fail('structure.out-of-bounds', error);
    }
    for (const { pos, block } of writes)
      ctx.putVoxel(pos, block?.state ?? AIR_STATE, block?.assetAlias ?? null);
    for (const [key, value] of cells) occupied.set(key, value);
    for (const meta of added) committed.push(meta);
  };
  return {
    get committed(): readonly StructureOpeningMeta[] {
      return committed;
    },
    apply,
  };
};
