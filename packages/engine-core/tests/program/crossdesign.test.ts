import {
  readDeclaration,
  type DeclSchema,
  type DeclarationExpression,
  type FieldType,
} from '@ashfox/internal-contracts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DirectoryFile } from '../../src/project/directory/contract';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { decodeUnitNumber } from '../../src/project/program/syntax/blockLowering';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { parseFailureError, SourceFailureError } from '../../src/project/source/failure';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { checkAliasSuggestions } from '../support/aliases';
import { compileDirectoryWorkspace } from '../support/camera';
import { ambienceSpec } from '../support/defaults';
import { testWorldAmbience } from '../support/look';
import { loadStdLibsCached } from '../support/stdlibs';
import { workspaceJson } from './asset/fixture';

const baseSrc = `ashfox 1\nmodule base_mod { export design Base { tone: color = #dcf7fc; width: unit = 4u; px_inset: texel = 4px; roof: string = "hip"; mat: string = "iron"; dur: second = 0.3s; } }`;
const midSrc = `ashfox 1
module mid_mod {
  import "./base.ashfox" as base;
  export design Derived {
    tone: color = base.Base.tone; scaled: unit = base.Base.width * 2; scaled_ratio_mul: texel = 4px * 50%;
    scaled_ratio_div: texel = 4px / 50%; ratio_div_plain: ratio = 50% / 2; x_px: texel = 4px;
    builtin_min: unit = min(base.Base.width, 8u); builtin_clamp: unit = clamp(12u, 2u, 6u);
    builtin_texel: texel = texels(2u, 2); builtin_abs: unit = abs(-4u); builtin_vec_x: unit = vec2(4u, 8u).x;
    rect_local: texel_rect = (Derived.x_px, Derived.x_px, Derived.x_px, Derived.x_px);
    rect_cross: texel_rect = (base.Base.px_inset, Derived.builtin_texel, base.Base.px_inset, 4px);
    roof: string = base.Base.roof; mat: string = base.Base.mat; dur: second = base.Base.dur * 2;
    core: color = base.Base.tone; mid: color = #6bc8e3; outer: color = #3469a6; smoke: color = #273854;
    check cross_width = Derived.scaled == 8u; check cross_tone = base.Base.tone == #dcf7fc;
    check cross_dur = Derived.dur > 400ms; check builtin_min_plain = min(1, 2) == 1;
    check builtin_min = Derived.builtin_min == 4u; check builtin_clamp = Derived.builtin_clamp == 6u;
    check builtin_abs = Derived.builtin_abs == 4u; check builtin_vec_x = Derived.builtin_vec_x == 4u;
    check ratio_mul = Derived.scaled_ratio_mul == 2px; check ratio_div = Derived.scaled_ratio_div == 8px;
    check ratio_plain_div = Derived.ratio_div_plain == 25%;
  }
}`;
const spriteSrc = `ashfox 1\nsprite cross_sp { import "../module/mid.ashfox" as theme; export resource frame : material { ramp { mode = auto; base = #7a8fa8; preset = metal; } } profile = ui_9slice; canvas = (128px, 128px); slice = theme.Derived.rect_local; rect dot { at = (16px, 16px); size = (96px, 96px); radius = 6px; material = frame; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; axis = [(16px, 16px), (112px, 112px)]; } } }`;
const spriteCrossTupleSrc = spriteSrc
  .replace('cross_sp', 'cross_sp_tuple')
  .replace('#7a8fa8', '#8fa8c2')
  .replace('rect_local', 'rect_cross')
  .replace('rect dot', 'rect dot2');
