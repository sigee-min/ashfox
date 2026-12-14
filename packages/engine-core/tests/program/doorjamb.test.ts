import { readPaletteState as asState, stateKey as keyOf } from '../../src/project/structure/block';
import { cell, literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { withBlockProperties } from '../../src/project/structure/state';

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
    stone = "minecraft:stone_bricks";
    saltgate = "minecraft:spruce_door";
  }
  floor deck {
    y = 0b; height = 5b;
    room loft { from = (1b, 1b); size = (9b, 9b); kind = living; plinth = stone; floor = stone; wall = stone; ceiling = stone; }
    ${walls
      .map(
        ([wall]) => `facade loft.${wall} {
      door { at = center; width = ${width}b; height = 2b; block = saltgate; ${hinge ? `hinge = ${hinge};` : ''} }
    }`,
      )
      .join('\n')}
  }
}`;
  return compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    {},
    () => file,
  );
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
