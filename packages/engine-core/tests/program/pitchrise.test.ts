import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource, StructureInputError } from '../../src/index';
import type { RoofPitch, RoofStyle } from '../../src/project/structure/contract';

const file = 'quartz_lantern.ashfox';
const source = (style: RoofStyle, pitch: string, maxY: number) => `ashfox 1
structure quartz_lantern {
  size = (12b, 16b, 12b);
  palette {
    moonstep = "minecraft:quartz_stairs";
    mooncap = "minecraft:quartz_slab[type=bottom]";
  }
  roof {
    from = (0b, 3b, 0b); to = (11b, ${maxY}b, 11b);
    style = ${style}; axis = z; pitch = ${pitch}; overhang = 0b;
    stair = moonstep; ridge = mooncap;
  }
}`;

const profile = (style: RoofStyle, pitch: RoofPitch, maxY = 15) => {
  const unit = parseStructureSource(source(style, pitch, maxY), file);
  const { grid } = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    (_, spec) => spec,
  );
  const [width, height, depth] = grid.size;
  // Sample the first surface block of each inward course, skipping inverted backing stairs.
  return Array.from({ length: 6 }, (_, x) => {
    for (let y = 0; y < height; y++) {
      const index = grid.voxels[(y * depth + 5) * width + x]!;
      if (index === -1) continue;
      const state = literal(grid.states[index]!);
      if (state?.startsWith('minecraft:quartz_') && !state.includes('half=top')) return y - 3;
    }
    return null;
  });
};

for (const style of ['gable', 'hip', 'pyramid'] as const) {
  assert.deepEqual(profile(style, 'shallow'), [0, 0, 1, 1, 2, 2], style);
  assert.deepEqual(profile(style, 'standard'), [0, 1, 2, 3, 4, 5], style);
  assert.deepEqual(profile(style, 'steep'), [0, 2, 4, 6, 8, 10], style);
  assert.deepEqual(profile(style, 'steep', 7), [0, 2, 4, null, null, null], style);
}

assert.throws(
  () => parseStructureSource(source('gable', 'vertical', 15), file),
  StructureInputError,
);
