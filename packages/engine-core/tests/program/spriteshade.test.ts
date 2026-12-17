import assert from 'node:assert/strict';
import { blendPixelOver } from '../../src/compiler/sprite/alpha';
import { evaluateMaterialShade } from '../../src/compiler/sprite/shade';
import { compileSpriteDocument, parseSpriteSource, readSpriteDocument } from '../../src/index';

const models = [
  'standard',
  'metal',
  'blade',
  'glass',
  'gem',
  'crystal',
  'emboss',
  'gold',
  'ui_9slice',
] as const;
type Model = (typeof models)[number];

const axis = 'axis = [(12px, 22px), (51px, 22px)];';
const rotatedAxis = 'axis = [(22px, 12px), (22px, 51px)];';
const sprite = (model: Model | undefined, shade: string, shape?: string): string => `ashfox 1
sprite probe {
  export resource m : material { ramp { mode = auto; base = #7a68c8; preset = gem; } }
  canvas = (64px, 64px);
  ${model === 'ui_9slice' ? 'profile = ui_9slice; slice = (16px, 16px, 16px, 16px);' : 'profile = item;'}
  ${shape ?? 'rect sample { at = (8px, 8px); size = (48px, 48px); radius = 9px;'}
    material = m;
    shade { ${model === undefined ? '' : `model = ${model};`} ${shade} }
  }
}`;

const render = (model: Model | undefined, shade: string): Uint8Array => {
  const parsed = parseSpriteSource(sprite(model, shade), 'shade.ashfox');
  assert.ok(parsed.item);
  const result = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    'shade.ashfox',
  );
  if (!result.ok) assert.fail(JSON.stringify(result.diagnostics));
  const [product] = result.products;
  assert.ok(product);
  return product.raster.rgba.copy();
};

const differs = (model: Model, parameter: string, a: Uint8Array, b: Uint8Array): void => {
  assert.notEqual(Buffer.compare(a, b), 0, `${model} must respond to ${parameter}`);
};

for (const model of models) {
  const common = 'form = bevel; light = top_left;';
  const baseline = render(model, `${common} contrast = 3; specular = 2; ${axis}`);
  differs(
    model,
    'contrast',
    baseline,
    render(model, `${common} contrast = 0; specular = 2; ${axis}`),
  );
  differs(
    model,
    'specular',
    baseline,
    render(model, `${common} contrast = 3; specular = 0; ${axis}`),
  );
  differs(
    model,
    'axis',
    baseline,
    render(model, `${common} contrast = 3; specular = 2; ${rotatedAxis}`),
  );
  differs(
    model,
    'light',
    baseline,
    render(model, `form = bevel; light = bottom_right; contrast = 3; specular = 2; ${axis}`),
  );
  differs(
    model,
    'form',
    baseline,
    render(model, `form = cylinder; light = top_left; contrast = 3; specular = 2; ${axis}`),
  );
}

for (const model of ['metal', 'blade', 'emboss', 'gold', 'ui_9slice'] as const) {
  const shade = `form = bevel; light = top_left; contrast = 2; ${axis}`;
  differs(
    model,
    'bevel_width',
    render(model, `${shade} bevel_width = 0.5px;`),
    render(model, `${shade} bevel_width = 16px;`),
  );
}

const read = (model: Model | undefined, shade: string) => {
  const { masks, materials, item } = parseSpriteSource(sprite(model, shade), 'shade.ashfox');
  return readSpriteDocument({ masks, materials, item }, 'shade.ashfox');
};
const basic = 'form = round; light = top_left; contrast = 2;';
for (const model of [undefined, 'standard', 'glass', 'gem', 'crystal'] as const) {
  assert.throws(
    () => read(model, `${basic} bevel_width = 4px;`),
    /\/shade\/bevel_width: expected allowed key/,
  );
}

for (const model of models) {
  if (model !== 'metal' && model !== 'blade') {
    assert.throws(() => read(model, `${basic} ${axis}`), /\/shade\/axis: expected allowed key/);
  }
  for (const form of ['bevel', 'cylinder']) {
    const axial = `form = ${form}; light = top_left; contrast = 2;`;
    assert.throws(() => read(model, axial), /\/shade: expected required key axis/);
    assert.throws(
      () => read(model, `${axial} axis = [(12px, 12px), (12px, 12px)];`),
      /\/shade\/axis: expected distinct points/,
    );
  }
}

