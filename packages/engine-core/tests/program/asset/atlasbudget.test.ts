import assert from 'node:assert/strict';
import { createChartDetailEmitter } from '../../../src/compiler/program/asset/texture/bleed';
import { observe } from '../../audit/namecapture';
import {
  prepareCharts,
  type PreparedChart,
} from '../../../src/compiler/program/asset/texture/chart';
import { composeTextureCharts } from '../../../src/compiler/program/asset/texture/compose';
import { createTextureExpressionContext } from '../../../src/compiler/program/asset/texture/expressions';
import { DEFAULT_CHART_PBR } from '../../../src/compiler/program/asset/texture/pbr';
import type { PaletteRole } from '../../../src/compiler/program/asset/texture/palette';
import type { PreparedTexture } from '../../../src/compiler/program/asset/texture/prepare';
import * as raster from '../../../src/compiler/program/asset/texture/raster';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import {
  PRESERVE_RASTER_MAX_DETAILS as cap,
  TEXTURE_MAX_RESOLUTION as height,
} from '../../../src/textures/limits';

const span = {
  start: { offset: 0, line: 1, column: 1 },
  end: { offset: 1, line: 1, column: 2 },
};
const color = '#808080';
const body: PaletteRole = {
  kind: 'ramp',
  shadow: color,
  base: color,
  light: color,
  tones: [color, color, color, color, color],
};
const pixels = (value: number) =>
  ({
    kind: 'number',
    numerator: BigInt(value),
    denominator: 1n,
    text: String(value),
    unit: 'texel',
    rawUnit: 'px',
    span,
  }) as const;
const panel = (x: number, rows: number, width = 1, edgeWear = 0): PreparedChart => {
  const id = 'panel' + x;
  const report = createTextureReporter('skin.ashfox', span, (_path, _span, code) =>
    assert.fail(code),
  );
  const chart: PreparedChart['chart'] = {
    id,
    layout: 'flat',
    kind: 'chart',
    span,
    statements: [
      {
        kind: 'property',
        name: 'origin',
        value: { kind: 'vector', values: [pixels(x), pixels(0)], span },
        span,
      },
      { kind: 'property', name: 'fill', value: { kind: 'name', value: 'body', span }, span },
    ],
  };
  const layout = prepareCharts(
    { kind: 'texture', id: 'skin', statements: [chart], span },
    {
      symbol: { modulePath: report.path, name: 'Skin', kind: 'surface', key: 'Skin' },
      charts: { [id]: { id, layout: 'flat', width: null, height: null, coverage: 'opaque', span } },
      material: 'opaque',
      span,
    },
    null,
    1,
    [{ path: report.path, chart: id, shape: { kind: 'flat', size: [width, rows] }, span }],
    createTextureExpressionContext(report.path, span, report.issue),
    new Map([['body', body]]),
    { ...DEFAULT_CHART_PBR, edgeWear },
    report,
  );
  assert.ok(layout?.charts[0]);
  return layout.charts[0];
};

const compose = (charts: readonly PreparedChart[], extraRoles = 0) => {
  const diagnostics: string[] = [];
  const report = createTextureReporter('skin.ashfox', span, (_path, _span, code) =>
    diagnostics.push(code),
  );
  const context = createTextureExpressionContext(report.path, span, report.issue);
  const width = Math.max(64, charts.length);
  const prepared: PreparedTexture = {
    width,
    height,
    declaredAtlas: [width, height],
    autoPacked: false,
    density: 1,
    renderMode: 'default',
    background: color,
    backgroundAlpha: 255,
    stamps: new Map(),
    charts,
    palette: new Map<string, PaletteRole>([
      ...Array.from(
        { length: extraRoles },
        (_, i) => ['accent' + (extraRoles - i), { kind: 'accent', color: '#123456' }] as const,
      ),
      ['body', body],
    ]),
    grain: { kind: 'grain', algorithm: 'none', seed: null, span },
    tone: 'none',
    defaultPbr: DEFAULT_CHART_PBR,
  };
  let attempts = 0;
  const result = observe(
    raster,
    'createAtlasLayers',
    (create) => () => {
      const layers = create();
      return {
        ...layers,
        emitDetail(detail) {
          attempts++;
          return layers.emitDetail(detail);
        },
      };
    },
    () => composeTextureCharts(prepared, context, 'skin', report),
  );
  return { result, attempts, diagnostics };
};

const count = cap / height;
const panels = Array.from({ length: count }, (_, i) => panel(i, height));
const exact = compose(panels);
assert.deepEqual(exact.diagnostics, []);
assert.equal(exact.result?.details.length, cap);
assert.equal(exact.attempts, cap);

