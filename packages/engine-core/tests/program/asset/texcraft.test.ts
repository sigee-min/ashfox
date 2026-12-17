import assert from 'node:assert/strict';
import { rasterizeCanonicalTexture } from '../../../src';
import { applyGrainModes } from '../../../src/compiler/program/asset/texture/grain';
import {
  createPaintGridFactory,
  type PaintTone,
  type TextureRegion,
} from '../../../src/compiler/program/asset/texture/raster';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import { prepareStamps } from '../../../src/compiler/program/asset/texture/stamps';
import { summarizeSourceModularity } from '../../../src/hooks/modularityScan';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { RAMP_PRESETS, hexToOklch, relativeLuminance } from '../../../src/textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../../src/textures/paletteRamp';
import { compileDemoModel, minimalModel } from './fixture';
import { compileWorkspace, rig, root, surface } from './parserfixture';

// 1. Verify OKLCH ramp presets keep the authored base, monotonic luminance, and 5-stop expansion.
for (const preset of RAMP_PRESETS) {
  const ramp3 = generateHueShiftedRamp('#9a4e32', preset);
  const ramp5 = expandRampFive(ramp3);
  assert.equal(ramp3.length, 3);
  assert.equal(ramp5.length, 5);
  assert.equal(ramp3[1], '#9a4e32', `${preset} keeps the authored base`);
  assert.ok(relativeLuminance(ramp3[0]) < relativeLuminance(ramp3[1]));
  assert.ok(relativeLuminance(ramp3[1]) < relativeLuminance(ramp3[2]));
  assert.notEqual(Math.round(hexToOklch(ramp3[0]).h), Math.round(hexToOklch(ramp3[2]).h));
}

// 2. Verify ramp() palette call, directional grain modes (fur, wood, cloth, brushed), and pattern edge.
const buildModel = (grainMode: string, withEdge: boolean): string =>
  minimalModel({
    surfaceName: 'skin',
    settings: 'density = 16; forward = north; profile = prop;',
    contractCharts: 'chart body { layout = box; coverage = opaque; }',
    textureBody: `background = bg; background_alpha = 255;
      palette { bg = #222026; coat = ramp(#c46234, warm); oak = ramp(#8c6239, wood); }
      chart body { layout = box; fill = coat; ${withEdge ? 'pattern edge { width = 1px; strength = 1.0; mode = both; }' : ''} }
      grain ${grainMode} { seed = 17; }`,
    geometry: 'cube body { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; }',
  });

for (const mode of ['fur', 'wood', 'cloth', 'brushed']) {
  const res = compileDemoModel(buildModel(mode, true));
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  if (res.ok && res.products[0]?.kind === 'model') {
    const tex = Object.values(res.products[0].model.textures)[0]!;
    const rgba = rasterizeCanonicalTexture(tex.width, tex.height, {
      ...tex.raster!,
      alphaMasks: tex.raster!.alphaMasks ?? [],
    }).rgba.copy();
    assert.equal(rgba.length, tex.width * tex.height * 4);
    assert.equal(res.products[0].telemetry?.textures[tex.id]?.defaultGrain, mode);
  }
}

// A chart name cannot supply PBR. Every declaration scope can specify the finish.
const steel = buildModel('none', false).replace(/\bbody\b/g, 'steel');
const metallicPeak = (source: string): number => {
  const result = compileDemoModel(source);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0];
  assert.ok(product?.kind === 'model');
  const pbr = Object.values(product.model.textures)[0]!.pbr;
  const rgba = pbr?.metallicRoughness?.rgba;
  if (!rgba) return pbr?.metallic ?? 0;
  let peak = 0;
  for (let i = 2; i < rgba.length; i += 4) peak = Math.max(peak, rgba[i]!);
  return peak / 255;
};

