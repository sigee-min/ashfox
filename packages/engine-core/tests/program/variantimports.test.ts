import { testStructureCatalog } from '../support/look';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { parseWorldSource } from '../../src/project/world';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  parseStructureSource,
} from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import { evaluateStructureDesigns } from '../../src/compiler/structure/designVariants';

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
  traits { tags = [tree]; }
  seed = 7;
  density = 1;
  size = (5b, 10b, 5b);
  params { trunk_h = ${height}; radius = 1; }
  export design young { trunk_h: int = 3; }
  export design tall { trunk_h: int = 8; }
  export design same { radius: int = 1; }
  palette { bark = oak_log; }
  limb { from = (2b, 0b, 2b); to = (2b, trunk_h, 2b); radius = radius; block = bark; }
}`,
        file,
      ),
    ],
  ]);

const units = unitsFor('rules.Tree.height');
const base = compileStructureUnits(testStructureCatalog, file, units, {}, relative);
const batch = <T>(run: () => T): T => {
  const graph: typeof import('../../src/project/program/syntax/designResolve') = require('../../src/project/program/syntax/designResolve');
  const evaluator: typeof import('../../src/compiler/structure/eval') = require('../../src/compiler/structure/eval');
  const resolve = mock.fn(graph.resolveCrossModuleDesignGraph);
  const evaluate = mock.fn(evaluator.evaluateResolvedStructure);
  const graphSpy = mock.getter(graph, 'resolveCrossModuleDesignGraph', () => resolve);
  const evalSpy = mock.getter(evaluator, 'evaluateResolvedStructure', () => evaluate);
  try {
    const result = run();
    assert.equal(resolve.mock.callCount(), 1);
    const maps = evaluate.mock.calls.map((call) => call.arguments[2].units);
    assert.equal(maps.length, 3);
    assert.equal(new Set(maps).size, 1);
    return result;
  } finally {
    evalSpy.mock.restore();
    graphSpy.mock.restore();
  }
};
const products = batch(() =>
  compileStructureDesignVariants(testStructureCatalog, file, units, {}, relative),
);
const evaluations = batch(() =>
  evaluateStructureDesigns(testStructureCatalog, file, units, relative),
);
assert.deepEqual([...products.keys()], ['young', 'tall', 'same']);
assert.deepEqual([...evaluations.keys()], ['young', 'tall', 'same']);
assert.deepEqual(
  [...evaluations.values()].map((result) => result.unit.params.trunk_h),
  [3, 8, 6],
);
for (const [name, product] of products) {
  const isolated = new Map(units);
  const root = units.get(file)!;
  isolated.set(file, { ...root, rawDesigns: { [name]: root.rawDesigns![name]! } });
  const single = compileStructureDesignVariants(testStructureCatalog, file, isolated, {}, relative);
  assert.deepEqual(product, single.get(name));
  assert.deepEqual(evaluations.get(name)!.grid, product.grid);
}
assert.ok(base.grid.treeHierarchy && base.grid.treeHierarchy.limbs.length > 0);
assert.deepEqual(evaluations.get('same')!.grid.treeHierarchy, base.grid.treeHierarchy);
assert.notDeepEqual(evaluations.get('young')!.grid.treeHierarchy, base.grid.treeHierarchy);
assert.ok(evaluations.get('young')!.grid.treeHierarchy!.heightM < base.grid.treeHierarchy.heightM);
assert.ok(evaluations.get('tall')!.grid.treeHierarchy!.heightM > base.grid.treeHierarchy.heightM);

const unused = unitsFor('6');
const error = (e: unknown) =>
  e instanceof StructureInputError &&
  e.detail.code === 'structure.unused-import' &&
  e.detail.file === file &&
  e.detail.actual === 'Unused import "rules"';
assert.throws(
  () => compileStructureDesignVariants(testStructureCatalog, file, unused, {}, relative),
  error,
);
assert.throws(() => evaluateStructureDesigns(testStructureCatalog, file, unused, relative), error);

const entry = 'worlds/probe.ashfox';
const world = parseWorldSource(
  `ashfox 1
world probe {
  import "../structures/moonvault.ashfox" as moonvault;
  terrain { size = 64u; chunk_size = 64u; }
  settlement town { at = (0, 0); radius = 16; buildings { moonvault as home; } }
}`,
  entry,
);

const catalog = (level: number, designs: string) => {
  const source = `ashfox 1
structure moonvault {
  traits { tags = [hall]; }
  size = (9b, 12b, 9b);
  params { level = ${level}; elevation = level - 5; }
  ${designs}
  palette {
    oak = oak_planks;
    gate = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor tier {
    at = elevation; height = 5b;
    room gallery {
      from = (1b, 1b); size = (7b, 7b); kind = living;
      floor = oak; wall = oak; ceiling = oak;
    }
    facade gallery.south { door { at = center; size = (1b, 2b); block = gate; } }
  }
  anchor portal : std.entry { at = (4b, elevation, 7b); facing = south; }
}`;
  return resolveWorldStructures(testStructureCatalog, world, entry, () => source, new Map())
    .structures;
};

const lower = 'export design lower { level: int = 1; }';
const upper = 'export design upper { level: int = 7; }';
const standalone = (level: number) => catalog(level, '').get('moonvault')!;
for (const designs of [lower + upper, upper + lower]) {
  const refs = catalog(3, designs);
  const original = refs.get('moonvault')!;
  assert.equal(original.doorThresholds?.length, 1);
  assert.equal(original.subterraneanVolumes?.[0]?.min[1], -2);
  assert.equal(original.subterraneanSockets?.[0]?.position[1], -2);
  for (const [name, level] of [
    ['lower', 1],
    ['upper', 7],
  ] as const) {
    const id = `moonvault.${name}`;
    const ref = refs.get(id)!;
    const direct = standalone(level);
    assert.equal(ref.id, id);
    assert.deepEqual(ref.grid!.floors, direct.grid!.floors);
    assert.deepEqual(ref.subterraneanVolumes, direct.subterraneanVolumes);
    assert.deepEqual(ref.subterraneanSockets, direct.subterraneanSockets);
    assert.deepEqual(ref.doorThresholds, direct.doorThresholds);
  }
  const raised = refs.get('moonvault.upper')!;
  assert.equal(raised.doorThresholds, undefined);
  assert.equal(raised.subterraneanVolumes, undefined);
  assert.equal(raised.subterraneanSockets, undefined);
}
assert.throws(() => catalog(3, 'export design invalid { ghost: int = 2; }'), StructureInputError);
