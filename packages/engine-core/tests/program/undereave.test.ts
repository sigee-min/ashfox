import { literal } from '../support/blocks';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { parseBlockState } from '../../src/project/structure/state';

const compileEaves = (materials: string, overhang = 1) => {
  const file = 'indigo_canopy.ashfox';
  const source = `ashfox 1
structure indigo_canopy {
  size = (7b, 5b, 7b);
  palette {
    keystone = "minecraft:stone";
    ${materials.includes('sky_ribbon') ? 'sky_ribbon = "minecraft:oak_stairs[facing=west,half=bottom]";' : ''}
    ${materials.includes('inset_band') ? 'inset_band = "minecraft:smooth_quartz_slab[type=bottom]";' : ''}
  }
  roof {
    from = (1b, 1b, 1b); to = (5b, 3b, 5b); style = cantilever; axis = x;
    ridge = keystone; under_eave = true; overhang = ${overhang}b;
    ${materials}
  }
}`;
  const units = new Map([[file, parseStructureSource(source, file)]]);
  const { grid } = compileStructureUnits(testStructureCatalog, file, units, {}, (_, spec) => spec);
  return {
    stateAt: (x: number, z: number) => grid.states[grid.voxels[z * 7 + x]!]!,
    voxels: grid.voxels,
  };
};

const { stateAt: stone } = compileEaves('');
const { stateAt: stairs } = compileEaves('stair = sky_ribbon;');
const { stateAt: slab } = compileEaves('stair = sky_ribbon; trim = inset_band;');
const noOverhang = compileEaves('stair = sky_ribbon;', 0);

for (let z = 0; z < 7; z += 1) {
  for (let x = 0; x < 7; x += 1) {
    assert.ok(noOverhang.voxels[z * 7 + x]! <= 0);
    if (x !== 0 && x !== 6 && z !== 0 && z !== 6) continue;
    assert.equal(literal(stone(x, z)), 'minecraft:stone');
    assert.equal(describeBlockState(stone(x, z)).shape, 'full');
    assert.equal(literal(slab(x, z)), 'minecraft:smooth_quartz_slab[type=bottom]');
    assert.equal(describeBlockState(slab(x, z)).shape, 'slab');
    const state = stairs(x, z);
    assert.equal(describeBlockState(state).shape, 'stair');
    const { name, properties } = parseBlockState(literal(state));
    assert.equal(name, 'minecraft:oak_stairs');
    assert.equal(properties.half, 'top');
    const facing = z === 0 ? 'south' : z === 6 ? 'north' : x === 0 ? 'east' : 'west';
    assert.equal(properties.facing, facing);
    assert.deepEqual(Object.keys(properties).sort(), ['facing', 'half', 'shape']);
  }
}
assert.throws(() => compileEaves('trim = missing_band;'), /missing_band/);
