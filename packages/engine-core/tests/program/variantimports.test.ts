import assert from 'node:assert/strict';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  parseStructureSource,
} from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import { evaluateStructureDesignGrids } from '../../src/compiler/structure/designVariants';

const file = 'oak.ashfox';
const relative = (_owner: string, spec: string) => spec;
const rules = parseStructureSource(
  `ashfox 1
module rules { export design Tree { height: int = 6; } }`,
  './rules',
);

const unitsFor = (height: string) =>
  new Map([
    ['./rules', rules],
    [
      file,
      parseStructureSource(
        `ashfox 1
structure oak {
  import "./rules" as rules;
  role = tree;
  seed = 7;
  density = 1;
  size = (5b, 10b, 5b);
  params { trunk_h = ${height}; radius = 1; }
  export design young { trunk_h: int = 3; }
  export design same { radius: int = 1; }
  palette { bark = "minecraft:oak_log"; }
  limb { from = (2b, 0b, 2b); to = (2b, trunk_h, 2b); radius = radius; block = bark; }
}`,
        file,
      ),
    ],
  ]);

const units = unitsFor('rules.Tree.height');
const base = compileStructureUnits(file, units, {}, relative);
const products = compileStructureDesignVariants(file, units, {}, relative);
const grids = evaluateStructureDesignGrids(file, units, relative);
assert.deepEqual([...products.keys()], ['young', 'same']);
assert.deepEqual([...grids.keys()], ['young', 'same']);
for (const [name, product] of products) {
  assert.deepEqual(grids.get(name), product.grid);
}
assert.deepEqual(grids.get('same')!.voxels, base.grid.voxels);
assert.notDeepEqual(grids.get('young')!.voxels, base.grid.voxels);

const unused = unitsFor('6');
const error = (e: unknown) =>
  e instanceof StructureInputError &&
  e.detail.code === 'structure.unused-import' &&
  e.detail.file === file &&
  e.detail.actual === 'Unused import "rules"';
assert.throws(() => compileStructureDesignVariants(file, unused, {}, relative), error);
assert.throws(() => evaluateStructureDesignGrids(file, unused, relative), error);
