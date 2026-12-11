import assert from 'node:assert/strict';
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
  export material m { ramp { mode = auto; base = #7a68c8; preset = gem; } }
  canvas = (64px, 64px);
  ${model === 'ui_9slice' ? 'profile = ui_9slice; slice = (16px, 16px, 16px, 16px);' : 'profile = item;'}
  ${shape ?? 'rect sample { x = 8px; y = 8px; width = 48px; height = 48px; radius = 9px;'}
    material = m;
    shade { ${model === undefined ? '' : `model = ${model};`} ${shade} }
  }
}`;

const render = (model: Model, shade: string): Uint8Array => {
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
  assert.throws(() => read(model, `${basic} ${axis}`), /\/shade\/axis: expected allowed key/);
  for (const form of ['bevel', 'cylinder']) {
    const axial = `form = ${form}; light = top_left; contrast = 2;`;
    assert.throws(() => read(model, axial), /\/shade: expected required key axis/);
    assert.throws(
      () => read(model, `${axial} axis = [(12px, 12px), (12px, 12px)];`),
      /\/shade\/axis: expected distinct points/,
    );
  }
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
assert.ok(layer?.op === 'shape');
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
