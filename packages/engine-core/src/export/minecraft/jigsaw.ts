import type { StructureGrid, StructureSocketMeta } from '../../compiler/structure/contract';
import type { IntVec3, CardinalFacing } from '../../project/structure/contract';
import { packVoxelKey } from '../../compiler/structure/tiles/voxelKey';
export interface JigsawBlockEntity {
  readonly pos: IntVec3;
  readonly stateString: string;
  readonly id: 'minecraft:jigsaw';
  readonly name: string;
  readonly target: string;
  readonly pool: string;
  readonly finalState: import('../../project/structure/block').BlockState;
  readonly joint: 'rollable' | 'aligned';
}

const ORIENTATION_BY_FACING: Readonly<Record<CardinalFacing, string>> = {
  north: 'north_up',
  south: 'south_up',
  east: 'east_up',
  west: 'west_up',
};

const jigsawOrientationFor = (facing: CardinalFacing): string => ORIENTATION_BY_FACING[facing];

const resourceLocation = (raw: string): string => {
  const clean = raw.toLowerCase().replace(/[^a-z0-9_.:/-]/gu, '_');
  return clean.includes(':') ? clean : `ashfox:${clean}`;
};

const toJigsawEntity = (
  grid: StructureGrid,
  socket: StructureSocketMeta,
): JigsawBlockEntity | null => {
  const [w, h, d] = grid.size;
  const x = Math.floor(socket.position[0]);
  const y = Math.floor(socket.position[1]);
  const z = Math.floor(socket.position[2]);
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = (y * d + z) * w + x;
  const stateIdx = grid.voxels[idx]!;
  const finalState = grid.states[Math.max(0, stateIdx)]!;
  return {
    pos: [x, y, z],
    stateString: `minecraft:jigsaw[orientation=${jigsawOrientationFor(socket.normal)}]`,
    id: 'minecraft:jigsaw',
    name: resourceLocation(socket.id),
    target: socket.target ? resourceLocation(socket.target) : 'minecraft:empty',
    pool: socket.pool ? resourceLocation(socket.pool) : 'minecraft:empty',
    finalState,
    joint:
      socket.schema === 'std.road' || socket.schema === 'std.courtyard' ? 'rollable' : 'aligned',
  };
};

export const collectJigsawEntities = (
  grid: StructureGrid,
): ReadonlyMap<number, JigsawBlockEntity> => {
  const byPos = new Map<number, JigsawBlockEntity>();
  for (const socket of grid.sockets) {
    const entity = toJigsawEntity(grid, socket);
    if (entity) byPos.set(packVoxelKey(entity.pos[0], entity.pos[1], entity.pos[2]), entity);
  }
  return byPos;
};
