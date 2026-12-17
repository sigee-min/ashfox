import assert from 'node:assert/strict';
import {
  ashfoxNumberRatio,
  evalDesignBuiltin,
  evalDesignExpr,
  parseDesignExpr,
} from '@ashfox/internal-contracts';
import { constantAt } from '../../../internal-contracts/src/program/constant';
import { lexProgramSource } from '../../src/project/program/syntax/lex';
import { parseSoundUnit } from '@ashfox/audio-core';
import { describeLanguage } from '../../src';
import { compileAssetExpression } from '../../src/compiler/program/asset/value/compile';
import { evaluateAssetExpression } from '../../src/compiler/program/asset/value/evaluate';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { parseStructureSource } from '../../src/project/structure';
import { fbm2d, hash2d, hash3d, valueNoise2d } from '../../src/math/noise';
import { ridgedMultifractal2d, warpedRidged2d } from '../../src/compiler/world/terrain';
import { curlNoise3D, voronoi2D } from '../../src/vfx/noise';

const { verifyTables } = require('../../../../scripts/docs/language.js') as {
  verifyTables: (language: ReturnType<typeof describeLanguage>) => void;
};

// 1. Audio, program constant, and model evaluation parity on shared expressions.
const evalAudio = (expr: string, type: string): number => {
  const unit = parseSoundUnit(
    `ashfox 1 module parity { export design D { v: ${type} = ${expr}; } }`,
    'parity.ashfox',
  );
  const entry = unit.designs?.D?.v;
  assert.ok(entry && typeof entry.value === 'number', `audio failed for ${expr}`);
  return entry.value;
};

const evalProgramConstant = (expr: string): number => {
  const tokens = lexProgramSource(`x = ${expr};`).tokens;
  const folded = constantAt(tokens, 2);
  assert.ok(folded, `constantAt failed for ${expr}`);
  const ast = parseDesignExpr(folded.tokens);
  assert.ok(ast, `folded token parse failed for ${expr}`);
  const val = evalDesignExpr(ast, '', new Map(), new Map(), new Set());
  assert.ok(val?.kind === 'number', `folded value not numeric for ${expr}`);
  return ashfoxNumberRatio(val);
};

const evalModel = (expr: string, type: string): number => {
  const src = `ashfox 1 module parity { export design D { v: ${type} = ${expr}; } }`;
  const parsed = parseAssetSource(src, 'parity.ashfox');
  assert.deepEqual(parsed.diagnostics, [], `model parse failed for ${expr}`);
  const decl = parsed.unit?.declarations[0];
  assert.ok(decl?.kind === 'design');
  const field = decl.fields[0]!;
  const compiled = compileAssetExpression(field.value, new Map(), field.type);
  assert.ok(compiled.ok, `model compile failed for ${expr}`);
  const evaluated = evaluateAssetExpression(compiled.value, new Map());
  assert.ok(evaluated.ok && evaluated.value.kind === 'number', `model eval failed for ${expr}`);
  return ashfoxNumberRatio(evaluated.value.value);
};

