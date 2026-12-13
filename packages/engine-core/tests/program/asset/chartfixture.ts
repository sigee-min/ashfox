import type {
  ProgramExpr,
  ProgramProperty,
  ProgramTextureChart,
  ProgramTextureDecl,
  ProgramTextureGrain,
  ProgramTexturePalette,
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
import type { AssetTextureUsage } from '../../../src/compiler/program/asset/texture/contract';

export const span = (offset = 1): SourceSpan =>
  Object.freeze({
    start: Object.freeze({ offset, line: 1, column: offset }),
    end: Object.freeze({ offset: offset + 1, line: 1, column: offset + 1 }),
  });

export const number = (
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

export const vector = (values: readonly ProgramExpr[]): ProgramExpr =>
  Object.freeze({
    kind: 'vector' as const,
    values: Object.freeze([...values]),
    span: span(),
  });

export const name = (value: string): ProgramExpr =>
  Object.freeze({ kind: 'name' as const, value, span: span() });

const color = (value: string): ProgramExpr =>
  Object.freeze({ kind: 'color' as const, value, span: span() });

export const property = (nameValue: string, value: ProgramExpr): ProgramProperty =>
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

export const chartAbi = (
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

export const texture = (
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

export const sourceAndContract = (
  width: number,
  height: number,
  source: ProgramTextureDecl,
  slots: Readonly<Record<string, AssetValue>> = {},
) => {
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

export const usage = (width: number, height: number): AssetTextureUsage =>
  Object.freeze({
    path: 'root.ashfox',
    chart: 'body',
    shape: Object.freeze({
      kind: 'flat',
      size: Object.freeze([width, height]) as readonly [number, number],
    }),
    span: span(),
  });