assert.equal(metallicPeak(steel), 0);
assert.equal(metallicPeak(buildModel('none', false)), 0);
for (const [scope, diagnostic] of [
  ['material', 'asset.invalid-property'],
  ['header', 'asset.texture.unknown-property'],
  ['chart', 'asset.invalid-property'],
] as const) {
  const withProperty = (setting: string) => {
    if (scope === 'material')
      return steel.replace(
        'material = opaque;\n    texture',
        `material opaque { ${setting} }\n    texture`,
      );
    const start = scope === 'header' ? 'texture tex {' : 'fill = coat;';
    return steel.replace(start, `${start} ${setting}`);
  };
  const finish = withProperty('metallic = 0.8;');
  assert.ok(metallicPeak(finish) > 0, scope);
  assert.equal(metallicPeak(finish.replace(/\bsteel\b/g, 'custom')), metallicPeak(finish), scope);
  for (const key of [
    'roughness',
    'metallic',
    'roughness_variation',
    'normal_strength',
    'edge_wear',
  ]) {
    assert.equal(metallicPeak(withProperty(`${key} = 0;`)), 0, `${scope} ${key}`);
    const invalid = compileDemoModel(withProperty(`${key} = 1.1;`));
    assert.ok(
      !invalid.ok && invalid.diagnostics.some((d) => d.code === 'asset.texture.invalid-pbr'),
      `${scope} ${key}`,
    );
  }
  const unknown = compileDemoModel(withProperty('metalness = 0;'));
  assert.ok(
    !unknown.ok && unknown.diagnostics.some((d) => d.code === diagnostic),
    JSON.stringify(unknown.ok ? scope : unknown.diagnostics),
  );
}

// 3. Verify determinism: edge changes pixels vs no-edge.
const edgeOn = compileDemoModel(buildModel('none', true));
const edgeOff = compileDemoModel(buildModel('none', false));
assert.equal(edgeOn.ok, true);
assert.equal(edgeOff.ok, true);
if (
  edgeOn.ok &&
  edgeOff.ok &&
  edgeOn.products[0]?.kind === 'model' &&
  edgeOff.products[0]?.kind === 'model'
) {
  const t1 = Object.values(edgeOn.products[0].model.textures)[0]!;
  const t2 = Object.values(edgeOff.products[0].model.textures)[0]!;
  const b1 = rasterizeCanonicalTexture(t1.width, t1.height, {
    ...t1.raster!,
    alphaMasks: t1.raster!.alphaMasks ?? [],
  }).rgba.copy();
  const b2 = rasterizeCanonicalTexture(t2.width, t2.height, {
    ...t2.raster!,
    alphaMasks: t2.raster!.alphaMasks ?? [],
  }).rgba.copy();
  assert.notDeepEqual(b1, b2);
}

// 4. Invalid ramp preset fails cleanly.
assert.equal(
  compileDemoModel(buildModel('fur', false).replace('ramp(#c46234, warm)', 'ramp(#c46234, bogus)'))
    .ok,
  false,
);

// Exact source bounds must be checked before conversion or PBR quantization.
const compileRatio = (setting: string) =>
  compileDemoModel(buildModel('none', false).replace('fill = coat;', `fill = coat; ${setting}`));

const unitOverflow = '1.0000000000000001';
const variationOverflow = '0.30000000000000001';
for (const [setting, limit, overflow, code] of [
  ['pattern edge { strength = VALUE; }', '1', unitOverflow, 'invalid-ratio'],
  [
    'pattern gradient { from = coat; to = oak; axis = u; soft = VALUE; }',
    '1',
    unitOverflow,
    'invalid-ratio',
  ],
  ['pattern ao { strength = VALUE; radius = 2u; }', '1', unitOverflow, 'invalid-ratio'],
  [
    'pattern blotch { paint = oak; scale = (1px, 1px, 1px); density = VALUE; phase = 2; }',
    '1',
    unitOverflow,
    'invalid-pattern',
  ],
  ['roughness = VALUE;', '1', unitOverflow, 'invalid-pbr'],
  ['metallic = VALUE;', '1', unitOverflow, 'invalid-pbr'],
  ['normal_strength = VALUE;', '1', unitOverflow, 'invalid-pbr'],
  ['edge_wear = VALUE;', '1', unitOverflow, 'invalid-pbr'],
  ['roughness_variation = VALUE;', '0.3', variationOverflow, 'invalid-pbr'],
] as const) {
  assert.equal(Number(overflow), Number(limit));
  for (const value of ['0', limit]) {
    const valid = compileRatio(setting.replace('VALUE', value));
    assert.ok(valid.ok, valid.ok ? '' : JSON.stringify(valid.diagnostics));
  }
  for (const value of [overflow, '-0.0000000000000001']) {
    const source = setting.replace('VALUE', value);
    const invalid = compileRatio(source);
    assert.ok(!invalid.ok, source);
    assert.ok(
      invalid.diagnostics.some((d) => d.code === `asset.texture.${code}`),
      JSON.stringify(invalid.diagnostics),
    );
  }
}

