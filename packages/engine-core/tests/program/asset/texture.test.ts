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
import { materializeAssetTexturePlan } from './texturefixture';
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
  seed = 7n,
  mask: 'hole' | 'rows' | 'outside' | null = null,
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
  if (mask !== null) {
    const rect = (
      id: string,
      x: number,
      y: number,
      width: number,
      height: number,
      mode: 'add' | 'subtract' = 'add',
    ) => ({
      id,
      shape: { kind: 'rect' as const, x, y, width, height },
      mode,
      mirror: 'none' as const,
      count: 1,
      step: [0, 0] as const,
    });
    const shapes =
      mask === 'hole'
        ? [rect('base', 0, 0, 4, 4), rect('hole', 1, 1, 1, 1, 'subtract')]
        : mask === 'rows'
          ? [rect('top', 0, 0, 4, 1), rect('bottom', 0, 2, 4, 1)]
          : [rect('outside', 4, 4, 1, 1)];
    chartStatements.push({ kind: 'mask', source: { kind: 'inline', shapes }, span: span() });
  }
  const chart: ProgramTextureChart = Object.freeze({
    kind: 'chart',
    id: 'body',
    layout: 'flat',
    statements: Object.freeze(chartStatements),
    span: span(),
  });
  const grain: ProgramTextureGrain = Object.freeze({
    kind: 'grain',
    algorithm: 'clustered',
    seed: property('seed', number(seed)),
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

const sourceAndContract = (width: number, height: number, source: ProgramTextureDecl) => {
  const { surface, contract } = symbols();
  const surfaceSource: AssetUnloweredTextureSource = Object.freeze({
    kind: 'unlowered-texture-source',
    stylePath: () => undefined,
    payload: source,
    span: source.span,
  });
  const typedSurface: TypedSurface = Object.freeze({
    symbol: surface,
    contract,
    textureSource: surfaceSource,
    material: 'opaque',
    span: source.span,
  });
  const typedContract: TypedSurfaceContract = Object.freeze({
    symbol: contract,
    charts: Object.freeze({ body: chartAbi(width, height) }),
    material: 'opaque',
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

const build = (source: ProgramTextureDecl, width: number, height: number) => {
  const { typedSurface, typedContract } = sourceAndContract(width, height, source);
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

// Protection preserves local color but never overrides authoritative binary coverage.
{
  const base = texture(4, 4, 7n, 'hole');
  const chart = base.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const stamp: ProgramTextureStampDecl = {
    kind: 'stamp-decl',
    id: 'eye',
    source: {
      kind: 'inline',
      width: 2,
      height: 2,
      layers: [
        {
          primitive: {
            id: 'accent',
            shape: { kind: 'rect', x: 0, y: 0, width: 2, height: 2 },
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
  };
  const marked: ProgramTextureDecl = {
    ...base,
    statements: [
      ...base.statements.filter((entry) => entry !== chart),
      stamp,
      {
        ...chart,
        statements: [
          ...chart.statements,
          {
            kind: 'stamp',
            id: 'eye',
            properties: [
              property('anchor', name('center')),
              property('offset', vector([number(0n, 1n, 'texel'), number(0n, 1n, 'texel')])),
              property('protect', number(1n, 1n, 'texel')),
            ],
            span: span(),
          },
        ],
      },
    ],
  };
  const result = build(marked, 4, 4);
  assert.ok(result.plan, JSON.stringify(result.diagnostics));
  const raster = result.plan.texture.raster!;
  const image = rasterizeCanonicalTexture(4, 4, {
    background: raster.background,
    backgroundAlpha: raster.backgroundAlpha,
    canvasDetails: raster.canvasDetails,
    alphaMasks: raster.alphaMasks ?? [],
  });
  assert.equal(
    image.rgba.at(5 * 4 + 3),
    0,
    'coverage removes even a protected painted stamp pixel',
  );
  assert.equal(image.rgba.at(6 * 4 + 3), 255, 'other stamp pixels stay opaque');
  assert.equal(image.rgba.at(0), 143, 'protected margin retains original fill red channel');
}

{
  const source = texture(16, 16);
  const first = build(source, 16, 16).plan;
  const second = build(source, 16, 16).plan;
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.texture.source.contentHash, second.texture.source.contentHash);
  assert.equal(first.texture.source.byteLength, second.texture.source.byteLength);
  assert.deepEqual(first.texture.raster, second.texture.raster);
  assert.ok(Object.isFrozen(first));
  assert.ok(Object.isFrozen(first.texture));
  assert.ok(Object.isFrozen(first.charts));

  const palette = source.statements.find(
    (entry): entry is ProgramTexturePalette => entry.kind === 'palette',
  )!;
  const reordered = Object.freeze({
    ...source,
    statements: Object.freeze(
      source.statements.map((entry) =>
        entry === palette
          ? Object.freeze({
              ...palette,
              properties: Object.freeze([...palette.properties].reverse()),
            })
          : entry,
      ),
    ),
  });
  const reorderedPlan = build(reordered, 16, 16).plan;
  assert.ok(reorderedPlan);
  assert.equal(first.texture.source.contentHash, reorderedPlan.texture.source.contentHash);
}

{
  const stamp: ProgramTextureStampDecl = Object.freeze({
    kind: 'stamp-decl',
    id: 'eye',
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
  const base = texture(16, 16, 7n);
  const chart = base.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const grain = base.statements.find(
    (entry): entry is ProgramTextureGrain => entry.kind === 'grain',
  )!;
  const stamped: ProgramTextureDecl = Object.freeze({
    ...base,
    statements: Object.freeze([
      ...base.statements.filter((entry) => entry !== chart && entry !== grain),
      stamp,
      Object.freeze({
        ...chart,
        statements: Object.freeze([
          ...chart.statements,
          Object.freeze({
            kind: 'stamp' as const,
            id: 'eye',
            properties: Object.freeze([
              property('at', vector([number(1n, 1n, 'texel'), number(1n, 1n, 'texel')])),
            ]),
            span: span(),
          }),
        ]),
      }),
      grain,
    ]),
  });
  const altered = build(texture(16, 16, 19n), 16, 16).plan;
  const fixed = build(stamped, 16, 16).plan;
  assert.ok(altered && fixed);
  assert.notEqual(altered.texture.source.contentHash, fixed.texture.source.contentHash);
  const fixedRaster = fixed.texture.raster!;
  const fixedPixels = rasterizeCanonicalTexture(fixed.texture.width, fixed.texture.height, {
    background: fixedRaster.background,
    backgroundAlpha: fixedRaster.backgroundAlpha,
    canvasDetails: fixedRaster.canvasDetails,
    alphaMasks: fixedRaster.alphaMasks ?? [],
  });
  const eye = (1 * 16 + 1) * 4;
  assert.deepEqual(
    [fixedPixels.rgba.at(eye), fixedPixels.rgba.at(eye + 1), fixedPixels.rgba.at(eye + 2)],
    [228, 59, 68],
  );
}

{
  const source = texture(4, 4, 7n, 'rows');
  const result = build(source, 4, 4);
  assert.ok(result.plan);
  const raster = result.plan.texture.raster;
  assert.ok(raster);
  assert.equal(raster.alphaMasks?.length, 1);
  assert.equal(raster.alphaMasks?.[0]?.bits, '1111000011110000');
  const invalid = build(texture(4, 4, 7n, 'outside'), 4, 4);
  assert.equal(invalid.plan, null);
  assert.ok(invalid.diagnostics.some((entry) => entry.code === 'asset.texture.invalid-mask'));
}

{
  const invalidOrigin = texture(4, 4);
  const chart = invalidOrigin.statements.find(
    (entry): entry is ProgramTextureChart => entry.kind === 'chart',
  )!;
  const malformed: ProgramTextureDecl = Object.freeze({
    ...invalidOrigin,
    statements: Object.freeze(
      invalidOrigin.statements.map((entry) =>
        entry === chart
          ? Object.freeze({
              ...chart,
              statements: Object.freeze(
                chart.statements.map((child) =>
                  child.kind === 'property' && child.name === 'origin'
                    ? property('origin', vector([number(4n, 1n, 'texel'), number(4n, 1n, 'texel')]))
                    : child,
                ),
              ),
            })
          : entry,
      ),
    ),
  });
  const result = build(malformed, 4, 4);
  assert.equal(result.plan, null);
  assert.ok(result.diagnostics.some((entry) => entry.code === 'asset.texture.out-of-bounds'));
}

{
  const result = build(texture(4097, 4), 4097, 4);
  assert.equal(result.plan, null);
  assert.ok(
    result.diagnostics.some(
      (entry) =>
        entry.code === 'asset.texture.invalid-usage' ||
        entry.code === 'asset.texture.invalid-contract',
    ),
  );
}
