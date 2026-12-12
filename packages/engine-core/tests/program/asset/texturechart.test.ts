import assert from 'node:assert/strict';

import type {
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureStampDecl,
} from '../../../src/project/program/syntax/contract';
import type { SourceSpan } from '../../../src/project/source/contract';
import type { AssetValue } from '../../../src/compiler/program/asset/value/contract';
import type {
  AssetTextureIssue,
  AssetTextureUsage,
} from '../../../src/compiler/program/asset/texture/contract';
import { mount } from './parserfixture';
import { bindConflictingCharts, materializeAssetTexturePlan } from './texturefixture';
import { rasterizeCanonicalTexture } from '../../../src/textures/textureRecipe/raster';
import {
  chartAbi,
  number,
  property,
  sourceAndContract,
  span,
  texture,
  usage,
  vector,
} from './chartfixture';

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
