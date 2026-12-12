import assert from 'node:assert/strict';
import { observe } from '../../audit/namecapture';
import type { PreparedChart } from '../../../src/compiler/program/asset/texture/chart';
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
const panel = (x: number, rows: number, width = 1, edgeWear = 0): PreparedChart => ({
  chart: {
    id: 'panel' + x,
    layout: 'flat',
    kind: 'chart',
    span,
    statements: [
      {
        kind: 'property',
        name: 'fill',
        value: { kind: 'name', value: 'body', span },
        span,
      },
    ],
  },
  origin: [x, 0],
  abiWidth: width,
  abiHeight: rows,
  autoPacked: false,
  coverage: null,
  regions: [{ x: 0, y: 0, width, height: rows, pointAt: (u, v) => [u, v, 0] }],
  pbr: { ...DEFAULT_CHART_PBR, edgeWear },
});

const compose = (charts: readonly PreparedChart[], extraRoles = 0) => {
  const diagnostics: string[] = [];
  const report = createTextureReporter('skin.ashfox', span, (_path, _span, code) =>
    diagnostics.push(code),
  );
  const context = createTextureExpressionContext(report.path, span, report.issue);
  const color = '#808080';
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
      [
        'body',
        {
          kind: 'ramp',
          shadow: color,
          base: color,
          light: color,
          tones: [color, color, color, color, color],
        },
      ],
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