// Metal and blade preserve optional authored axis on non-axial forms and use it to orient the ridge.
for (const model of ['metal', 'blade'] as const) {
  for (const form of ['flat', 'round', 'facet'] as const) {
    const baseShade = `form = ${form}; light = top_left; contrast = 2;`;
    const omittedLayer = read(model, baseShade).item.layers[0];
    assert.ok(omittedLayer?.op === 'shape' && 'light' in omittedLayer.shade);
    assert.equal(omittedLayer.shade.axis, undefined);

    const authoredLayer = read(model, `${baseShade} ${axis}`).item.layers[0];
    assert.ok(authoredLayer?.op === 'shape' && 'light' in authoredLayer.shade);
    assert.deepEqual(authoredLayer.shade.axis, [
      [12, 22],
      [51, 22],
    ]);

    assert.throws(
      () => read(model, `${baseShade} axis = [(12px, 12px), (12px, 12px)];`),
      /\/shade\/axis: expected distinct points/,
    );

    const withoutAxis = render(model, baseShade);
    const withAxis = render(model, `${baseShade} ${axis}`);
    const withRotatedAxis = render(model, `${baseShade} ${rotatedAxis}`);
    differs(model, `${form} optional axis`, withoutAxis, withAxis);
    differs(model, `${form} rotated axis`, withAxis, withRotatedAxis);
  }
}

// Unlit flat form on default/standard model neither requires nor accepts inert lighting controls.
const flatDefault = read(undefined, 'form = flat;').item.layers[0];
assert.ok(flatDefault?.op === 'shape');
assert.deepEqual(flatDefault.shade, { form: 'flat' });
const flatStandard = read('standard', 'form = flat;').item.layers[0];
assert.ok(flatStandard?.op === 'shape');
assert.deepEqual(flatStandard.shade, { form: 'flat', model: 'standard' });
assert.equal(
  Buffer.compare(render(undefined, 'form = flat;'), render('standard', 'form = flat;')),
  0,
  'default and explicit standard flat shades must render identically',
);
for (const model of [undefined, 'standard'] as const) {
  assert.throws(
    () => read(model, 'form = flat; light = top_left;'),
    /\/shade\/light: expected allowed key/,
  );
  assert.throws(
    () => read(model, 'form = flat; contrast = 0;'),
    /\/shade\/contrast: expected allowed key/,
  );
  assert.throws(
    () => read(model, 'form = flat; specular = 0;'),
    /\/shade\/specular: expected allowed key/,
  );
  assert.throws(() => read(model, `form = flat; ${axis}`), /\/shade\/axis: expected allowed key/);
  assert.throws(
    () => read(model, 'form = flat; bevel_width = 4px;'),
    /\/shade\/bevel_width: expected allowed key/,
  );
}

// Non-standard material models with form = flat remain lit and still require light and contrast.
for (const model of [
  'metal',
  'blade',
  'glass',
  'gem',
  'crystal',
  'emboss',
  'gold',
  'ui_9slice',
] as const) {
  assert.throws(() => read(model, 'form = flat;'), /\/shade: expected required key light/);
  assert.throws(
    () => read(model, 'form = flat; light = top_left;'),
    /\/shade: expected required key contrast/,
  );
  if (model !== 'metal' && model !== 'blade') {
    assert.throws(
      () => read(model, `form = flat; light = top_left; contrast = 2; ${axis}`),
      /\/shade\/axis: expected allowed key/,
    );
  }
  const flatBase = render(model, 'form = flat; light = top_left; contrast = 3; specular = 2;');
  differs(
    model,
    'flat contrast',
    flatBase,
    render(model, 'form = flat; light = top_left; contrast = 0; specular = 2;'),
  );
  differs(
    model,
    'flat specular',
    flatBase,
    render(model, 'form = flat; light = top_left; contrast = 3; specular = 0;'),
  );
  differs(
    model,
    'flat light',
    flatBase,
    render(model, 'form = flat; light = bottom_right; contrast = 3; specular = 2;'),
  );
}

for (const model of ['glass', 'gem', 'crystal', 'ui_9slice'] as const) {
  assert.throws(() => read(model, 'form = round; light = top_left;'), /required key contrast/);
  assert.throws(
    () => read(model, `${basic} specular = 3;`),
    /\/shade\/specular: expected integer 0\.\.2/,
  );
  assert.throws(
    () => read(model, 'form = round; light = top_left; contrast = 4;'),
    /\/shade\/contrast: expected integer 0\.\.3/,
  );
}

const derived = parseSpriteSource(
  sprite(
    'glass',
    'form = cylinder; light = top_left; contrast = 2;',
    'capsule sample { from = (12px, 22px); to = (51px, 22px); radius = 8px;',
  ),
  'shade.ashfox',
);
const layer = readSpriteDocument(
  { masks: derived.masks, materials: derived.materials, item: derived.item },
  'shade.ashfox',
).item.layers[0];
assert.ok(layer?.op === 'shape' && layer.shade.form === 'cylinder');
assert.deepEqual(layer.shade.axis, [
  [12, 22],
  [51, 22],
]);

const frame = render(
  'ui_9slice',
  `form = bevel; light = top_left; contrast = 3; specular = 2; ${axis}`,
);
const pixel = (x: number, y: number) => frame.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4);
assert.deepEqual(pixel(26, 26), pixel(37, 37), 'frame center remains uniform');