const big = 1n << 300n;
const factor = 3n ** 180n;
const parityCases: readonly {
  readonly expr: string;
  readonly type: string;
  readonly expected: number;
  readonly constant?: boolean;
}[] = [
  // Units & normalization
  { expr: '250ms + 0.75s', type: 'second', expected: 1, constant: true },
  { expr: '100ms * 5', type: 'second', expected: 0.5, constant: true },
  { expr: '4u * 50%', type: 'unit', expected: 2, constant: true },
  { expr: '8px / 50%', type: 'texel', expected: 16, constant: true },
  { expr: '50% / 2', type: 'ratio', expected: 0.25, constant: true },
  // Negative arithmetic & remainder
  { expr: '-7 + 3', type: 'integer', expected: -4, constant: true },
  { expr: '-3u * 2', type: 'unit', expected: -6, constant: true },
  { expr: '(-7) % 3', type: 'integer', expected: -1, constant: true },
  { expr: '7 % (-3)', type: 'integer', expected: 1, constant: true },
  { expr: '12deg - 30deg', type: 'degree', expected: -18, constant: true },
  { expr: '-(4px / 2)', type: 'texel', expected: -2, constant: true },
  // Round-to-even ties (exact binary64 midpoint ties)
  {
    expr: '50.0000000000000055511151231257827021181583404541015625% + 0%',
    type: 'ratio',
    expected: 0.5,
  },
  {
    expr: '50.0000000000000166533453693773481063544750213623046875% + 0%',
    type: 'ratio',
    expected: 0.5000000000000002,
  },
  {
    expr: '-50.0000000000000055511151231257827021181583404541015625% + 0%',
    type: 'ratio',
    expected: -0.5,
  },
  // Cross-cancellation inside the 512-bit budget
  { expr: `(${big}u / ${factor}) * ${factor}`, type: 'unit', expected: 2 ** 300 },
  { expr: `${big * 3n}u / ${big}u`, type: 'integer', expected: 3, constant: true },
  // Builtins (all 11 exercised across audio + model)
  { expr: 'abs(-9u)', type: 'unit', expected: 9 },
  { expr: 'min(9u, -2u, 4u)', type: 'unit', expected: -2 },
  { expr: 'max(9u, -2u, 4u)', type: 'unit', expected: 9 },
  { expr: 'clamp(12u, 2u, 6u)', type: 'unit', expected: 6 },
  { expr: 'vec2(4u, 8u).y', type: 'unit', expected: 8 },
  { expr: 'vec3(1u, 2u, 3u).z', type: 'unit', expected: 3 },
  { expr: `texels(${big}u / ${factor}, ${factor * 2n})`, type: 'texel', expected: 2 ** 301 },
  { expr: 'mirror_x(vec3(2u, 3u, 4u), 5u).x', type: 'unit', expected: 8 },
  { expr: 'mirror_y(vec3(2u, 3u, 4u), 5u).y', type: 'unit', expected: 7 },
  { expr: 'mirror_z(vec3(2u, 3u, 4u), 5u).z', type: 'unit', expected: 6 },
  {
    expr: 'box_origin(vec3(10u, 20u, 30u), vec3(4u, 6u, 8u), (50%, 0%, 25%)).z',
    type: 'unit',
    expected: 28,
  },
];

for (const c of parityCases) {
  const audioVal = evalAudio(c.expr, c.type);
  const modelVal = evalModel(c.expr, c.type);
  assert.equal(audioVal, c.expected, `audio mismatch on ${c.expr}`);
  assert.equal(modelVal, c.expected, `model mismatch on ${c.expr}`);
  if (c.constant) {
    assert.equal(evalProgramConstant(c.expr), c.expected, `constantAt mismatch on ${c.expr}`);
  }
}

// 512-bit rational limit parity across audio, program constant, and model.
const overLimitExprs = [`${1n << 512n}u + 0u`, `${big}u * ${big}`, `(1u / ${big}) / ${big}`];
for (const expr of overLimitExprs) {
  assert.throws(
    () =>
      parseSoundUnit(
        `ashfox 1 module lim { export design D { v: unit = ${expr}; } }`,
        'lim.ashfox',
      ),
    /sound\.design-budget/,
    `audio must reject limit overflow: ${expr}`,
  );
  const constTokens = lexProgramSource(`x = ${expr};`).tokens;
  assert.equal(constantAt(constTokens, 2), null, `constantAt must reject limit overflow: ${expr}`);
  const parsed = parseAssetSource(
    `ashfox 1 module lim { export design D { v: unit = ${expr}; } }`,
    'lim.ashfox',
  );
  const decl = parsed.unit?.declarations[0];
  assert.ok(decl?.kind === 'design');
  const compiled = compileAssetExpression(decl.fields[0]!.value, new Map(), 'unit');
  if (compiled.ok) {
    const evaluated = evaluateAssetExpression(compiled.value, new Map());
    assert.ok(!evaluated.ok && evaluated.diagnostics[0]?.code === 'asset.value.rational-limit');
  } else {
    assert.equal(compiled.diagnostics[0]?.code, 'asset.value.rational-limit');
  }
}

