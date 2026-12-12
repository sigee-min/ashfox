import assert from 'node:assert/strict';

import type {
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
  ProgramTextureStampDecl,
} from '../../../src/project/program/syntax/contract';
import type { SourceSpan } from '../../../src/project/source/contract';
import {
  assetExactNumber,
  assetNumberValue,
  type AssetValue,
} from '../../../src/compiler/program/asset/value/contract';
import type {
  AssetSymbolId,
  AssetTexelValue,
  AssetUnloweredTextureSource,
  TypedSurface,
  TypedSurfaceContract,
} from '../../../src/compiler/program/asset/contract';
import type {
  AssetTextureIssue,
  AssetTextureUsage,
} from '../../../src/compiler/program/asset/texture/contract';
import { composeTextureCharts } from '../../../src/compiler/program/asset/texture/compose';
import {
  createTextureExpressionContext,
  type TextureExpressionContext,
} from '../../../src/compiler/program/asset/texture/expressions';
import { prepareTexture } from '../../../src/compiler/program/asset/texture/prepare';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import { mount } from './parserfixture';
import { bindConflictingCharts, materializeAssetTexturePlan } from './texturefixture';
import { rasterizeCanonicalTexture } from '../../../src/textures/textureRecipe/raster';

const span = (offset = 1): SourceSpan =>
  Object.freeze({
    start: Object.freeze({ offset, line: 1, column: offset }),
    end: Object.freeze({ offset: offset + 1, line: 1, column: offset + 1 }),
  });

const number = (
  numerator: bigint,
  denominator = 1n,
  unit: 'plain' | 'texel' = 'plain',
): ProgramExpr =>
  Object.freeze({
    kind: 'number' as const,
    numerator,
    denominator,
    text: numerator.toString(),
    unit,
    rawUnit: unit === 'plain' ? '' : unit,
    span: span(),
  });

const vector = (values: readonly ProgramExpr[]): ProgramExpr =>
  Object.freeze({ kind: 'vector' as const, values: Object.freeze([...values]), span: span() });

const name = (value: string): ProgramExpr =>
  Object.freeze({ kind: 'name' as const, value, span: span() });

const color = (value: string): ProgramExpr =>
  Object.freeze({ kind: 'color' as const, value, span: span() });

const property = (nameValue: string, value: ProgramExpr): ProgramProperty =>
  Object.freeze({
    kind: 'property',
    name: nameValue,
    value,
    span: span(),
  });

const symbols = (): Readonly<{
  readonly surface: AssetSymbolId;
  readonly contract: AssetSymbolId;
}> => {
  const contract = Object.freeze({
    modulePath: 'root',
    name: 'skin-contract',
    kind: 'surface-contract',
    key: 'root:surface-contract:skin-contract',
  }) as AssetSymbolId;
  const surface = Object.freeze({
    modulePath: 'root',
    name: 'skin',
    kind: 'surface',
    key: 'root:surface:skin',
  }) as AssetSymbolId;
  return { surface, contract };
};

const chartAbi = (
  width: number,
  height: number,
  coverage: 'opaque' | 'binary' | 'optional' = 'optional',
) => ({
  id: 'body',
  layout: 'flat' as const,
  width: assetNumberValue(assetExactNumber(BigInt(width), 1n, 'texel')) as AssetTexelValue,
  height: assetNumberValue(assetExactNumber(BigInt(height), 1n, 'texel')) as AssetTexelValue,
  coverage,
  span: span(),
});

const texture = (
  width: number,
  height: number,
  seed: ProgramExpr | null = number(7n),
  algorithm: ProgramTextureGrain['algorithm'] = 'clustered',
): ProgramTextureDecl => {
  const palette: ProgramTexturePalette = Object.freeze({
    kind: 'palette',
    properties: Object.freeze([
      property('accent', color('#e43b44')),
      property('body', vector([color('#24151a'), color('#8f3f3f'), color('#e0a15a')])),
    ]),
    span: span(),
  });
  const chartStatements: ProgramTextureChart['statements'][number][] = [
    property('origin', vector([number(0n, 1n, 'texel'), number(0n, 1n, 'texel')])),
    property('fill', name('body')),
  ];

  const chart: ProgramTextureChart = Object.freeze({
    kind: 'chart',
    id: 'body',
    layout: 'flat',
    statements: Object.freeze(chartStatements),
    span: span(),
  });
  const grain: ProgramTextureGrain = Object.freeze({
    kind: 'grain',
    algorithm,
    seed: seed && property('seed', seed),
    span: span(),
  });
  return Object.freeze({
    kind: 'texture',
    id: 'skin',
    statements: Object.freeze([
      property(
        'atlas',
        vector([number(BigInt(width), 1n, 'texel'), number(BigInt(height), 1n, 'texel')]),
      ),
      property('background', name('accent')),
      property('background_alpha', number(255n)),
      palette,
      chart,
      grain,
    ]),
    span: span(),
  });
};

