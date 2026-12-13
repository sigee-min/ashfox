import type { ChartResolver } from './styles';
import type { ProgramTextureStampDecl } from '../../../project/program/syntax/contract';
import { freeze } from '../../../immutable';
import type {
  AssetSurfaceContractDecl,
  AssetSurfaceDecl,
} from '../../../project/program/asset/contract';
import { nullRecord } from './diagnostics';
import {
  type AssetTexelValue,
  type AssetUnloweredTextureSource,
  type TypedChartAbi,
  type TypedSurface,
  type TypedSurfaceContract,
} from './contract';
import type { AssemblyContext, AssemblyEntry, AssemblyState } from './assembly';
import { compileAndEvaluateHirExpression } from './hirValues';
import { validateConcreteSurfaceCharts } from './surface';

const texel = (
  expression: Parameters<typeof compileAndEvaluateHirExpression>[0] | null,
  path: string,
  owner: Parameters<AssemblyContext['issue']>[1],
  issue: AssemblyContext['issue'],
): AssetTexelValue | null => {
  if (expression === null) {
    issue(path, owner, 'asset.missing-size', 'An explicit integral texel size is required.');
    return null;
  }
  const value = compileAndEvaluateHirExpression(
    expression,
    'texel',
    new Map(),
    new Map(),
    path,
    issue,
  );
  if (
    value?.kind !== 'number' ||
    value.type !== 'texel' ||
    value.value.denominator !== 1n ||
    value.value.numerator <= 0n
  ) {
    issue(
      path,
      expression.span,
      'asset.invalid-size',
      'Atlas and chart dimensions require positive integral texel values.',
    );
    return null;
  }
  return value as AssetTexelValue;
};

const optionalChartSizes = (
  chart: AssetSurfaceContractDecl['charts'][number],
  path: string,
  issue: AssemblyContext['issue'],
): Readonly<{
  readonly width: AssetTexelValue | null;
  readonly height: AssetTexelValue | null;
}> | null => {
  if (chart.width === null && chart.height === null) return { width: null, height: null };
  if (chart.width === null || chart.height === null) {
    issue(
      path,
      chart.span,
      'asset.invalid-size',
      'Chart width and height must either both be declared or both be omitted for auto-inference.',
    );
    return null;
  }
  const width = texel(chart.width, path, chart.span, issue);
  const height = texel(chart.height, path, chart.span, issue);
  return width !== null && height !== null ? { width, height } : null;
};

const buildSurfaceContractCharts = (
  context: AssemblyContext,
  state: AssemblyState,
  declaration: AssetSurfaceContractDecl,
): Readonly<Record<string, TypedChartAbi>> => {
  const charts = nullRecord<TypedChartAbi>();
  for (const chart of declaration.charts) {
    if (charts[chart.id] !== undefined) {
      context.issue(
        state.path,
        chart.span,
        'asset.duplicate-chart',
        `Surface chart "${chart.id}" is declared more than once.`,
      );
    }
    const sizes = optionalChartSizes(chart, state.path, context.issue);
    if (sizes !== null) {
      charts[chart.id] = freeze({
        id: chart.id,
        layout: chart.layout,
        width: sizes.width,
        height: sizes.height,
        coverage: chart.coverage,
        span: chart.span,
      });
    }
  }
  return freeze(charts);
};

const inferredContract = (
  surface: AssetSurfaceDecl,
  texture: AssetUnloweredTextureSource | null,
): AssetSurfaceContractDecl => ({
  ...surface,
  kind: 'surface-contract',
  charts: (texture?.payload.statements ?? [])
    .filter((s) => s.kind === 'chart')
    .map((chart) => ({
      kind: 'chart-abi',
      id: chart.id,
      layout: chart.layout,
      width: null,
      height: null,
      coverage: chart.statements.some((s) => s.kind === 'mask') ? 'binary' : 'opaque',
      span: chart.span,
    })),
});

export const buildSurfaceContract = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  declaration: AssetSurfaceContractDecl,
): TypedSurfaceContract | null => {
  if (declaration.material === null) {
    context.issue(
      state.path,
      declaration.span,
      'asset.missing-material',
      'Surface contracts require an explicit material.',
    );
  }
  const charts = buildSurfaceContractCharts(context, state, declaration);
  if (declaration.material === null) return null;
  return freeze({
    symbol: entry.symbol,
    charts,
    material: declaration.material,
    span: declaration.span,
  });
};