const structureSrc = `ashfox 1\nstructure cross_st { import "../module/mid.ashfox" as theme; density = 1; seed = 1; size = (5b, 7b, 5b); palette { wall = cobblestone; stair = cobblestone_stairs(facing = north, half = bottom); ridge = cobblestone_slab(type = bottom); } box { from = (0b, 0b, 0b); to = (4b, 3b, 4b); block = wall; } roof { style = theme.Derived.roof; axis = z; from = (0b, 4b, 0b); to = (4b, 6b, 4b); stair = stair; ridge = ridge; } }`;
const vfxSrc = `ashfox 1\nvfx cross_fx { import "../module/mid.ashfox" as theme; duration = theme.Derived.dur; fps = 30; loop = once; palette = theme.Derived; element arc : slash_arc { time = 0.05s..0.45s; blend = additive; radius = 6u..14u; arc = -80deg..80deg; pitch = 10deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 9; } dissolve directional_wipe { frames = 8; edge_glow = core; } scale = 0.7 -> 1.1; alpha = 0.4 -> 1.0 -> 0.0; } element w : ring { time = 0.08s..0.52s; blend = additive; radius = 2u..12u; segments = 24; bevel = 0.4; texture magic_circle { runes = 12; rings = 3; seed = 9; } scale = 0.5 -> 1.2; alpha = 0.3 -> 0.9 -> 0.0; } emitter sparks : voxel_burst { time = 0.08s..0.42s; count = 36; life = 0.25s..0.4s; speed = 2u..5u; shape = cone(50deg, 2u); size_over_life = 1.4u -> 0.8u; seed = 9; color_over_life = core -> mid -> edge; } }`;
const soundSrc = `ashfox 1\nsound cross_sd { import "../module/mid.ashfox" as theme; profile = impact; duration = 0.5s; seed = 7; voice strike : material { material = theme.Derived.mat; pitch = 420hz; size = 1.0; hardness = 0.9; damping = 0.5; brightness = 0.7; modes = 12; gain { env = ad; attack = 4ms; peak = 0.9; curve = exp; } } seq play { start = 5ms; step hit { voice = strike; at = 0s; duration = 300ms; } } variants { main = 1; } master { gain = 0db; peak = -1.5db; limit = true; } }`;

const baseMods = [
  { subpath: './base', path: 'module/base.ashfox' },
  { subpath: './mid', path: 'module/mid.ashfox' },
];
const compileCross = (
  entries: readonly { name: string; path: string }[],
  files: readonly DirectoryFile[],
) =>
  compileDirectoryWorkspace(
    workspaceJson({ name: 'crossdesign_test', pkgName: 'world', entries, modules: baseMods }),
    files,
  );

const res = compileCross(
  [
    { name: 'cross_sp', path: 'sprites/cross_sp.ashfox' },
    { name: 'cross_sp_tuple', path: 'sprites/cross_sp_tuple.ashfox' },
    { name: 'cross_st', path: 'structures/cross_st.ashfox' },
    { name: 'cross_fx', path: 'vfx/cross_fx.ashfox' },
    { name: 'cross_sd', path: 'sounds/cross_sd.ashfox' },
  ],
  [
    { path: 'assets/module/base.ashfox', source: baseSrc },
    { path: 'assets/module/mid.ashfox', source: midSrc },
    { path: 'assets/sprites/cross_sp.ashfox', source: spriteSrc },
    { path: 'assets/sprites/cross_sp_tuple.ashfox', source: spriteCrossTupleSrc },
    { path: 'assets/structures/cross_st.ashfox', source: structureSrc },
    { path: 'assets/vfx/cross_fx.ashfox', source: vfxSrc },
    { path: 'assets/sounds/cross_sd.ashfox', source: soundSrc },
  ],
);
assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
if (res.ok) {
  type SpriteProduct = Extract<(typeof res.products)[number], { kind: 'sprite' }>;
  for (const name of ['cross_sp', 'cross_sp_tuple']) {
    const sp: SpriteProduct | undefined = res.products.find(
      (p): p is SpriteProduct => p.kind === 'sprite' && p.entry.entryName === name,
    );
    assert.deepEqual(sp?.sprite.nineSlice, {
      left: 4,
      right: 4,
      top: 4,
      bottom: 4,
    });
  }
  const fx = res.products.find((p) => p.kind === 'vfx');
  assert.ok(
    fx?.kind === 'vfx' && fx.vfx.palette.core === '#dcf7fc' && fx.recipe.durationSeconds === 0.6,
  );
}

