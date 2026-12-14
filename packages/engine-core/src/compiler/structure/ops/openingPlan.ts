import type { BlockState } from '../../../project/structure/block';
import { stateKey } from '../../../project/structure/block';
import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureOpeningMeta } from '../contract';
import { packVoxelKey } from '../tiles/voxelKey';

interface BlockWrite {
  readonly state: BlockState;
  readonly assetAlias: string | null;
}

export type OpeningCells = Map<number, StructureOpeningMeta | BlockWrite>;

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

export const reserveCore = (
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

interface Target {
  readonly cells: OpeningCells;
  readonly fail: Fail;
  readonly put: (x: number, y: number, z: number, state: BlockState, alias: string | null) => void;
  readonly carve: (x: number, y: number, z: number) => void;
}

interface TrimWrite {
  readonly pos: IntVec3;
  readonly block: BlockWrite;
}

const mergeTrim = (
  target: Target,
  cells: OpeningCells,
  meta: StructureOpeningMeta,
  trim: ReadonlyMap<number, TrimWrite>,
  writes: { pos: IntVec3; block: BlockWrite | null }[],
) => {
  for (const [key, write] of trim) {
    const prev = cells.get(key) ?? target.cells.get(key);
    if (!prev) {
      cells.set(key, write.block);
      writes.push(write);
    } else if (
      'kind' in prev ||
      stateKey(prev.state) !== stateKey(write.block.state) ||
      prev.assetAlias !== write.block.assetAlias
    ) {
      target.fail(
        'structure.opening-overlap',
        `Trim conflict on ${meta.room}.${meta.wall} at ${write.pos}`,
      );
    }
  }
};

export const createOpeningPlan = (target: Target) => {
  const cells: OpeningCells = new Map();
  const writes: { pos: IntVec3; block: BlockWrite | null }[] = [];
  const stage = (meta: StructureOpeningMeta) => {
    // A single porch can layer steps over its own floor. Compare the final
    // resolved trim at each position across distinct openings.
    const trim = new Map<number, TrimWrite>();
    const carve: Target['carve'] = (x, y, z) => writes.push({ pos: [x, y, z], block: null });
    const put: Target['put'] = (x, y, z, state, assetAlias) => {
      const key = packVoxelKey(x, y, z);
      const write: TrimWrite = { pos: [x, y, z], block: { state, assetAlias } };
      if (cells.get(key) === meta) writes.push(write);
      else trim.set(key, write);
    };
    const finish = () => mergeTrim(target, cells, meta, trim, writes);
    return { carve, put, finish };
  };
  const commit = () => {
    for (const { pos, block } of writes) {
      if (block) target.put(...pos, block.state, block.assetAlias);
      else target.carve(...pos);
    }
    for (const [key, value] of cells) target.cells.set(key, value);
  };
  return {
    reserve: (meta: StructureOpeningMeta) => reserveCore(cells, target.cells, meta, target.fail),
    stage,
    commit,
  };
};
