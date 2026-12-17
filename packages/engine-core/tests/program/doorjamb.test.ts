import { asState, cell, literal } from '../support/blocks';
import { stateKey as keyOf } from '../../src/project/structure/block';
import assert from 'node:assert/strict';
import type {
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../src/compiler/structure/contract';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import { resolveOpeningConnections } from '../../src/compiler/structure/solver';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { withBlockProperties } from '../../src/project/structure/state';
import { compileStruct } from './structfixture';

const walls = [
  ['north', 'south', 0, 1],
  ['east', 'west', 2, 1],
  ['south', 'north', 0, 0],
  ['west', 'east', 2, 0],
] as const;

const compileDoors = (width: number, hinge?: string) => {
  const file = 'windward.ashfox';
  const source = `ashfox 1
structure windward {
  size = (11b, 7b, 11b);
  palette {
    stone = stone_bricks;
    saltgate = spruce_door;
  }
  floor deck {
    at = 0b; height = 5b;
    room loft { from = (1b, 1b); size = (9b, 9b); kind = living; plinth = stone; floor = stone; wall = stone; ceiling = stone; }
    ${walls
      .map(
        ([wall]) => `facade loft.${wall} {
      door { at = center; size = (${width}b, 2b); block = saltgate; ${hinge ? `hinge = ${hinge};` : ''} }
    }`,
      )
      .join('\n')}
  }
}`;
  return compileStruct(source, file);
};

const checkMesh = (state: string, axis: 0 | 2, edge: number): void => {
  const open = keyOf(withBlockProperties(asState(state), { open: 'true' }));
  const { parsed, facing } = cacheBlockState(cell(open));
  const boxes = shapeBoxSpecs(describeBlockState(cell(open)), parsed, facing);
  assert.ok(boxes.length > 0);
  for (const box of boxes) {
    assert.ok(edge === 0 ? box.to[axis] < 8 : box.from[axis] > 8, state);
  }
};

const checkDoors = (width: number, hinge?: 'left' | 'right'): void => {
  const { grid, playableMeta } = compileDoors(width, hinge);
  const doors = playableMeta.interactables.filter((item) => item.kind === 'door');
  assert.equal(doors.length, walls.length * width);
  const [w, , d] = grid.size;
  for (const [wall, facing, axis, leftEdge] of walls) {
    const opening = grid.openings.find((o) => o.wall === wall);
    assert.ok(opening);
    const leaves = doors.filter((item) => item.facing === facing);
    assert.equal(leaves.length, width);
    for (const [col, leaf] of leaves.entries()) {
      const edge = width === 2 ? col : hinge === 'right' ? 1 - leftEdge : leftEdge;
      const [x, y, z] = opening.from;
      const index = (y * d + z) * w + x + col * (axis === 0 ? 1 : w);
      for (const offset of [0, w * d]) {
        checkMesh(literal(grid.states[grid.voxels[index + offset]!]!), axis, edge);
      }
      assert.equal(
        leaf.hingePivot?.[axis],
        opening.from[axis] + col + edge - grid.size[axis] / 2,
        wall,
      );
    }
  }
};

checkDoors(2);
checkDoors(1);
checkDoors(1, 'left');
checkDoors(1, 'right');
assert.throws(() => compileDoors(1, 'middle'), /hinge/);

// Stacked multi-floor doors and manual door blocks resolve distinct interactable connections.
{
  const built = compileStruct(
    `ashfox 1 structure stacked_doors {
      size = (12b, 10b, 7b); origin_y = -2b;
      palette {
        stone = stone_bricks;
        door_lower = oak_door(facing = west, half = lower, hinge = left, open = false);
        door_upper = oak_door(facing = west, half = upper, hinge = left, open = false);
      }
      floor ground {
        at = 0b; height = 4b;
        room entry { from = (1b, 1b); size = (5b, 5b); kind = living; floor = stone; wall = stone; ceiling = stone; }
        room kitchen { from = (6b, 1b); size = (5b, 5b); kind = kitchen; floor = stone; wall = stone; ceiling = stone; }
        facade entry.east { door { at = center; size = (1b, 2b); } }
      }
      floor upper {
        at = 5b; height = 4b;
        room landing { from = (1b, 1b); size = (5b, 5b); kind = living; floor = stone; wall = stone; ceiling = stone; }
        room bedroom { from = (6b, 1b); size = (5b, 5b); kind = bedroom; floor = stone; wall = stone; ceiling = stone; }
        facade landing.east { door { at = center; size = (1b, 2b); } }
      }
      set { at = (5b, 3b, 3b); block = door_lower; }
      set { at = (5b, 4b, 3b); block = door_upper; }
    }`,
    'stacked.ashfox',
  );
  assert.deepEqual(
    built.playableMeta.interactables.map(({ kind, position, connectsZones }) => ({
      kind,
      position,
      connectsZones,
    })),
    [
      { kind: 'door', position: [-0.5, 1, 0], connectsZones: ['entry', 'kitchen'] },
      { kind: 'door', position: [-0.5, 3, 0], connectsZones: undefined },
      { kind: 'door', position: [-0.5, 6, 0], connectsZones: ['landing', 'bedroom'] },
    ],
  );
}

// Octagon corner cutouts do not link doors and do not shadow later rooms.
{
  const tower: StructureRoomMeta = {
    name: 'tower',
    kind: 'hall',
    acousticSpace: 'stone_hall',
    from: [4, 1, 4],
    to: [11, 5, 11],
    enclosed: true,
    shape: 'octagon',
  };
  const door = (
    x: number,
    z: number,
    wall: StructureOpeningMeta['wall'],
    y = 3,
  ): StructureOpeningMeta => ({
    kind: 'door',
    room: 'hall',
    wall,
    from: [x, y, z],
    to: [x, y + 1, z],
  });
  const links = (opening: StructureOpeningMeta, rooms: readonly StructureRoomMeta[] = [tower]) =>
    resolveOpeningConnections([opening], rooms)[0]!.connectsRooms;
  const corner = door(3, 4, 'east');
  for (const [opening, expected] of [
    [corner, undefined],
    [door(3, 5, 'east'), undefined],
    [door(3, 6, 'east'), ['hall', 'tower']],
    [door(4, 7, 'east'), ['hall', 'tower']],
    [door(3, 6, 'east', 6), undefined],
    [door(11, 12, 'north'), undefined],
    [door(9, 12, 'north'), ['hall', 'tower']],
  ] as const) {
    assert.deepEqual(links(opening), expected);
  }
  assert.deepEqual(
    links(corner, [tower, { ...tower, name: 'annex', shape: 'rect', to: [5, 5, 5] }]),
    ['hall', 'annex'],
  );
}
