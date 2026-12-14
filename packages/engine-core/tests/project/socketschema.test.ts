import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { collectJigsawEntities } from '../../src/export/minecraft/jigsaw';
import { StructureInputError, type StructureOp } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/project/structure/parse';

const file = 'gate.ashfox';
const parse = (anchors: string) =>
  parseStructureSource(
    `ashfox 1
structure gate {
  size = (4b, 4b, 4b);
  set { at = (0b, 0b, 0b); block = "minecraft:stone"; }
  ${anchors}
}
`,
    file,
  );
const evaluate = (unit: ReturnType<typeof parse>) =>
  evaluateStructure(testStructureCatalog, file, new Map([[file, unit]]), () =>
    assert.fail('Unexpected import'),
  ).grid;

type Schema = Extract<StructureOp, { op: 'anchor' }>['schema'];
const joints = {
  'std.entry': 'aligned',
  'std.road': 'rollable',
  'std.wall_join': 'aligned',
  'std.courtyard': 'rollable',
} satisfies Record<Schema, string>;

for (const [schema, joint] of Object.entries(joints)) {
  const unit = parse(`anchor exit : ${schema} { at = (3b, 0b, 0b); facing = east; }`);
  assert.equal(unit.ops[1]?.op, 'anchor');
  const grid = evaluate(unit);
  assert.deepEqual(grid.sockets, [{ id: 'exit', schema, position: [3, 0, 0], normal: 'east' }]);
  assert.deepEqual(
    [...collectJigsawEntities(grid).values()].map((entity) => entity.joint),
    [joint],
  );
}

const hook = parse('anchor exit : custom.entry {}');
assert.deepEqual(hook.ops[1], { op: 'hook_decl' });
const hookGrid = evaluate(hook);
assert.deepEqual(hookGrid.sockets, []);
assert.equal(collectJigsawEntities(hookGrid).size, 0);

assert.throws(
  () => parse('anchor exit : std.entry {}'),
  (error: unknown) =>
    error instanceof StructureInputError && error.detail.expected === 'anchor at or room/facing',
);
const duplicate = parse(`
  anchor exit : std.entry { at = (0b, 0b, 0b); }
  anchor exit : std.road { at = (1b, 0b, 0b); }
`);
assert.throws(
  () => evaluate(duplicate),
  (error: unknown) =>
    error instanceof StructureInputError && error.detail.code === 'structure.duplicate-socket',
);