const sourceAndContract = (
  width: number,
  height: number,
  source: ProgramTextureDecl,
  slots: Readonly<Record<string, AssetValue>> = {},
) => {
  const { surface, contract } = symbols();
  const surfaceSource: AssetUnloweredTextureSource = Object.freeze({
    kind: 'unlowered-texture-source',
    payload: source,
    span: source.span,
  });
  const typedSurface: TypedSurface = Object.freeze({
    symbol: surface,
    contract,
    textureSource: surfaceSource,
    material: 'opaque',
    slots,
    span: source.span,
  });
  const typedContract: TypedSurfaceContract = Object.freeze({
    symbol: contract,
    atlas: Object.freeze({
      width: assetNumberValue(assetExactNumber(BigInt(width), 1n, 'texel')) as AssetTexelValue,
      height: assetNumberValue(assetExactNumber(BigInt(height), 1n, 'texel')) as AssetTexelValue,
      span: span(),
    }),
    charts: Object.freeze({ body: chartAbi(width, height) }),
    material: 'opaque',
    slots: Object.freeze({}),
    span: span(),
  });
  return { typedSurface, typedContract };
};

const usage = (width: number, height: number): AssetTextureUsage =>
  Object.freeze({
    path: 'root.ashfox',
    chart: 'body',
    shape: Object.freeze({
      kind: 'flat',
      size: Object.freeze([width, height]) as readonly [number, number],
    }),
    span: span(),
  });

const boxUsage = (x: number, y: number, z: number): AssetTextureUsage =>
  Object.freeze({
    path: 'root.ashfox',
    chart: 'body',
    shape: Object.freeze({
      kind: 'box',
      size: Object.freeze([x, y, z]) as readonly [number, number, number],
    }),
    span: span(),
  });

const build = (
  source: ProgramTextureDecl,
  width: number,
  height: number,
  slots: Readonly<Record<string, AssetValue>> = {},
) => {
  const { typedSurface, typedContract } = sourceAndContract(width, height, source, slots);
  const diagnostics: Array<{ readonly code: string; readonly span: SourceSpan }> = [];
  const issue: AssetTextureIssue = (_path, owner, code) => diagnostics.push({ code, span: owner });
  const plan = materializeAssetTexturePlan(
    typedSurface,
    typedContract,
    [usage(width, height)],
    'root.ashfox',
    issue,
  );
  return { plan, diagnostics };
};