const compileSrc = (source: string): Uint8Array => {
  const { item, masks, materials } = parseSpriteSource(source, 'probe.ashfox');
  const build = compileSpriteDocument({ item, masks, materials });
  if (!build.ok) assert.fail(JSON.stringify(build.diagnostics));
  return build.products[0]!.raster.rgba.copy();
};

// Concave notch: the inner wall faces right even on the left half of the canvas.
for (const form of ['round', 'bevel', 'emboss']) {
  const shade =
    form === 'bevel'
      ? `form = bevel; ${axis}`
      : form === 'emboss'
        ? 'form = round; model = emboss;'
        : 'form = round;';
  const rgba = compileSrc(`ashfox 1
sprite notch {
 export resource ink : material { ramp { mode = explicit; colors = [#040508, #747474, #f0f0f0]; } }
 profile = icon; canvas = (64px,64px);
 rect ground { at = (4px,4px); size = (56px,56px); material = ink; shade {form = flat;} }
 polygon ledge {
   points = [(10px,10px),(54px,10px),(54px,20px),(22px,20px),(22px,52px),(10px,52px)];
   material = ink; shade { ${shade} light = left; contrast = 2; }
 }
}`);
  const red = (x: number) => rgba[(32 * 64 + x) * 4]!;
  assert.ok(red(10) > red(21), form);
  assert.ok(red(22) < red(23) && red(23) < red(24) && red(24) < red(25), form);
  assert.equal(red(25), red(40));
  assert.equal(rgba[3], 0);
}

// #2620: zero specular yields exact zero specular energy across all models; emboss has single relief.
const probeShade = (shade: Parameters<typeof evaluateMaterialShade>[0]['shade']) =>
  evaluateMaterialShade({
    shade,
    x: 16,
    y: 16,
    sdfDist: -1,
    gradX: -Math.SQRT1_2,
    gradY: -Math.SQRT1_2,
    halfThickness: 16,
    spinePerp: 0,
    hasSpine: false,
  }).specEnergy;
for (const model of models) {
  assert.equal(
    probeShade({ form: 'round', model, light: 'top_left', contrast: 2, specular: 0 }),
    0,
    `${model} specular=0 must yield 0 energy`,
  );
}
assert.deepEqual(
  render(
    'emboss',
    'form = round; bevel_width = 6px; light = top_left; contrast = 2; specular = 1;',
  ),
  render('emboss', 'form = flat; bevel_width = 6px; light = top_left; contrast = 2; specular = 1;'),
  'emboss evaluates one relief without formRelief double bevel',
);
const sweep = (['top_left', 'top', 'top_right', 'bottom_right'] as const).map((light) =>
  probeShade({ form: 'round', model: 'emboss', bevel_width: 6, light, contrast: 2, specular: 2 }),
);
assert.ok(sweep[0]! > sweep[1]! && sweep[1]! >= sweep[2]! && sweep[3] === 0);
const sampleCircle = (s: number) =>
  compileSrc(`ashfox 1
sprite c {
  export resource m : material { ramp { mode = explicit; colors = [#101010, #808080, #e0e0e0]; } }
  profile = item; canvas = (${s}px, ${s}px);
  circle d { at = (${s / 2}px, ${s / 2}px); radius = ${s / 4}px; material = m; shade { form = round; light = left; contrast = 2; specular = 0; } }
}`)[(Math.floor(s / 2) * s + Math.floor(s * 0.375)) * 4]!;
assert.ok(Math.abs(sampleCircle(64) - sampleCircle(128)) <= 3);
assert.ok(Math.abs(sampleCircle(128) - sampleCircle(256)) <= 3);

// Linear RGB alpha blend (50% white over black ~= 188, not sRGB 128) and directional flat contact shadow.
const linBuf = new Float32Array([0, 0, 0, 255, 0, 0, 0, 0]);
blendPixelOver(linBuf, 0, 255, 255, 255, 0.5);
blendPixelOver(linBuf, 1, 200, 120, 80, 0.5);
assert.ok(Math.round(linBuf[0]!) >= 186 && Math.round(linBuf[0]!) <= 189);
assert.deepEqual([linBuf[4], linBuf[5], linBuf[6]], [200, 120, 80]);
const fcRgba = compileSrc(`ashfox 1
sprite fc {
  export resource g : material { ramp { mode = explicit; colors = [#303030, #909090, #d0d0d0]; } }
  profile = item; canvas = (64px, 64px);
  rect bg { at = (4px, 4px); size = (56px, 56px); material = g; shade { form = flat; } }
  rect fg { at = (20px, 20px); size = (24px, 24px); material = g; shade { form = flat; } }
}`);
assert.ok(fcRgba[(44 * 64 + 44) * 4]! < fcRgba[(19 * 64 + 19) * 4]!);
