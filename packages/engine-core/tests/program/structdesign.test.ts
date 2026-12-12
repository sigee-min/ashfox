import assert from 'node:assert/strict';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { StructureInputError } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/project/structure/parse';

const file = 'oak.ashfox';
const relative = (_owner: string, spec: string) => spec;
const rules = `ashfox 1
module rules {
  export design Tree {
    height: int = 6;
    roof: string = "gable";
    bark: string = "minecraft:oak_log";
    literal: string = "rules.Tree.height";
  }
}`;
const owner = (body: string) => `ashfox 1
module oak {
  import "./rules" as rules;
  ${body}
}`;
const resolve = (source: string, dependency = rules) =>
  resolveStructureUnitDesigns(
    new Map([
      [file, parseStructureSource(source, file)],
      ['./rules', parseStructureSource(dependency, './rules')],
    ]),
    relative,
  );

const source = owner(`
  params { label = "rules.Tree.height"; height = rules.Tree.height; text = rules.Tree.literal; }
  palette { bark = rules.Tree.bark; }
  export prefab House {
    repeat { axis = x; count = 2;
      roof { style = rules.Tree.roof; on = hall; stair = rules.Tree.height; ridge = "rules.Tree.roof"; }
    }
  }
`);
const resolved = resolve(source);
const unit = resolved.units.get(file)!;
assert.deepEqual(unit.params, {
  label: 'rules.Tree.height',
  height: 6,
  text: 'rules.Tree.height',
});
assert.deepEqual(unit.palette.bark, {
  kind: 'block',
  state: 'minecraft:oak_log',
});
assert.deepEqual([...resolved.usedImports.get(file)!], ['rules']);
const repeat = unit.prefabs[0].ops[0];
assert.ok(repeat.op === 'repeat');
const roof = repeat.ops[0];
assert.ok(roof.op === 'roof');
assert.equal(roof.style, 'gable');
assert.equal(roof.ridge, 'rules.Tree.roof');
assert.equal(roof.stair, 'rules.Tree.height');

const literalOnly = owner('params { label = "rules.Tree.height"; }');
assert.equal(resolve(literalOnly).usedImports.has(file), false);
assert.equal(resolve(literalOnly).units.get(file)!.params.label, 'rules.Tree.height');

const failsAt = (path: string, text: string, ref: string) => (err: unknown) => {
  assert.ok(err instanceof StructureInputError);
  assert.equal(err.detail.code, 'structure.syntax');
  assert.equal(err.detail.file, path);
  assert.equal(err.detail.span?.start.offset, text.indexOf(ref));
  assert.equal(err.detail.span?.end.offset, text.indexOf(ref) + ref.length);
  return true;
};

for (const ref of [
  'rules.Tree.missing',
  'rules.Absent.height',
  'unknown.Tree.height',
  'rules.Tree.constructor',
]) {
  const input = owner(`params { good = rules.Tree.height; bad = ${ref}; }`);
  assert.throws(() => resolve(input), failsAt(file, input, ref));
}
const missing = owner('params { bad = rules.Tree.height; }');
assert.throws(
  () =>
    resolveStructureUnitDesigns(new Map([[file, parseStructureSource(missing, file)]]), relative),
  failsAt(file, missing, 'rules.Tree.height'),
);
const badState = owner('palette { bark = rules.Tree.height; }');
assert.throws(() => resolve(badState), failsAt(file, badState, 'rules.Tree.height'));
const badStyle = source
  .replace('style = rules.Tree.roof', 'style = rules.Tree.bark')
  .replace('bark = rules.Tree.bark', 'bark = "minecraft:stone"');
assert.throws(() => resolve(badStyle), failsAt(file, badStyle, 'rules.Tree.bark'));
const cycle = `ashfox 1
module rules {
  import "oak.ashfox" as oak;
  export design Tree { height: int = oak.Other.height; }
}`;
const circular = owner('export design Other { height: int = rules.Tree.height; }');
assert.throws(() => resolve(circular, cycle), failsAt(file, circular, 'rules.Tree.height'));

const derived = owner('export design Other { height: int = rules.Tree.height + 1; }');
const graph = resolve(derived);
assert.equal(graph.designs.get(file)?.Other.height, 7);
assert.deepEqual([...graph.usedImports.get(file)!], ['rules']);
const badDerived = derived.replace('Tree.height', 'Tree.unknown');
assert.throws(() => resolve(badDerived), failsAt(file, badDerived, 'rules.Tree.unknown'));
const localCycle = owner('export design Other { height: int = Other.height; }');
assert.throws(() => resolve(localCycle), failsAt(file, localCycle, 'Other.height'));

const quotedStyle = source.replace('style = rules.Tree.roof', 'style = "rules.Tree.roof"');
assert.throws(() => resolve(quotedStyle), StructureInputError);