const assertOverflow = (charts: readonly PreparedChart[]) => {
  const untouched = {
    ...panel(63, 1),
    get chart(): never {
      throw new Error('painted after overflow');
    },
  };
  const { result, attempts, diagnostics } = compose([...charts, untouched]);
  assert.equal(result, null);
  assert.deepEqual(diagnostics, ['asset.texture-budget']);
  assert.equal(attempts, cap + 1);
};
assertOverflow([...panels, panel(count, height)]);

// Four raw rows would fit exactly. Edge wear splits them into more than four runs.
const curved = panel(count, 4, 16, 1);
assert.ok(compose([curved]).attempts > 4);
assertOverflow([...panels.slice(0, -1), panel(count - 1, height - 4), curved]);

const layers = raster.createAtlasLayers();
const mask = raster.maskFor('mask', [0, 0], 1, 1, '1');
for (let i = 0; i < cap; i++) assert.ok(layers.emitMask(mask));
assert.equal(layers.emitMask(mask), false);
assert.equal(layers.masks.length, cap);

const packed: PreparedChart = {
  ...panel(count + 1, 2, 2),
  autoPacked: true,
  origin: [count + 1, 1],
};
const bleed = compose([panels[0]!, packed]);
assert.equal(bleed.result?.details.length, height + 6);
assertOverflow([...panels.slice(0, -1), panel(count - 1, height - 2), packed]);
const covered = compose([{ ...packed, coverage: '1111' }]);
assert.equal(covered.result?.masks.length, 5);
assert.equal(covered.result?.details.length, 2);

// A checkerboard maximizes run count. Only the atlas owns the interior spans.
for (const size of [1, 64]) {
  const atlas = raster.createAtlasLayers();
  const chart: PreparedChart = { ...panel(1, size, size), origin: [1, 1], autoPacked: true };
  const writer = createChartDetailEmitter(chart, size + 2, size + 2, 255, 'tile', atlas.emitDetail);
  const pixel = (x: number, y: number) => ((x + y) % 2 ? '#ffffff' : '#000000');
  for (let i = 0; i < size * size; i++) {
    const x = 1 + (i % size);
    const y = 1 + Math.floor(i / size);
    const detail = {
      id: 'tile:paint:' + i,
      x,
      y,
      color: pixel(x, y),
      alpha: 255,
      width: 1,
      height: 1,
    };
    assert.ok(writer.emitDetail(detail));
    assert.equal(atlas.details[i], detail);
  }
  assert.equal(atlas.details.length, size * size);
  assert.ok(writer.emitGutter());
  assert.equal(atlas.details.length, size * size + 4 * size);
  let index = size * size;
  for (const side of ['top', 'bottom', 'left', 'right']) {
    const horizontal = side === 'top' || side === 'bottom';
    const edge = side === 'top' || side === 'left' ? 0 : size + 1;
    for (let i = 0; i < size; i++) {
      const x = horizontal ? i + 1 : edge;
      const y = horizontal ? edge : i + 1;
      const clamp = (v: number) => Math.max(1, Math.min(size, v));
      assert.deepEqual(atlas.details[index++], {
        id: 'tile:bleed:' + side + ':' + i,
        x: horizontal && i === 0 ? 0 : x,
        y,
        color: pixel(clamp(x), clamp(y)),
        alpha: 255,
        width: horizontal ? 1 + Number(i === 0) + Number(i === size - 1) : 1,
        height: 1,
      });
    }
  }
}

const grids: raster.PaintGrid[] = [];
const many = observe(
  raster,
  'gridDetails',
  (emit) =>
    (grid, ...args) => {
      grids.push(grid);
      return emit(grid, ...args);
    },
  () =>
    compose(
      Array.from({ length: 100 }, (_, i) => panel(i, 1)),
      99,
    ),
);
assert.deepEqual(many.diagnostics, []);
assert.equal(grids.length, 100);
const first = grids[0]!;
assert.equal(new Set(grids.map((grid) => grid.roleIds)).size, 1);
assert.equal(new Set(grids.map((grid) => grid.roles)).size, 1);
assert.deepEqual(first.roles[0], { kind: 'accent', color: '#000000' });
assert.equal(raster.roleId(first, 'accent1'), 1);
assert.equal(raster.roleId(first, 'accent10'), 2);
assert.equal(raster.roleId(first, 'body'), 100);
assert.equal(raster.roleId(first, 'missing'), null);
for (const key of ['values', 'tones', 'fixed', 'ao'] as const) {
  assert.equal(new Set(grids.map((grid) => grid[key].buffer)).size, grids.length);
}
assert.deepEqual(
  many.result?.details.map(({ x, y, width, height, color, alpha }) => [
    x,
    y,
    width,
    height,
    color,
    alpha,
  ]),
  Array.from({ length: 100 }, (_, i) => [i, 0, 1, 1, '#808080', 255]),
);
