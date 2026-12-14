import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits } from '../../src/index';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { StructureInputError } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/project/structure/parse';

const file = 'oak.ashfox';
const relative = (_owner: string, spec: string) => spec;
const rules = `ashfox 1
module rules {
  export design Tree {
    height: int = 6;
    material: string = "post";
    stairs: string = "minecraft:stone_stairs";
    spruce: string = "minecraft:spruce_stairs";
    ridge: string = "minecraft:spruce_slab";
    glass: string = "minecraft:glass_pane";
    brick: string = "minecraft:stone_bricks";
    trim: string = "minecraft:oak_stairs";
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
      roof { style = rules.Tree.roof; on = hall; stair = rules.Tree.stairs; ridge = "rules.Tree.roof"; }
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
assert.equal(roof.stair, 'minecraft:stone_stairs');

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

const compile = (body: string) => {
  const input = `ashfox 1
structure house {
  import "./rules" as rules;
  size = (13b, 18b, 13b);
  ${body}
}`;
  return compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([
      [file, parseStructureSource(input, file)],
      ['./rules', parseStructureSource(rules, './rules')],
    ]),
    {},
    relative,
  ).grid;
};

const post = (block: string) => `
  palette { post = rules.Tree.bark; }
  set { at = (1b, 1b, 1b); block = ${block}; }
`;
assert.deepEqual(compile(post('rules.Tree.material')), compile(post('post')));
const keyAsState = owner('palette { bark = rules.Tree.material; }');
assert.throws(() => resolve(keyAsState), failsAt(file, keyAsState, 'rules.Tree.material'));

const roofBody = `roof {
  from = (2b, 2b, 2b); to = (10b, 8b, 10b); style = rules.Tree.roof; axis = x;
  stair = rules.Tree.spruce; ridge = rules.Tree.ridge; trim = rules.Tree.trim; gable = rules.Tree.bark;
  dormer { wall = north; width = 3b; height = 3b; window = rules.Tree.glass; }
  chimney { corner = se; block = rules.Tree.brick; }
}`;
const grid = compile(roofBody);
assert.equal(grid.dormerCount, 1);
assert.equal(grid.chimneyCount, 1);
for (const material of ['spruce', 'ridge', 'trim', 'bark', 'glass', 'brick']) {
  const ref = `rules.Tree.${material}`;
  assert.throws(
    () => compile(roofBody.replace(ref, 'rules.Tree.missing')),
    (error: unknown) =>
      error instanceof StructureInputError && error.detail.code === 'structure.syntax',
  );
  assert.throws(
    () => compile(roofBody.replace(ref, `"${ref}"`)),
    (error: unknown) =>
      error instanceof StructureInputError && error.detail.code === 'structure.unknown-block',
  );
}

for (const [body, suggestion] of [
  ['alcove a { kind = fireplce; }', 'fireplace'],
  ['alcove a { kind = unknown; }', 'fireplace'],
  ['story tea_ceremny {}', 'tea_ceremony'],
  ['drapery curtins {}', 'curtains'],
  ['platform p { railing = timbr; }', 'timber'],
  ['mezzanine m { on = north; railing = glss; }', 'glass'],
  ['open_truss t { style = king_pst; }', 'king_post'],
  ['partition p { style = colonnad; }', 'colonnade'],
] as const) {
  const room = (item: string) =>
    parseStructureSource(
      `ashfox 1 structure hall {
 size = (9b,7b,9b);
 floor f { y=0b; height=5b;
 room r { from=(1b,1b); size=(7b,7b); interior { ${item} } } }
 }`,
      file,
    );
  assert.throws(
    () => room(body),
    (error: unknown) => {
      assert.ok(error instanceof StructureInputError);
      assert.equal(error.diagnostics[0]?.suggestions?.[0], suggestion, body);
      return true;
    },
  );
}
const arithmetic = (expr: string) =>
  parseStructureSource(
    owner(`params {
 a=3b; flag=true; result=${expr}; }`),
    file,
  ).params.result;
assert.equal(arithmetic('max(ceil(a / 2), round(1.5)) + floor(abs(-a)) * flag'), 5);
assert.equal(arithmetic('clamp(a * 2, 1, 4) % 3 == 1'), 1);
for (const invalid of ['a / 0', 'a % 0', 'missing + 1', 'round(a,a)', 'unknown(a)']) {
  assert.throws(() => arithmetic(invalid), StructureInputError);
}