{
  const base = texture(8, 4);
  const chart = base.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const stamp: ProgramTextureStampDecl = Object.freeze({
    kind: 'stamp-decl',
    id: 'mark',
    source: {
      kind: 'inline',
      width: 1,
      height: 1,
      layers: [
        {
          primitive: {
            id: 'accent',
            shape: { kind: 'rect', x: 0, y: 0, width: 1, height: 1 },
            count: 1,
            step: [0, 0],
            mirror: 'none',
            mode: 'add',
          },
          fill: { kind: 'name', value: 'accent', span: span() },
        },
      ],
    } as const,
    span: span(),
  });
  const boxChart: ProgramTextureChart = Object.freeze({
    ...chart,
    layout: 'box',
    statements: Object.freeze([
      ...chart.statements,
      Object.freeze({
        kind: 'face' as const,
        direction: 'north' as const,
        statements: Object.freeze([
          Object.freeze({
            kind: 'stamp' as const,
            id: 'mark',
            properties: Object.freeze([
              property('at', vector([number(0n, 1n, 'texel'), number(0n, 1n, 'texel')])),
            ]),
            span: span(),
          }),
        ]),
        span: span(),
      }),
    ]),
  });
  const source: ProgramTextureDecl = Object.freeze({
    ...base,
    statements: Object.freeze([
      ...base.statements.filter((entry) => entry !== chart),
      stamp,
      boxChart,
    ]),
  });
  const pair = sourceAndContract(8, 4, source);
  const abi = chartAbi(8, 4);
  pair.typedContract = Object.freeze({
    ...pair.typedContract,
    charts: Object.freeze({ body: Object.freeze({ ...abi, layout: 'box' as const }) }),
  });
  const diagnostics: string[] = [];
  const plan = materializeAssetTexturePlan(
    pair.typedSurface,
    pair.typedContract,
    [boxUsage(2, 2, 2)],
    'root.ashfox',
    (_path, _span, code) => diagnostics.push(code),
  );
  assert.ok(plan);
  const rasterSpec = plan.texture.raster!;
  const pixels = rasterizeCanonicalTexture(plan.texture.width, plan.texture.height, {
    background: rasterSpec.background,
    backgroundAlpha: rasterSpec.backgroundAlpha,
    canvasDetails: rasterSpec.canvasDetails,
    alphaMasks: rasterSpec.alphaMasks ?? [],
  });
  const northPixel = (2 * 8 + 2) * 4;
  assert.deepEqual(
    [pixels.rgba.at(northPixel), pixels.rgba.at(northPixel + 1), pixels.rgba.at(northPixel + 2)],
    [228, 59, 68],
  );
  assert.deepEqual(diagnostics, []);
}

// Grouping preserves duplicate declaration and usage diagnostics, including spans.
{
  const source = texture(1, 1);
  const chart = source.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const duplicate = { ...chart, span: span(73) };
  const duplicated = build({ ...source, statements: [...source.statements, duplicate] }, 1, 1);
  assert.equal(duplicated.plan, null);
  assert.deepEqual(duplicated.diagnostics, [
    { code: 'asset.texture.chart-count', span: duplicate.span },
  ]);
  const missing = build(
    { ...source, statements: source.statements.filter((entry) => entry !== chart) },
    1,
    1,
  );
  assert.equal(missing.plan, null);
  assert.deepEqual(missing.diagnostics, [{ code: 'asset.texture.chart-count', span: source.span }]);
  const { typedSurface, typedContract } = sourceAndContract(1, 1, source);
  const first = usage(1, 1);
  const conflict = { ...usage(2, 1), span: span(70) };
  const later = { ...usage(3, 1), span: span(90) };
  const matching = { ...first, span: span(45) };
  for (const usages of [[], [first, conflict, later], [first, matching, conflict]]) {
    const diagnostics: { code: string; span: SourceSpan }[] = [];
    const result = materializeAssetTexturePlan(
      typedSurface,
      typedContract,
      usages,
      'root.ashfox',
      (_path, owner, code) => diagnostics.push({ code, span: owner }),
    );
    assert.equal(result, null);
    assert.deepEqual(diagnostics, [
      usages.length
        ? { code: 'asset.texture.usage-mismatch', span: conflict.span }
        : { code: 'asset.texture.unused-chart', span: chart.span },
    ]);
  }
}

{
  const result = bindConflictingCharts();
  assert.ok(!result.ok);
  const mismatch = result.diagnostics.find((d) => d.code === 'asset.texture.usage-mismatch');
  assert.ok(mismatch, JSON.stringify(result.diagnostics));
  assert.equal(mismatch.path, 'dragon/mount.ashfox');
  assert.equal(mismatch.span.start.offset, mount.indexOf('size ='));
}

const flatPanels = (
  count: number,
  size: number,
  seed?: ProgramExpr | null,
  algorithm?: ProgramTextureGrain['algorithm'],
) => {
  const source = texture(count * size, size, seed, algorithm);
  const declarations: ProgramTextureChart[] = Array.from({ length: count }, (_, i) => ({
    kind: 'chart',
    id: `chart_${i}`,
    layout: 'flat',
    span: span(i + 1),
    statements: [
      property('origin', vector([number(BigInt(i * size), 1n, 'texel'), number(0n, 1n, 'texel')])),
      property('fill', name('body')),
    ],
  }));
  const payload = {
    ...source,
    statements: [...source.statements.filter((entry) => entry.kind !== 'chart'), ...declarations],
  };
  const { typedSurface, typedContract } = sourceAndContract(count * size, size, payload);
  const contract = {
    ...typedContract,
    charts: Object.fromEntries(declarations.map(({ id }) => [id, { ...chartAbi(size, size), id }])),
  };
  return { payload, typedSurface, contract, declarations };
};

