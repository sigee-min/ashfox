import { literal } from '../support/blocks';
import { compileDirectoryWorkspace } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, decodeStructureNbt } from '../../src/index';
import { resolveStructureUnitDesigns } from '../../src/compiler/structure/designResolve';
import { socketFramePoint } from '../../src/compiler/structure/meta/frame';
import { exportStructureNbt } from '../../src/export/minecraft/nbt';
import { StructureInputError } from '../../src/project/structure/contract';
import { parseStructureSource } from '../../src/project/structure/parse';
import { compileStruct } from './structfixture';

const file = 'oak.ashfox';
const relative = (_owner: string, spec: string) => spec;
const rules = `ashfox 1
module rules {
  export design Tree {
    height: int = 6;
    material: string = "post";
    stairs: string = "stone_stairs";
    spruce: string = "spruce_stairs";
    ridge: string = "spruce_slab";
    glass: string = "glass_pane";
    brick: string = "stone_bricks";
    trim: string = "oak_stairs";
    roof: string = "gable";
    bark: string = "oak_log";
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
  state: { block: 'oak_log' },
});
assert.deepEqual([...resolved.usedImports.get(file)!], ['rules']);
const repeat = unit.prefabs[0].ops[0];
assert.ok(repeat.op === 'repeat');
const roof = repeat.ops[0];
assert.ok(roof.op === 'roof');
assert.equal(roof.style, 'gable');
assert.equal(roof.ridge, 'rules.Tree.roof');
assert.equal(roof.stair, 'stone_stairs');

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
  .replace('bark = rules.Tree.bark', 'bark = stone');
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
const keyAsState = owner('palette { bark = rules.Tree.literal; }');
assert.throws(() => resolve(keyAsState), failsAt(file, keyAsState, 'rules.Tree.literal'));

const roofBody = `roof {
  from = (2b, 2b, 2b); to = (10b, 8b, 10b); style = rules.Tree.roof; axis = x;
  stair = rules.Tree.spruce; ridge = rules.Tree.ridge; trim = rules.Tree.trim; gable = rules.Tree.bark;
  dormer { wall = north; size = (3b, 3b); window = rules.Tree.glass; }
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
  ['story tavern_mel {}', 'tavern_meal'],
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
 floor f { at=0b; height=5b;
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

// Room-relative and absolute anchors across prefab rotations + NBT jigsaw export & unknown-room error.
{
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'frame-test',
    packages: [
      {
        name: 'structures',
        root: 'assets/structures',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'oriel', path: 'oriel.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  const chamber = `
    floor deck { at = 0b; height = 4b; room alcove { from = (1b, 2b); size = (5b, 6b); floor = stone; wall = stone; ceiling = stone; } }
    anchor iris_gate : std.entry { room = alcove; at = (0b, 1b, 3b); facing = west; }
    anchor beacon : std.entry { at = (2b, 1b, 3b); facing = north; }`;
  const compile = (body: string) =>
    compileDirectoryWorkspace(config, [
      {
        path: 'assets/structures/oriel.ashfox',
        source: `ashfox 1 structure oriel { size = (17b, 9b, 17b); origin_y = -2b; palette { stone = stone_bricks; } ${body} }`,
      },
    ]);
  const build = (body: string) => {
    const result = compile(body);
    if (!result.ok) assert.fail(JSON.stringify(result.diagnostics));
    const entry = result.products.find((p) => p.kind === 'structure');
    assert.ok(entry?.kind === 'structure');
    return entry.structure;
  };
  const direct = build(chamber);
  const check = (product: typeof direct, relative: number[], absolute: number[]) => {
    const { grid, hooks } = product;
    const { blocks, palette } = decodeStructureNbt(exportStructureNbt(product));
    const cells = blocks
      .filter((b) => palette[b.state]?.Name === 'minecraft:jigsaw')
      .map((b) => b.pos);
    assert.equal(cells.length, product === direct ? 2 : 3);
    for (const [id, pos] of [
      ['iris_gate', relative],
      ['beacon', absolute],
    ] as const) {
      const socket = grid.sockets.find((s) => s.id === id);
      assert.ok(socket);
      assert.deepEqual(socket.position, pos, id);
      assert.ok(cells.some((c) => c.every((v, i) => v === pos[i])));
      const centered = [pos[0]! - 8, pos[1]! - 2, pos[2]! - 8];
      assert.deepEqual(socketFramePoint(grid, socket), centered);
      if (product === direct)
        assert.deepEqual(hooks?.anchors.find((a) => a.id === id)?.position, centered, id);
    }
  };
  check(direct, [1, 3, 5], [2, 3, 3]);
  const placed = (rotation: number) =>
    build(
      `prefab Lookout { ${chamber} } place Lookout { at = (8b, 1b, 8b); rotate = ${rotation}; } anchor landing : std.entry { room = alcove; at = (1b, 1b, 0b); facing = north; }`,
    );
  const translated = placed(0);
  assert.deepEqual(translated.hooks?.anchors.find((a) => a.id === 'landing')?.position, [2, 2, 2]);
  check(translated, [9, 4, 13], [10, 4, 11]);
  check(placed(90), [3, 4, 9], [5, 4, 10]);
  check(placed(180), [7, 4, 3], [6, 4, 5]);
  check(placed(270), [13, 4, 7], [11, 4, 6]);
  const missing = compile(chamber.replace('room = alcove', 'room = absent'));
  assert.ok(!missing.ok && missing.diagnostics.some((d) => d.code === 'structure.unknown-room'));
}

// Subterranean structure originY & volume/dimension boundary enforcement.
{
  const subSrc = (w: number, h: number, d: number, floorY: number, withRoom = false) =>
    `ashfox 1 structure sub_vol_test { size = (${w}b, ${h}b, ${d}b); palette { ${withRoom ? 'stone = stone_bricks;' : ''} } floor basement { at = ${floorY}b; height = 4b; ${withRoom ? 'room cellar { from = (1b, 1b); size = (3b, 3b); kind = storage; floor = stone; wall = stone; ceiling = stone; }' : ''} } }`;
  for (const [w, h, d, fy, rm] of [
    [1, 4, 1, -1_000_000_000, false],
    [1, 4, 1, -9_000_000_000_000_000, false],
    [5, 92, 5, -5, true],
    [64, 31, 64, -2, true],
    [96, 16, 85, -1, true],
  ] as const) {
    assert.throws(
      () => compileStruct(subSrc(w, h, d, fy, rm), 'subterranean_vol.ashfox'),
      (err: unknown) => err instanceof StructureInputError && err.detail.code === 'structure.size',
    );
  }
  const atDim = compileStruct(subSrc(5, 92, 5, -4, true), 'subterranean_vol.ashfox');
  assert.deepEqual(atDim.grid.size, [5, 96, 5]);
  assert.equal(atDim.grid.originY, -4);
  const atVol = compileStruct(subSrc(64, 31, 64, -1, true), 'subterranean_vol.ashfox');
  assert.deepEqual(atVol.grid.size, [64, 32, 64]);
  assert.equal(atVol.grid.originY, -1);
  assert.equal(atVol.grid.voxels.length, 131_072);
  const { grid } = compileStruct(
    `ashfox 1 structure sub_valid_test { size = (9b, 8b, 9b); palette { stone = stone_bricks; oak = oak_planks; } floor basement { at = -4b; height = 4b; room cellar { from = (1b, 1b); size = (5b, 5b); kind = storage; floor = stone; wall = stone; ceiling = stone; } } floor ground { at = 0b; height = 4b; room hall { from = (1b, 1b); size = (5b, 5b); kind = living; floor = oak; wall = oak; ceiling = oak; } } }`,
    'subterranean_vol.ashfox',
  );
  assert.equal(grid.originY, -4);
  assert.deepEqual(grid.size, [9, 12, 9]);
  assert.equal(grid.floors.length, 2);
  const [w, , d] = grid.size;
  const at = (x: number, y: number, z: number) =>
    literal(grid.states[grid.voxels[(y * d + z) * w + x] ?? 0]!) ?? 'minecraft:air';
  assert.equal(at(2, 0, 2), 'minecraft:stone_bricks');
  assert.equal(at(2, 4, 2), 'minecraft:oak_planks');
}