const mapChanged = <T>(entries: readonly T[], resolve: (entry: T) => T): readonly T[] => {
  let changed: T[] | undefined;
  for (let i = 0; i < entries.length; i++) {
    const original = entries[i]!;
    const resolved = resolve(original);
    if (original === resolved) continue;
    changed ??= entries.slice();
    changed[i] = resolved;
  }
  return changed ? freeze(changed) : entries;
};

const resolveStamp = (
  stamp: ProgramTextureStampDecl,
  context: AssemblyContext,
  state: AssemblyState,
): ProgramTextureStampDecl => {
  if (stamp.source.kind === 'inline') return stamp;
  const { target, args } = stamp.source;
  const template = context.resolve(state, target, 'stamp')?.declaration;
  if (template?.kind !== 'stamp') return stamp;
  if (args.length !== template.parameters.length) {
    context.issue(
      state.path,
      stamp.span,
      'asset.stamp-arity',
      'Expected ' + template.parameters.length + ' stamp color arguments.',
    );
    return stamp;
  }
  const roles = new Map(template.parameters.map((key, i) => [key, args[i]!]));
  const layers = template.body.layers.map((layer) =>
    freeze({
      ...layer,
      fill: roles.get(layer.fill.value) ?? freeze({ ...layer.fill, span: target.span }),
    }),
  );
  return freeze({ ...stamp, source: freeze({ ...template.body, layers: freeze(layers) }) });
};

const resolveTextureResources = (
  texture: NonNullable<AssetSurfaceDecl['texture']>,
  context: AssemblyContext,
  state: AssemblyState,
  resolveChart: ChartResolver,
): AssetUnloweredTextureSource['payload'] => {
  const statements = texture.statements.map((item) => {
    if (item.kind === 'stamp-decl') return resolveStamp(item, context, state);
    if (item.kind !== 'chart') return item;
    const chart = resolveChart(state, item);
    const children = mapChanged(chart.statements, (stmt) => {
      if (stmt.kind !== 'mask' || stmt.source.kind === 'inline') return stmt;
      const decl = context.resolve(state, stmt.source, 'mask')?.declaration;
      if (decl?.kind !== 'mask') return stmt;
      return freeze({ ...stmt, source: freeze({ kind: 'inline' as const, shapes: decl.shapes }) });
    });
    return children === chart.statements ? chart : freeze({ ...chart, statements: children });
  });
  return freeze({ ...texture, statements: freeze(statements) });
};

export const buildSurface = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  contracts: Record<string, TypedSurfaceContract>,
  resolveChart: ChartResolver,
): TypedSurface | null => {
  const declaration = entry.declaration as AssetSurfaceDecl;
  const contractEntry =
    declaration.contract === null
      ? entry
      : context.resolve(state, declaration.contract, 'surface-contract');
  if (!contractEntry) return null;
  const textureSource: AssetUnloweredTextureSource | null =
    declaration.texture === null
      ? null
      : freeze({
          kind: 'unlowered-texture-source',
          payload: resolveTextureResources(declaration.texture, context, state, resolveChart),
          span: declaration.texture.span,
        });
  const contract =
    declaration.contract === null
      ? buildSurfaceContract(context, state, entry, inferredContract(declaration, textureSource))
      : contracts[contractEntry.symbol.key];
  if (!contract) return null;
  if (declaration.contract === null) contracts[entry.symbol.key] = contract;
  if (declaration.material === null || declaration.material !== contract.material) {
    context.issue(
      state.path,
      declaration.span,
      'asset.material-mismatch',
      'A concrete surface must explicitly use its contract material.',
    );
  }
  validateConcreteSurfaceCharts(
    textureSource,
    contract,
    state.path,
    declaration.span,
    context.issue,
  );
  return freeze({
    symbol: entry.symbol,
    contract: contract.symbol,
    textureSource,
    material: declaration.material ?? contract.material,
    ...(declaration.materialProperties !== undefined
      ? { materialProperties: declaration.materialProperties }
      : {}),
    span: declaration.span,
  });
};