// 5. Grain modes: clustered relaxation, budget guard, soft/fur phase parity and anisotropy.
{
  const position = { line: 1, column: 1, offset: 0 };
  const region: TextureRegion = {
    x: 0,
    y: 0,
    width: 5,
    height: 5,
    pointAt: (x, y) => [x * 3, y * 3, 0],
  };
  const makeGrid = createPaintGridFactory(
    new Map([
      [
        'stone',
        {
          kind: 'ramp',
          shadow: '#000000',
          base: '#888888',
          light: '#ffffff',
          tones: ['#000000', '#444444', '#888888', '#cccccc', '#ffffff'],
        },
      ],
    ]),
  );
  const sample = (first: PaintTone, area: TextureRegion, empty = false) => {
    const grid = makeGrid(5, 5);
    grid.tones.fill(2);
    grid.tones[2] = first;
    grid.fixed[0] = 1;
    grid.fixed[14] = 1;
    grid.fixed[17] = 1;
    if (!empty) {
      grid.values.fill(grid.roleIds.get('stone')!);
      grid.values[1] = 0;
    }
    assert.ok(
      applyGrainModes(
        grid,
        [area],
        () => 'clustered',
        23,
        'stone',
        'grain',
        { start: position, end: position },
        () => assert.fail('unexpected grain diagnostic'),
      ),
    );
    return grid.tones;
  };
  assert.deepEqual(sample(2, region, true), new Uint8Array(25).fill(2));
  assert.deepEqual(
    sample(2, region),
    Uint8Array.from([2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 3, 2, 2, 2, 3, 2, 3]),
  );
  assert.deepEqual(
    sample(2, { ...region, direction: 'north' }),
    Uint8Array.from([2, 2, 3, 1, 1, 2, 1, 2, 2, 3, 1, 2, 1, 2, 2, 3, 2, 2, 3, 2, 1, 3, 3, 2, 3]),
  );
  assert.deepEqual(
    sample(0, region),
    Uint8Array.from([2, 2, 2, 1, 1, 2, 1, 1, 1, 3, 1, 1, 1, 2, 2, 3, 3, 2, 3, 2, 1, 3, 3, 2, 3]),
  );
  const rejected = makeGrid(5, 5);
  rejected.tones.fill(3);
  const codes: string[] = [];
  assert.equal(
    applyGrainModes(
      rejected,
      [{ ...region, width: Number.MAX_SAFE_INTEGER }],
      () => 'clustered',
      23,
      'stone',
      'grain',
      { start: position, end: position },
      (_p, _s, code) => codes.push(code),
    ),
    false,
  );
  assert.deepEqual(codes, ['asset.texture-budget']);
  assert.deepEqual(rejected.tones, new Uint8Array(25).fill(3));
  for (const mode of ['soft', 'fur'] as const) {
    const size = 96;
    const counts = Array<number>(mode === 'soft' ? 9 : 3).fill(0);
    let jumps = 0,
      along = 0,
      across = 0;
    for (const seed of [1, 7, 23, 71, 99, 123, 401, 4117]) {
      const grid = makeGrid(size, size);
      grid.tones.fill(2);
      grid.values.fill(1);
      assert.ok(
        applyGrainModes(
          grid,
          [{ x: 0, y: 0, width: size, height: size, pointAt: (x, y) => [x, y, 0] }],
          () => mode,
          seed,
          'coat',
          'grain',
          { start: position, end: position },
          () => assert.fail(),
        ),
      );
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const i = y * size + x,
            t = grid.tones[i]!;
          const phase = mode === 'soft' ? (y % 3) * 3 + (x % 3) : y % 3;
          if (t !== 2) counts[phase]!++;
          const dx = x ? Math.abs(t - grid.tones[i - 1]!) : 0;
          const dy = y ? Math.abs(t - grid.tones[i - size]!) : 0;
          if (dx === 2 || dy === 2) jumps++;
          along += dy;
          across += dx;
        }
    }
    const samples = (8 * size * size) / counts.length;
    assert.ok(Math.min(...counts) > samples * 0.05);
    assert.ok(Math.max(...counts) - Math.min(...counts) < samples * 0.02);
    if (mode === 'soft') assert.equal(jumps, 0);
    else assert.ok(along < across * 0.6);
  }
}