for (const [entry, src, midMod, errRe] of [
  [
    { name: 'cross_sp', path: 'sprites/cross_sp.ashfox' },
    spriteSrc,
    midSrc.replace(
      'import "./base.ashfox" as base;',
      'import "./base.ashfox" as base;\n  import "./base.ashfox" as unused_dep;',
    ),
    /unused-import/,
  ],
  [
    { name: 'cross_sp', path: 'sprites/cross_sp.ashfox' },
    spriteSrc,
    midSrc.replace(
      'check cross_width = Derived.scaled == 8u;',
      'check cross_width = Derived.scaled == 99u;',
    ),
    /design check|design-check/i,
  ],
  [
    { name: 'cross_sd', path: 'sounds/cross_sd.ashfox' },
    soundSrc,
    midSrc.replace('Derived.dur > 400ms', 'Derived.dur > 10s'),
    /design check|design-check/i,
  ],
  [
    { name: 'cross_sd', path: 'sounds/cross_sd.ashfox' },
    soundSrc,
    midSrc.replace('Derived.dur > 400ms', 'base.Base.nonexistent == 1'),
    /design check|design-check/i,
  ],
] as const) {
  const r = compileCross(
    [entry],
    [
      { path: 'assets/module/base.ashfox', source: baseSrc },
      { path: 'assets/module/mid.ashfox', source: midMod },
      { path: `assets/${entry.path}`, source: src },
    ],
  );
  assert.ok(!r.ok && errRe.test(JSON.stringify(r.diagnostics)));
}

// Schema-bound designs share both parser entry points.
const source = loadStdLibsCached().get(ambienceSpec)!;
const readPreset = (input: string) =>
  testWorldAmbience('test', new Map([[virtualLibraryLogicalPath(ambienceSpec), input]]));
const ambience = readPreset(source);
assert.deepEqual(
  ambience.layout.buildings.filter((r) => r.exclusive).flatMap((r) => r.query.any),
  ['forge'],
);
assert.equal(
  createHash('sha256').update(JSON.stringify(ambience)).digest('hex'),
  'dd6e99ba8a9974785117fd1982d110a25a987b7d245a4870891a64f5357d0125',
);

const withCheck = (check: string) =>
  source.replace(' : ambience_preset {', ` : ambience_preset { ${check}`);
assert.deepEqual(readPreset(withCheck('check good = true;')), ambience);
for (const value of ['1', 'missing', 'false']) {
  const check = `check good = ${value};`;
  const input = withCheck(check);
  assert.throws(
    () => readPreset(input),
    (err: unknown) => {
      assert.ok(err instanceof SourceFailureError);
      const d = err.diagnostics[0]!;
      assert.ok(
        /RiverFlow\.good/.test(d.message) &&
          d.location?.span &&
          input.slice(d.location.span.start.offset, d.location.span.end.offset) === check,
      );
      return true;
    },
  );
}

const sample = (fields: string, check = '') =>
  `ashfox 1\nmodule test { import "std/sound/ambient/fire" as fire; export design Forge : ambience_preset { layers=[{ sound=fire.hearth_roar; radius=(1,10); ${fields} },]; ${check} } }`;
