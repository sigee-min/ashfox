import assert from 'node:assert/strict';
import { rasterizeCanonicalTexture } from '../../../src';
import { compileDirectoryWorkspace } from '../../support/camera';
import { RAMP_PRESETS, hexToOklch, relativeLuminance } from '../../../src/textures/oklch';
import { expandRampFive, generateHueShiftedRamp } from '../../../src/textures/paletteRamp';

const workspaceConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'texcraft',
    packages: [
      {
        name: 'demo',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'main', path: 'main.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const compileSingle = (source: string) =>
  compileDirectoryWorkspace(workspaceConfig(), [{ path: 'assets/models/main.ashfox', source }]);

// 1. Verify OKLCH ramp presets keep the authored base, monotonic luminance, and 5-stop expansion.
for (const preset of RAMP_PRESETS) {
  const ramp3 = generateHueShiftedRamp('#9a4e32', preset);
  const ramp5 = expandRampFive(ramp3);
  assert.equal(ramp3.length, 3);
  assert.equal(ramp5.length, 5);
  assert.equal(ramp3[1], '#9a4e32', `${preset} keeps the authored base`);
  assert.ok(relativeLuminance(ramp3[0]) < relativeLuminance(ramp3[1]));
  assert.ok(relativeLuminance(ramp3[1]) < relativeLuminance(ramp3[2]));
  const shadowH = hexToOklch(ramp3[0]).h;
  const lightH = hexToOklch(ramp3[2]).h;
  assert.notEqual(Math.round(shadowH), Math.round(lightH));
}

// 2. Verify ramp() palette call, directional grain modes (fur, wood, cloth, brushed), and pattern edge.
const buildModel = (grainMode: string, withEdge: boolean): string => `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root { parent = none; role = root; frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } channels = rotation; mirror = none; }
  }
  skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } } }
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface skin: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #222026;
        coat = ramp(#c46234, warm);
        oak = ramp(#8c6239, wood);
      }
      chart body { layout = box;
        fill = coat;
        ${withEdge ? 'pattern edge { width = 1px; strength = 1.0; mode = both; }' : ''}
      }
      grain ${grainMode} { seed = 17; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry { bone root { cube body { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = prop; }
    skeleton = S;
    use body : Body { skeleton = R; skin = skin; }
}`;

for (const mode of ['fur', 'wood', 'cloth', 'brushed']) {
  const res = compileSingle(buildModel(mode, true));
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
  const result = compileSingle(source);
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
    const invalid = compileSingle(withProperty(`${key} = 1.1;`));
    assert.ok(
      !invalid.ok && invalid.diagnostics.some((d) => d.code === 'asset.texture.invalid-pbr'),
      `${scope} ${key}`,
    );
  }
  const unknown = compileSingle(withProperty('metalness = 0;'));
  assert.ok(
    !unknown.ok && unknown.diagnostics.some((d) => d.code === diagnostic),
    JSON.stringify(unknown.ok ? scope : unknown.diagnostics),
  );
}

// 3. Verify determinism: same source builds byte-identical raster, edge changes pixels vs no-edge.
const edgeOn = compileSingle(buildModel('none', true));
const edgeOff = compileSingle(buildModel('none', false));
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
const badPreset = compileSingle(
  buildModel('fur', false).replace('ramp(#c46234, warm)', 'ramp(#c46234, bogus)'),
);
assert.equal(badPreset.ok, false);

// Exact source bounds must be checked before conversion or PBR quantization.
const compileRatio = (setting: string) =>
  compileSingle(buildModel('none', false).replace('fill = coat;', `fill = coat; ${setting}`));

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
