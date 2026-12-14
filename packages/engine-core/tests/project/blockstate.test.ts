import { cell } from '../support/blocks';
import { CARDINAL_FACINGS } from '../../src/project/structure/facings';
import { transformJetty } from '../../src/compiler/structure/ops/frameOps';
import {
  composeFrames,
  IDENTITY_FRAME,
  mirrorFrame,
} from '../../src/compiler/structure/weather/weathering';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { readFacing } from '../../src/compiler/structure/gridQuery';
import { parseBlockState } from '../../src/project/structure/state';
import assert from 'node:assert/strict';
import { StructureInputError } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/project/structure/parse';
import { mirrorBlockState, rotateBlockState } from '../support/blocks';

const FILE = 'palette.ashfox';
const paletteSource = (entries: string): string => `ashfox 1
module palette_test {
  palette { ${entries} }
}
`;

const duplicate = '"minecraft:oak_stairs[shape=outer_left,facing=north, facing = north]"';
for (const expr of [
  duplicate,
  `mix("minecraft:stone", ${duplicate})`,
  `mix("minecraft:stone", ${duplicate} * 25%)`,
  `asset(custom_stairs, ${duplicate})`,
]) {
  const source = paletteSource(`stairs = ${expr};`);
  assert.throws(
    () => parseStructureSource(source, FILE),
    (error: unknown) => {
      assert.ok(error instanceof StructureInputError);
      assert.equal(error.detail.code, 'structure.syntax');
      assert.equal(error.detail.file, FILE);
      assert.equal(error.detail.span?.start.offset, source.indexOf(duplicate));
      assert.match(error.detail.actual, /duplicate block state property "facing"/u);
      return true;
    },
    expr,
  );
}

const raw = '"minecraft:oak_stairs[shape=outer_left, facing = north]"';
const canonical = 'minecraft:oak_stairs[facing=north,shape=outer_left]';
const { palette } = parseStructureSource(
  paletteSource(`block = ${raw}; mixed = mix(${raw} * 25%); model = asset(custom_stairs, ${raw});`),
  FILE,
);
assert.deepEqual(palette.block, { kind: 'block', state: canonical });
assert.deepEqual(palette.mixed, { kind: 'mix', entries: [{ state: canonical, weight: 0.25 }] });
assert.deepEqual(palette.model, { kind: 'asset', alias: 'custom_stairs', fallback: canonical });
assert.equal(rotateBlockState(canonical, 90), 'minecraft:oak_stairs[facing=east,shape=outer_left]');
assert.equal(
  mirrorBlockState(canonical, 'z'),
  'minecraft:oak_stairs[facing=south,shape=outer_right]',
);

assert.deepEqual(CARDINAL_FACINGS, ['north', 'south', 'east', 'west']);
for (const facing of CARDINAL_FACINGS) {
  for (const axis of ['x', 'z'] as const) {
    for (const rotate of [0, 90, 180, 270] as const) {
      const frame = composeFrames({ ...IDENTITY_FRAME, rotate }, mirrorFrame(axis, 0));
      const block = rotateBlockState(
        mirrorBlockState(`minecraft:oak_stairs[facing=${facing}]`, axis),
        rotate,
      );
      assert.deepEqual(transformJetty({ [facing]: 1 }, frame), {
        [parseBlockState(block).properties.facing!]: 1,
      });
    }
  }
}
for (const state of [
  'minecraft:oak_stairs',
  'minecraft:oak_stairs[facing=up]',
  'minecraft:oak_stairs[facing=unknown]',
]) {
  const props = parseBlockState(state).properties;
  assert.equal(readFacing(props), 'north');
  assert.equal(buildPaletteMeta(['minecraft:air', state].map(cell))[1]?.stairInfo?.facing, 'north');
  assert.equal(rotateBlockState(mirrorBlockState(state, 'x'), 90), state);
}