const valid = sample('gain=0.5; stages=[day,dusk]; interval=(250ms,2s);', 'check good = true;');
for (const parse of [parseAssetSource, parseAshfoxProgram]) {
  checkAliasSuggestions(parse);
  assert.deepEqual(parse(valid).diagnostics, []);
  const typoSource = valid.replace('ambience_preset', 'ambience_presett');
  const unknown = parse(typoSource).diagnostics[0]!;
  assert.ok(
    unknown.suggestions?.[0] === 'ambience_preset' &&
      typoSource.slice(unknown.span.start.offset, unknown.span.end.offset) === 'ambience_presett',
  );
  const empty = 'ashfox 1 module test { design Test : ambience_preset { } }';
  const missing = parse(empty).diagnostics[0]!;
  assert.ok(
    missing.actual === 'missing layers' && missing.span.start.offset === empty.indexOf('}') + 1,
  );
  assert.deepEqual(missing.span.start, missing.span.end);
  assert.deepEqual(parse(valid.replace('gain=0.5', 'gain=1')).diagnostics, []);
  const literal = '1.00000000000000001';
  const excess = valid.replace('gain=0.5', `gain=${literal}`);
  const d = parse(excess).diagnostics[0]!;
  assert.ok(
    d.actual === literal && excess.slice(d.span.start.offset, d.span.end.offset) === literal,
  );
  for (const malformed of [
    'check good;',
    'check good =;',
    'check a.b = true;',
    'check good = true extra;',
    'check good = true {}',
    'check good extra = true;',
  ]) {
    const r = parse(valid.replace('check good = true;', malformed));
    assert.ok(
      ('unit' in r ? r.unit : r.file) === null && r.diagnostics[0]?.code === 'design.invalid-check',
      malformed,
    );
  }
  const input = sample('gain=2; stages=[dya]; interval=(250msec,2s);');
  const mixed = parse(input);
  assert.equal('unit' in mixed ? mixed.unit : mixed.file, null);
  assert.deepEqual(
    mixed.diagnostics.map((x) => x.actual),
    ['2', 'dya', 'msec'],
  );
  const unit = mixed.diagnostics[2]!;
  assert.ok(
    unit.code ===
      (parse === parseAssetSource ? 'asset.invalid-number-unit' : 'program.invalid-number-unit') &&
      unit.expected?.type === 'unit' &&
      input.slice(unit.span.start.offset, unit.span.end.offset) === 'msec',
  );
  assert.deepEqual(unit.suggestions, ['ms']);
  const bad = parse(sample('gain=2; stages=[dya]; weathre=(1,2);')).diagnostics;
  assert.deepEqual(
    bad.map((x) => x.actual),
    ['2', 'dya', 'weathre'],
  );
  assert.deepEqual([bad[1]?.suggestions, bad[2]?.suggestions], [['day'], ['weather']]);
  assert.ok(bad.every((x) => x.expected));
  assert.deepEqual(parseFailureError('test', bad).diagnostics[1]?.suggestions, ['day']);
  const wrong = parse(sample('gain=2s; stages=[[day]];')).diagnostics;
  assert.deepEqual([wrong[0]?.expected?.unit, wrong[1]?.actual], ['none', '4']);
  assert.ok(parse(valid.replace('fire.hearth_roar', 'missing.voice')).diagnostics.length);
}
for (const badVal of ['false', '1'])
  assert.equal(
    parseAssetSource(valid.replace('true', badVal)).diagnostics[0]?.code,
    'asset.design-check',
  );
assert.deepEqual(
  parseAshfoxProgram(
    valid.replace('gain', 'gian').replace('day', 'dya').replace('radius', 'raduis'),
  ).diagnostics.map((x) => x.actual),
  ['raduis', 'gian', 'dya'],
);
const unitTypo = parseAshfoxProgram(valid.replace('250ms', '250msec')).diagnostics[0];
assert.ok(unitTypo?.actual === 'msec' && unitTypo.suggestions?.[0] === 'ms');
const design = parseAssetSource(valid).unit?.declarations[0];
assert.ok(design?.kind === 'design' && design.typedDesign?.schema === 'ambience_preset');
const layer = design.typedDesign.value.layers[0]!;
assert.deepEqual(
  [layer.interval, layer.weather],
  [
    [0.25, 2],
    [0, 0],
  ],
);
assert.ok(Object.isFrozen(layer) && Object.isFrozen(layer.interval));
assert.throws(() => readPreset(source.replace(' : ambience_preset', '')), SourceFailureError);

