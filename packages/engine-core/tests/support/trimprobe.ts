import { publishReadonly } from '../../src/readonlyBuffer';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type { TrimCtx, V3 } from '../../src/compiler/structure/trim/context';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import { compileOne, makeBuildingSource } from './trimfixture';

export const fixture = compileOne(
  makeBuildingSource('probe', 'rustic', 'gable', 'minecraft:stone', 'minecraft:oak_log[axis=y]'),
).grid;

export const trimProbe = (draft: Omit<StructureGrid, 'voxels'> & { voxels: Int32Array }) => {
  const grid = { ...draft, voxels: publishReadonly(draft.voxels) };
  const boxes: { p: V3; from: V3; to: V3; tile: string }[] = [];
  const t: TrimCtx = {
    ctx: {
      grid,
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
      maxY: grid.size[1],
    },
    profile: resolveTrimProfile('medieval'),
    emitStrut: () => 0,
    emitBox: (p, _, spec, tile) => {
      boxes.push({ p, from: [...spec.from], to: [...spec.to], tile });
      return 1;
    },
  };
  return { t, boxes };
};

export const bareGrid = (size: V3, states: string[]) => {
  const length = size[0] * size[1] * size[2];
  return {
    ...fixture,
    size,
    states: ['minecraft:air', ...states],
    voxels: new Int32Array(length),
    customTags: new Array<string | null>(length).fill(null),
    rooms: [],
    interiors: [],
    openings: [],
    floors: [],
  };
};

export const baseProbe = (n: number, offset = 0, hole = false, oct = false) => {
  const grid = bareGrid([n + offset, 2, n], ['minecraft:stone']);
  for (let z = 0; z < n; z++)
    grid.voxels.fill(1, z * (n + offset) + offset, (z + 1) * (n + offset));
  const clear = (x: number, z: number) => {
    grid.voxels[z * (n + offset) + offset + x] = 0;
  };
  if (hole) clear(Math.floor(n / 2), Math.floor(n / 2));
  if (oct) for (const x of [0, n - 1]) for (const z of [0, n - 1]) clear(x, z);
  const room = {
    ...fixture.rooms[0]!,
    from: [offset, 0, 0] as const,
    to: [offset + n - 1, 1, n - 1] as const,
    shape: oct ? ('octagon' as const) : undefined,
  };
  return trimProbe({ ...grid, rooms: [room, { ...room }] });
};
