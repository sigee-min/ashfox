import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';

import { StructureInputError, parseStructureSource } from '../../src/index';
import { evaluateStructure } from '../../src/compiler/structure/eval';

const evaluate = (body: string) => {
  const file = 'jetty.ashfox';
  const source = `ashfox 1
structure jetty_test {
  size = (20b, 12b, 12b);
  palette { stone = "minecraft:stone_bricks"; plank = "minecraft:oak_planks"; }
  ${body}
}`;
  const relative = (owner: string, spec: string) =>
    path.posix.join(path.posix.dirname(owner), spec);
  return evaluateStructure(
    testStructureCatalog,
    file,
    new Map([[file, parseStructureSource(source, file)]]),
    relative,
  );
};

const room = (name: string, from: string, size: string) =>
  `room ${name} { from = (${from}); size = (${size}); floor = plank; wall = stone; ceiling = plank; }`;

const floor = (children: string) => `floor upper {
  y = 4b; height = 4b; jetty_w = 1b; jetty_e = 2b;
  ${children}
}`;

const testPlacedJetty = (rotation: 90 | 270, offset: string, west: string): void => {
  const direct = evaluate(floor(`${west} ${room('east', '10b, 3b', '5b, 4b')}`));
  const placed = evaluate(`
    prefab chamber { ${room('east', '1b, 2b', '4b, 5b')} }
    prefab wing { place chamber { at = (${offset}); rotate = ${rotation}; } }
    ${floor(`${west} place wing { at = (1b, 0b, 1b); rotate = 0; }`)}
  `);

  assert.equal(placed.prefabUses, 2);
  assert.deepEqual(placed.grid.rooms, direct.grid.rooms);
  const east = placed.grid.rooms.find((entry) => entry.name === 'east');
  assert.deepEqual(east?.from, [west ? 10 : 9, 4, 3]);
  assert.deepEqual(east?.to, [16, 8, 6]);

  const [width, , depth] = placed.grid.size;
  const cell = (x: number, y: number, z: number) =>
    literal(placed.grid.states[placed.grid.voxels[(y * depth + z) * width + x]!]!);
  assert.equal(cell(16, 4, 3), 'minecraft:oak_planks');
  assert.equal(cell(16, 3, 3), 'minecraft:oak_stairs[facing=west,half=top,shape=straight]');
  assert.deepEqual(placed.grid.states, direct.grid.states);
  assert.ok(placed.grid.voxels instanceof Int32Array);
  assert.ok(direct.grid.voxels instanceof Int32Array);
  assert.equal(
    Buffer.compare(Buffer.from(placed.grid.voxels.buffer), Buffer.from(direct.grid.voxels.buffer)),
    0,
  );
};

testPlacedJetty(90, '15b, 0b, 1b', '');
testPlacedJetty(270, '7b, 0b, 6b', room('west', '2b, 3b', '4b, 4b'));

assert.throws(
  () =>
    evaluate(`
    prefab recursive { place recursive { at = (0b, 0b, 0b); } }
    ${floor('place recursive { at = (0b, 0b, 0b); }')}
  `),
  (error: unknown) =>
    error instanceof StructureInputError && error.diagnostics[0]?.code === 'structure.budget',
);

const bare = (from: string, size: string) => `room hall { from = (${from}); size = (${size}); }`;
const ground = (child: string) => `floor ground { y = 0b; height = 4b; ${child} }`;

const footprint: typeof import('../../src/compiler/structure/ops/octagon') = require('../../src/compiler/structure/ops/octagon');
const classify = footprint.classifyFootprintCell;
let visits = 0;
const counter = mock.getter(
  footprint,
  'classifyFootprintCell',
  () =>
    (...args: Parameters<typeof classify>) => {
      visits += 1;
      assert.ok(visits <= 32, 'unexpected footprint traversal');
      return classify(...args);
    },
);
try {
  evaluate(ground(room('edge', '17b, 9b', '3b, 3b')));
  assert.ok(visits >= 9);
  visits = 0;
  for (const source of [
    ground(bare('0b, 0b', '1000000000b, 3b')),
    ground(bare('17b, 10b', '3b, 3b')),
    `prefab wing { ${bare('0b, 0b', '3b, 4b')} }
     ${ground('place wing { at = (2b, 0b, 0b); rotate = 90; }')}`,
    floor(bare('16b, 1b', '3b, 3b')),
    floor(bare('0b, 1b', '3b, 3b')),
  ]) {
    assert.throws(
      () => evaluate(source),
      (error: unknown) =>
        error instanceof StructureInputError &&
        error.diagnostics[0]?.code === 'structure.out-of-bounds',
      source,
    );
    assert.equal(visits, 0, source);
  }
} finally {
  counter.mock.restore();
}
