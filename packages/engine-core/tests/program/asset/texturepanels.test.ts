import assert from 'node:assert/strict';

import type {
  ProgramExpr,
  ProgramTextureChart,
  ProgramTextureGrain,
} from '../../../src/project/program/syntax/contract';
import type { SourceSpan } from '../../../src/project/source/contract';
import type { AssetTextureIssue } from '../../../src/compiler/program/asset/texture/contract';
import { composeTextureCharts } from '../../../src/compiler/program/asset/texture/compose';
import {
  createTextureExpressionContext,
  type TextureExpressionContext,
} from '../../../src/compiler/program/asset/texture/expressions';
import { prepareTexture } from '../../../src/compiler/program/asset/texture/prepare';
import { createTextureReporter } from '../../../src/compiler/program/asset/texture/report';
import { materializeAssetTexturePlan } from './texturefixture';
import {
  chartAbi,
  name,
  number,
  property,
  sourceAndContract,
  span,
  texture,
  usage,
  vector,
} from './chartfixture';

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
