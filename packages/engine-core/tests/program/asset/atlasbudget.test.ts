import assert from 'node:assert/strict';
import { compileAssetWorkspaceEntry } from '../../../src';
import { createChartDetailEmitter } from '../../../src/compiler/program/asset/texture/bleed';
import { hasChartOverlap } from '../../../src/compiler/program/asset/texture/overlap';
import { AUTO_ATLAS_GUTTER_PX } from '../../../src/textures/atlas/contract';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './fixture';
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
        name: 'at',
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
        (_, i) => ['accent' + (extraRoles - i), { kind: 'color', color: '#123456' }] as const,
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

// Edge wear only affects PBR roughness/AO, not RGB detail runs.
const curved = panel(count, 4, 16, 1);
assert.equal(compose([curved]).attempts, 4);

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
assert.deepEqual(first.roles[0], { kind: 'color', color: '#000000' });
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

// Atlas resolution limits and ribbon out-of-bounds/range/contract diagnostics.
{
  const max = height;
  const compileAtlas = (w: number, h: number) => {
    const dimensions = `(${w}px, ${h}px)`;
    const source = VALID_ASSET_SOURCE.replace('atlas = (16px, 8px);', `atlas = ${dimensions};`);
    return {
      source,
      dimensions,
      result: compileAssetWorkspaceEntry(validAssetWorkspace(source), {
        packageName: 'wolf',
        entryName: 'wolf',
      }),
    };
  };
  for (const [w, h] of [
    [max + 1, 8],
    [16, max + 1],
  ] as const) {
    const { source, dimensions, result } = compileAtlas(w, h);
    assert.ok(!result.ok);
    const diagnostic = result.diagnostics.find(
      ({ code }) => code === 'asset.texture.invalid-atlas',
    );
    assert.ok(diagnostic?.source, JSON.stringify(result.diagnostics));
    assert.equal(diagnostic.source.path, 'wolf/main.ashfox');
    assert.equal(diagnostic.source.start.offset, source.indexOf(dimensions) + 1);
  }
  for (const [w, h] of [
    [16, 8],
    [max, 8],
    [16, max],
  ] as const) {
    const { result } = compileAtlas(w, h);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    const [texture] = Object.values(result.model.textures);
    assert.ok(texture && texture.width === w && texture.height === h);
  }
  const compileRibbon = (width: number, origin: number | null, contractWidth = width) => {
    const source = VALID_ASSET_SOURCE.replaceAll(
      'chart body { layout = box',
      'chart ribbon { layout = flat',
    )
      .replace('size = (16px, 8px);', `size = (${contractWidth}px, 8px);`)
      .replace('atlas = (16px, 8px);', origin === null ? '' : `atlas = (${max}px, 8px);`)
      .replace('at = (0px, 0px);', origin === null ? '' : `at = (${origin}px, 0px);`)
      .replace('cube torso', 'plane auroraRibbon')
      .replace(
        'size = (4u, 4u, 4u);',
        `size = (${width}u, 8u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u);`,
      )
      .replace('skin.body', 'skin.ribbon');
    return compileAssetWorkspaceEntry(validAssetWorkspace(source), {
      packageName: 'wolf',
      entryName: 'wolf',
    });
  };
  const paddedWidth = max - 2 * Math.ceil(AUTO_ATLAS_GUTTER_PX / 2);
  for (const [width, origin] of [
    [max, 0],
    [paddedWidth, null],
  ] as const) {
    const result = compileRibbon(width, origin);
    assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
    assert.equal(Object.values(result.model.textures)[0]!.width, max);
  }
  for (const [result, code] of [
    [compileRibbon(max, 1), 'asset.texture.out-of-bounds'],
    [compileRibbon(paddedWidth + 1, null), 'asset.texture.out-of-bounds'],
    [compileRibbon(max + 1, 0, max), 'asset.value.out-of-range'],
    [compileRibbon(max, 0, max + 1), 'asset.texture.invalid-contract'],
  ] as const) {
    assert.ok(!result.ok && result.diagnostics.some((entry) => entry.code === code));
  }
}

// Chart overlap: reference parity, touching edges, containment, crossing and large disjoint layouts.
{
  type Rectangle = Parameters<typeof hasChartOverlap>[0][number];
  const box = (x: number, y: number, w = 1, h = 1): Rectangle => ({
    origin: [x, y],
    abiWidth: w,
    abiHeight: h,
  });
  const reference = (rects: readonly Rectangle[]): boolean =>
    rects.some((a, i) =>
      rects
        .slice(i + 1)
        .some(
          (b) =>
            a.origin[0] < b.origin[0] + b.abiWidth &&
            b.origin[0] < a.origin[0] + a.abiWidth &&
            a.origin[1] < b.origin[1] + b.abiHeight &&
            b.origin[1] < a.origin[1] + a.abiHeight,
        ),
    );
  for (const rects of [
    [],
    [box(0, 0)],
    [box(0, 0), box(1, 0)],
    [box(0, 0), box(0, 1)],
    [box(0, 0), box(1, 1)],
    [box(0, 0), box(0, 0)],
    [box(0, 0, 10, 10), box(2, 2)],
    [box(0, 2, 10, 1), box(2, 0, 1, 10)],
  ]) {
    assert.equal(hasChartOverlap(rects), reference(rects));
  }
  let seed = 42;
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let trial = 0; trial < 500; trial++) {
    const rects = Array.from({ length: 40 }, () =>
      box(random(200), random(200), random(8) + 1, random(8) + 1),
    );
    assert.equal(hasChartOverlap(rects), reference(rects));
    assert.equal(hasChartOverlap(rects.reverse()), reference(rects));
  }
  for (const rects of [
    Array.from({ length: 4000 }, (_, i) => box(i, 0)),
    Array.from({ length: 4000 }, (_, i) => box(0, i)),
    Array.from({ length: 4096 }, (_, i) => box(i % 64, Math.floor(i / 64))),
  ]) {
    assert.equal(hasChartOverlap(rects), false);
    assert.equal(hasChartOverlap([...rects, rects[rects.length - 1]!]), true);
  }
}