// Invalid input parity: division by zero, unit mismatch, dimensional product, bad builtins.
for (const [expr, type] of [
  ['1u / 0', 'unit'],
  ['5 % 0', 'integer'],
  ['1u + 1deg', 'unit'],
  ['2u * 3u', 'unit'],
  ['texels(1u / 3, 2)', 'texel'],
  ['abs(1u, 2u)', 'unit'],
] as const) {
  const constTokens = lexProgramSource(`x = ${expr};`).tokens;
  assert.equal(constantAt(constTokens, 2), null, `constantAt must reject ${expr}`);
  assert.equal(
    parseSoundUnit(`ashfox 1 module bad { export design D { v: ${type} = ${expr}; } }`).designs?.D
      ?.v,
    undefined,
    `audio must not resolve invalid ${expr}`,
  );
  const parsed = parseAssetSource(
    `ashfox 1 module bad { export design D { v: ${type} = ${expr}; } }`,
    'bad.ashfox',
  );
  const decl = parsed.unit?.declarations[0];
  assert.ok(decl?.kind === 'design');
  const compiled = compileAssetExpression(decl.fields[0]!.value, new Map(), decl.fields[0]!.type);
  if (compiled.ok) {
    assert.equal(evaluateAssetExpression(compiled.value, new Map()).ok, false, expr);
  }
}
assert.equal(evalDesignBuiltin('unknown_fn', []).ok, false);

// 2. All four retired structure_style fields produce ordinary unknown-field errors,
//    while the separate structure weathering operation remains valid and docs stay synced.
const baseStyle = `architecture = example; trim_profile = example; floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = open_truss; primary_floor = birch_planks; alternate_floor = spruce_planks; edge_tile = timber_trim; wall_tile = birch_planks; plinth_tile = stone_bricks; ceiling_tile = birch_planks; timber = spruce_planks; truss = a_frame; mood = minimal_bright; organic = 0.25; furnishings = { wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; utility_tag = wall_shelf; display_tile = terracotta; };`;
for (const [field, value] of [
  ['proportions', '(1, 1, 1)'],
  ['roof_pitch', '1'],
  ['opening_rhythm', '2'],
  ['weathering', '0.5'],
] as const) {
  const src = `ashfox 1 module retired { export design S : structure_style { ${baseStyle} ${field} = ${value}; } }`;
  for (const parse of [parseAshfoxProgram, parseAssetSource]) {
    const res = parse(src, 'retired.ashfox');
    assert.ok(res.diagnostics.length > 0, `${field} must fail`);
    const diag = res.diagnostics[0]!;
    assert.equal(diag.code, 'design.invalid-declaration');
    assert.equal(diag.actual, field);
    assert.equal(diag.expected?.type, 'structure_style field');
  }
}
const weatheredStruct = parseStructureSource(
  `ashfox 1 structure keep_weather {
  size = (5b, 4b, 5b);
  palette { wall = stone_bricks; moss = mossy_stone_bricks; }
  box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; }
  weathering { ground_moss { target = wall; into = moss; height = 2b; rate = 50%; } }
}`,
  'keep_weather.ashfox',
);
assert.ok(weatheredStruct.ops.some((op) => op.op === 'weathering'));
verifyTables(describeLanguage());

// 3. Repeatable seeded noise vectors across unified math/noise and preserved domain ops.
const vec = [
  hash2d(17, -23, 404),
  hash3d(3, 5, 7, 404),
  valueNoise2d(1.25, -3.75, 99),
  fbm2d(2.5, 4.125, 1337, 4),
  ridgedMultifractal2d(0.4, 0.9, 1337, 5),
  warpedRidged2d(12, -8, 0.02, 1337),
  voronoi2D(3.2, 7.8, 55),
  ...curlNoise3D(1.1, 2.2, 3.3, 55),
];
const vecRepeat = [
  hash2d(17, -23, 404),
  hash3d(3, 5, 7, 404),
  valueNoise2d(1.25, -3.75, 99),
  fbm2d(2.5, 4.125, 1337, 4),
  ridgedMultifractal2d(0.4, 0.9, 1337, 5),
  warpedRidged2d(12, -8, 0.02, 1337),
  voronoi2D(3.2, 7.8, 55),
  ...curlNoise3D(1.1, 2.2, 3.3, 55),
];
assert.deepEqual(vec, vecRepeat, 'noise primitives must be strictly repeatable');
assert.ok(vec[0]! >= 0 && vec[0]! < 1);
assert.ok(vec[1]! >= 0 && vec[1]! < 1);
assert.ok(vec[2]! >= 0 && vec[2]! < 1);
assert.ok(vec[3]! >= -1 && vec[3]! <= 1);
assert.ok(vec[4]! >= 0 && vec[4]! <= 1);
assert.ok(vec[5]! >= 0 && vec[5]! <= 1);
assert.ok(vec[6]! >= 0 && vec[6]! <= 1);

console.log('design eval parity, retired style fields, and noise vector tests ok');
