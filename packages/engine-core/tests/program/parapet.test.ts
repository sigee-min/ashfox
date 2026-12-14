import { readPaletteState as asState } from '../../src/project/structure/block';
import { literal as toLiteral } from '../support/blocks';
import { readPaletteState } from '../../src/project/structure/block';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { emitFlatParapetRoof } from '../../src/compiler/structure/roof/roofDeck';
import type { IntVec3 } from '../../src/project/structure/contract';

const roof = {
  style: 'flat_parapet',
  axis: 'x',
  stair: 'minecraft:stone_brick_stairs',
  trim: 'minecraft:stone_brick_stairs',
  gable: 'minecraft:stone',
  ridge: 'minecraft:bricks',
  overhang: 0,
  battlement: true,
} as const;

const render = (width: number, depth: number, height = 3) => {
  let written = 0;
  const voxels: [number, number, number, string, string | null][] = [];
  let visits = 0;
  let reads = 0;
  // Count bounds reads after the solid deck. Output alone cannot detect an interior scan.
  const max = new Proxy<IntVec3>([width - 1, height - 1, depth - 1], {
    get(target, key) {
      if (key === '0' && written >= width * depth) reads++;
      return Reflect.get(target, key);
    },
  });
  emitFlatParapetRoof(
    roof,
    [0, 0, 0],
    max,
    (x, y, z, state, alias) => {
      written++;
      if (y > 0) voxels.push([x, y, z, toLiteral(state), alias]);
    },
    (key) => {
      if (key === roof.trim) visits++;
      return {
        definition: testStructureCatalog.blocks.get(readPaletteState(key).block)?.value,
        state: asState(key),
        assetAlias: key,
      };
    },
    'roof',
  );
  return { visits, reads, voxels };
};

const checkRim = (rows: string[]) => {
  const { visits, voxels } = render(rows[0].length, rows.length);
  const expected: typeof voxels = [];
  const directions = new Map(Object.entries({ S: 'south', N: 'north', E: 'east', W: 'west' }));
  let count = 0;
  rows.forEach((row, z) => {
    [...row].forEach((tile, x) => {
      if (tile === '.') return;
      count++;
      const facing = directions.get(tile);
      if (tile === '#') expected.push([x, 1, z, roof.gable, roof.gable]);
      else expected.push([x, 1, z, `${roof.trim}[facing=${facing},half=bottom]`, null]);
      if (tile === '#' || (x + z) % 2 === 0) expected.push([x, 2, z, roof.ridge, roof.ridge]);
    });
  });
  assert.equal(visits, count);
  assert.deepEqual(voxels, expected);
};

checkRim(['#SSS#', 'E...W', 'E...W', '#NNN#']);
checkRim(['#SSS#']);
checkRim(['#', 'E', 'E', 'E', '#']);
checkRim(['#']);
assert.deepEqual(render(5, 4, 1).voxels, []);

const large = render(96, 96);
assert.equal(large.visits, 380);
const rim = large.voxels.filter(([, y, , state]) => y === 1 && state !== 'minecraft:smooth_stone');
assert.equal(rim.length, 380);
assert.equal(new Set(rim.map(([x, , z]) => x + 96 * z)).size, 380);
assert.ok(large.reads < 4 * large.visits, `Unexpected rim bounds reads: ${large.reads}`);