{
  const count = 100;
  const { payload, typedSurface, contract, declarations } = flatPanels(count, 1);
  let reads = 0;
  const usages = declarations.map((chart) => ({
    ...usage(1, 1),
    get chart() {
      reads++;
      return chart.id;
    },
  }));
  const issues: string[] = [];
  const result = materializeAssetTexturePlan(
    typedSurface,
    contract,
    usages,
    'root.ashfox',
    (_path, _span, code) => issues.push(code),
  );
  assert.deepEqual(issues, []);
  assert.ok(result);
  assert.equal(Object.keys(result.charts).length, count);
  assert.ok(reads < count * 10, `Expected linear chart lookup reads, got ${reads}`);
  const overlapping = {
    ...payload,
    statements: payload.statements.map((entry) =>
      entry.kind === 'chart' && ['chart_97', 'chart_98', 'chart_99'].includes(entry.id)
        ? {
            ...entry,
            statements: [
              property('origin', vector([number(0n, 1n, 'texel'), number(0n, 1n, 'texel')])),
              property('fill', name('body')),
            ],
          }
        : entry,
    ),
  };
  const overlapIssues: { code: string; offset: number }[] = [];
  const rejected = materializeAssetTexturePlan(
    sourceAndContract(count, 1, overlapping).typedSurface,
    contract,
    usages,
    'root.ashfox',
    (_path, owner, code) => overlapIssues.push({ code, offset: owner.start.offset }),
  );
  assert.equal(rejected, null);
  assert.deepEqual(
    overlapIssues,
    [98, 99, 100, 99, 100, 100].map((offset) => ({ code: 'asset.texture.overlap', offset })),
  );
}

// Resolve the texture-wide expression once, but keep chart-specific noise domains.
const composeSeed = (
  seed: ProgramExpr | null,
  algorithm: ProgramTextureGrain['algorithm'] = 'clustered',
) => {
  const { payload, contract, declarations } = flatPanels(4, 16, seed, algorithm);
  const diagnostics: { code: string; span: SourceSpan }[] = [];
  const issue: AssetTextureIssue = (_path, span, code) => diagnostics.push({ span, code });
  const report = createTextureReporter('root.ashfox', payload.span, issue);
  const context = createTextureExpressionContext(report.path, report.owner, issue);
  let evaluations = 0;
  const counted: TextureExpressionContext = {
    ...context,
    evaluate: (expr, type) => {
      if (expr === seed) evaluations++;
      return context.evaluate(expr, type);
    },
  };
  const usages = declarations.map(({ id }) => ({ ...usage(16, 16), chart: id }));
  const prepared = prepareTexture(payload, counted, contract, usages, report);
  assert.ok(prepared, JSON.stringify(diagnostics));
  const result = composeTextureCharts(prepared, counted, 'skin', report);
  assert.equal(evaluations, seed ? 1 : 0);
  return { result, diagnostics };
};

{
  const computed = composeSeed({
    kind: 'binary',
    operator: '+',
    left: number(12n),
    right: number(5n),
    span: span(51),
  });
  assert.deepEqual(computed.diagnostics, []);
  assert.ok(computed.result);
  assert.deepEqual(computed, composeSeed(number(17n)));
  const { details } = computed.result;
  assert.notDeepEqual(details, composeSeed(number(18n)).result?.details);
  const panel = (index: number) =>
    details
      .filter((d) => Math.floor(d.x / 16) === index)
      .map((d) => [d.x % 16, d.y, d.width, d.color]);
  assert.notDeepEqual(panel(0), panel(1));
  assert.deepEqual(composeSeed(null), composeSeed(number(0n)));
  assert.ok(composeSeed(number(0xffffffffn), 'none').result);
  for (const bad of [-1n, 0x100000000n]) {
    const seed = { ...number(bad), span: span(57) };
    const invalid = composeSeed(seed, 'none');
    assert.equal(invalid.result, null);
    assert.deepEqual(invalid.diagnostics, [
      { code: 'asset.texture.invalid-grain', span: seed.span },
    ]);
  }
}