const schema: DeclSchema = {
  id: 'example',
  doc: 'Open tags.',
  since: 1,
  fields: {
    label: { type: { kind: 'tag' }, optional: false, doc: 'A content tag.' },
    count: {
      type: { kind: 'number', unit: 'none', integer: true },
      optional: true,
      default: 2,
      doc: 'Count.',
    },
  },
};
const span = design.span;
const tagged = (value: string) =>
  readDeclaration(
    schema,
    { span, entries: [{ key: 'label', span, value: { kind: 'path', value, span } }] },
    { schemas: {}, imports: new Set() },
  );
assert.deepEqual(tagged('unregistered.new_tag').value, { label: 'unregistered.new_tag', count: 2 });
assert.equal(tagged('bad..tag').value, null);

const countLit = (numerator: bigint, denominator: bigint, text: string) =>
  ({ kind: 'number', numerator, denominator, text, unit: 'plain', rawUnit: '', span }) as const;
const readCount = (value: ReturnType<typeof countLit>) =>
  readDeclaration(
    schema,
    {
      span,
      entries: [
        { key: 'label', span, value: { kind: 'path', value: 'item', span } },
        { key: 'count', span, value },
      ],
    },
    { schemas: {}, imports: new Set() },
  );
const den = 10n ** 17n;
const excessCount = readCount(countLit(den + 1n, den, '1.00000000000000001'));
assert.ok(
  excessCount.value === null &&
    excessCount.diagnostics[0]?.span === span &&
    excessCount.diagnostics[0]?.actual === '1.00000000000000001',
);
assert.equal(readCount(countLit(den, den, '1')).value?.count, 1);

for (const [unit, rawUnit, num, div] of [
  ['millisecond', 'ms', 250n, 1n],
  ['second', 's', 1n, 4n],
  ['ratio', '%', 25n, 1n],
  ['hertz', 'khz', 1n, 4000n],
] as const) {
  const expr = { ...countLit(num, div, '0.25'), unit, rawUnit };
  assert.deepEqual(decodeUnitNumber(expr, 'any'), { ok: true, value: 0.25 });
  const scaled = readDeclaration(
    {
      ...schema,
      fields: {
        value: {
          type: {
            kind: 'number',
            unit: unit === 'millisecond' ? 'second' : unit,
            min: 0.25,
            max: 0.25,
          },
          optional: false,
          doc: 'scaled',
        },
      },
    },
    { span, entries: [{ key: 'value', span, value: expr }] },
    { schemas: {}, imports: new Set() },
  );
  assert.equal(scaled.value?.value, 0.25);
}
console.log('cross-module and schema-bound design resolution tests ok');

const readSeries = (kind: 'range' | 'transition', value: DeclarationExpression) => {
  const of: FieldType = { kind: 'number', unit: 'none', min: 0, max: 1 };
  return readDeclaration(
    { ...schema, fields: { series: { type: { kind, of }, doc: 'series', optional: false } } },
    { span, entries: [{ key: 'series', span, value }] },
    { schemas: {}, imports: new Set() },
  );
};
const ep = (value: number) => ({ kind: 'scalar' as const, value, span });
for (const high of [1, 1.01]) {
  const min = ep(0),
    max = ep(high);
  for (const r of [
    readSeries('range', { kind: 'range', min, max, span }),
    readSeries('transition', { kind: 'transition', steps: [{ value: min }, { value: max }], span }),
  ]) {
    assert.deepEqual(r.value, high === 1 ? { series: [0, 1] } : null);
    assert.equal(r.diagnostics.length, high === 1 ? 0 : 1);
  }
}
assert.equal(
  readSeries('transition', { kind: 'transition', steps: [{ value: ep(0) }], span }).value,
  null,
);