// 6. Shape stamps: parser validation, retired pixels guard, arity, CSG subtract/intersect and modularity scan.
{
  const eye = `size = (4px, 3px);
 ellipse white { at = (2px, 1.5px); rx = 2px; ry = 1.5px; fill = sclera; }
 rect pupil { at = (1px, 1px); size = (2px, 2px); fill = iris; }
 dot glint { at = (1px, 1px); fill = light; }`;
  const parse = (body: string) =>
    parseAssetSource(
      `ashfox 1\nmodule faces { export resource eye : stamp { params { iris = color; } ${body} } }`,
    );
  for (const bad of [
    eye.replace('4px', '0px'),
    eye.replace('3px', '3.5px'),
    eye.replace('glint', 'white'),
    eye.replace('fill = iris;', ''),
    eye.replace('light', '#abcdef'),
  ]) {
    assert.ok(parse(bad).diagnostics.length);
  }
  assert.ok(
    parse('pixels = "a"; a = eye;').diagnostics.some(
      (d) => d.code === 'asset.retired-pixels' && d.hint?.includes('shapes'),
    ),
  );
  const compile = (args: string, body = eye) =>
    compileWorkspace(root, {
      surface: surface
        .replace('module surface {', 'module surface { import "./rig.ashfox" as r;')
        .replace('texture atlas {', `texture atlas { stamp pupil = r.eye(${args});`),
      rig: rig.replace(
        'module rig {',
        `module rig { export resource eye : stamp { params { iris = color; } ${body} }`,
      ),
    });
  for (const color of ['brown', 'blue']) {
    const result = compile(color);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    const decl = Object.values(result.hir.surfaces)[0]?.textureSource?.payload.statements.find(
      (s) => s.kind === 'stamp-decl',
    );
    assert.ok(decl?.kind === 'stamp-decl');
    const palette = new Map(
      ['sclera', color, 'light'].map((name) => [
        name,
        { kind: 'color' as const, color: '#ffffff' },
      ]),
    );
    const reporter = createTextureReporter('surface', decl.span, () => {});
    const stamp = prepareStamps([decl], palette, reporter)?.get('pupil');
    assert.deepEqual(
      stamp?.cells.map((cell) => cell?.role ?? null),
      [
        null,
        'sclera',
        'sclera',
        null,
        'sclera',
        'light',
        color,
        'sclera',
        null,
        color,
        color,
        null,
      ],
    );
    palette.delete(color);
    assert.equal(prepareStamps([decl], palette, reporter), null);
  }
  const badArity = compile('red, blue');
  assert.ok(!badArity.ok && badArity.diagnostics.some((d) => d.code === 'asset.stamp-arity'));
  const combined = compile(
    'blue',
    `size = (6px, 1px);
  rect field { at = (0px, 0px); size = (6px, 1px); fill = iris; }
  dot gaps { at = (0px, 0px); repeat { count = 3; step = (2px, 0px); } mode = subtract; fill = iris; }
  rect clip { at = (0px, 0px); size = (4px, 1px); mode = intersect; fill = iris; }`,
  );
  assert.ok(combined.ok);
  const clipped = Object.values(combined.hir.surfaces)[0]?.textureSource?.payload.statements.find(
    (s) => s.kind === 'stamp-decl',
  );
  assert.ok(clipped?.kind === 'stamp-decl');
  const prepared = prepareStamps(
    [clipped],
    new Map([['blue', { kind: 'color' as const, color: '#0000ff' }]]),
    createTextureReporter('surface', clipped.span, () => {}),
  );
  assert.deepEqual(
    prepared?.get('pupil')?.cells.map((cell) => cell?.role ?? null),
    [null, 'blue', null, 'blue', null, null],
  );
  const blocks = (source: string) =>
    summarizeSourceModularity('ashfox 1\nmodule m { ' + source + ' }').blocks;
  assert.equal(blocks(`export resource eye : stamp { params { iris = color; } ${eye} }`).length, 1);
  assert.deepEqual(blocks('stamp eye { at = (1px, 1px); }'), []);
  assert.deepEqual(blocks('stamp eye = face.eye(brown);'), []);
}
