import { freeze } from '../../../immutable';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  type AssetBudgetDimension,
  type AssetBudgetLedger,
  type AssetSymbolId,
  type InstantiatedComponentInstance,
  type InstantiatedExpressionVariant,
  type InstantiatedGeometryNode,
  type InstantiatedGeometryProperty,
  type InstantiatedGeometrySurface,
  type TypedAssetHir,
  type TypedGeometryBlock,
  type TypedGeometryStatement,
} from './ir';
import {
  assetExactNumber,
  assetNumberValue,
  AssetValueNumericLimitError,
  assetVectorValue,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './value';
import { evaluateAssetExpression } from './valueEval';

// ── Budget ledger & instantiation session ────────────────────────────────────────────────────

export const INSTANTIATION_LIMITS: Readonly<Record<AssetBudgetDimension, number>> = freeze({
  instances: 1024,
  bones: 4096,
  nodes: 16384,
  faces: 65536,
  motionKeys: 65536,
  diagnostics: ASSET_BUDGET.diagnostics,
});

export class InstantiationLedger {
  private readonly values = new Map<AssetBudgetDimension, number>();
  constructor(
    private readonly issue: (path: string, span: SourceSpan, code: string, message: string) => void,
  ) {}
  use(dimension: AssetBudgetDimension, path: string, span: SourceSpan, amount = 1): void {
    const used = this.values.get(dimension) ?? 0;
    if (amount > INSTANTIATION_LIMITS[dimension] - used) {
      this.issue(
        path,
        span,
        'asset.instantiation-limit',
        `Asset instantiation exceeds the ${dimension} budget.`,
      );
      throw new AssetBudgetAbort();
    }
    this.values.set(dimension, used + amount);
  }
  note(dimension: AssetBudgetDimension): void {
    this.values.set(dimension, (this.values.get(dimension) ?? 0) + 1);
  }
  snapshot(): AssetBudgetLedger {
    const used = Object.create(null) as Record<AssetBudgetDimension, number>;
    for (const key of Object.keys(INSTANTIATION_LIMITS) as AssetBudgetDimension[]) {
      used[key] = this.values.get(key) ?? 0;
    }
    return freeze({ limits: INSTANTIATION_LIMITS, used: freeze(used) });
  }
}

export interface ComponentBindingIndex {
  readonly placementAuthority: InstantiatedComponentInstance['placementAuthority'];
  readonly contractByPort: ReadonlyMap<string, AssetSymbolId>;
  readonly semanticByBone: ReadonlyMap<string, string>;
  readonly endpointByPort: ReadonlyMap<string, number>;
}

export interface InstantiationSession {
  readonly componentBindings: Map<string, ComponentBindingIndex>;
  readonly hir: TypedAssetHir;
  readonly diagnostics: AssetDiagnostic[];
  readonly ledger: InstantiationLedger;
  readonly nodeIds: Set<string>;
  readonly pathFor: (symbol: AssetSymbolId) => string;
  readonly issue: (path: string, span: SourceSpan, code: string, message: string) => void;
}

// ── Geometry instantiation & mirror_x expansion ──────────────────────────────────────────────

const BOX_KINDS = new Set<InstantiatedGeometryNode['kind']>(['cube', 'taper', 'wedge']);

export interface GeometryWalkContext {
  readonly session: InstantiationSession;
  readonly path: string;
  readonly instanceId: string;
  readonly environment: ReadonlyMap<string, AssetValue>;
  readonly surfaceBindings: Readonly<Record<string, AssetSymbolId>>;
  readonly jointBindings: ReadonlyMap<string, string>;
}

const negNum = (entry: AssetNumberValue): AssetNumberValue =>
  assetNumberValue(
    assetExactNumber(-entry.value.numerator, entry.value.denominator, entry.value.unit),
  );

const negMask = (
  vec: AssetVectorValue,
  mask: readonly [boolean, boolean, boolean],
): AssetVectorValue =>
  assetVectorValue(
    vec.values.map((v, i) => (mask[i] ? negNum(v) : v)),
    vec.type,
  );

const mirrorSpanX = (origin: AssetVectorValue, span: AssetNumberValue): AssetVectorValue => {
  if (origin.values.length !== 3) return negMask(origin, [true, false, false]);
  const ox = origin.values[0]!.value;
  const sx = span.value;
  const mx = assetNumberValue(
    assetExactNumber(
      -(ox.numerator * sx.denominator + sx.numerator * ox.denominator),
      ox.denominator * sx.denominator,
      ox.unit,
    ),
  );
  return assetVectorValue([mx, origin.values[1]!, origin.values[2]!], origin.type);
};

const addScaled = (
  v: AssetNumberValue,
  f: AssetNumberValue,
  s: AssetNumberValue,
): AssetNumberValue =>
  assetNumberValue(
    assetExactNumber(
      v.value.numerator * f.value.denominator * s.value.denominator +
        f.value.numerator * s.value.numerator * v.value.denominator,
      v.value.denominator * f.value.denominator * s.value.denominator,
      v.value.unit,
    ),
  );

const vecProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
): AssetVectorValue | undefined => {
  const v = props.find((p) => p.name === name)?.value;
  return v?.kind === 'vector' ? v : undefined;
};

const unitProp = (
  props: readonly InstantiatedGeometryProperty[],
  name: string,
): AssetNumberValue | undefined => {
  const v = props.find((p) => p.name === name)?.value;
  return v?.kind === 'number' && v.value.unit === 'unit' ? v : undefined;
};

const mirrorPlaneValue = (
  prop: InstantiatedGeometryProperty,
  u: AssetVectorValue | undefined,
  size: AssetVectorValue | undefined,
): AssetValue => {
  const v = prop.value;
  if (v.kind !== 'vector') return v;
  if (prop.name === 'u_axis' || prop.name === 'rotate') return negMask(v, [false, true, true]);
  if (prop.name === 'v_axis' || prop.name === 'pivot') return negMask(v, [true, false, false]);
  if (prop.name !== 'at') return v;
  const reflected = negMask(v, [true, false, false]);
  if (u === undefined || size === undefined) return reflected;
  const w = size.values[0]!;
  return assetVectorValue(
    reflected.values.map((e, i) => addScaled(e, i === 0 ? negNum(u.values[i]!) : u.values[i]!, w)),
    reflected.type,
  );
};

const mirrorSolidValue = (
  prop: InstantiatedGeometryProperty,
  kind: InstantiatedGeometryNode['kind'],
  axis: InstantiatedGeometryNode['axis'],
  size: AssetVectorValue | undefined,
  height: AssetNumberValue | undefined,
): AssetValue => {
  const v = prop.value;
  if (v.kind !== 'vector') return v;
  if (prop.name === 'rotate') return negMask(v, [false, true, true]);
  if (prop.name === 'offset' || prop.name === 'pivot') return negMask(v, [true, false, false]);
  if (prop.name !== 'at') return v;
  if (BOX_KINDS.has(kind) && size !== undefined && size.values.length === 3)
    return mirrorSpanX(v, size.values[0]!);
  if (kind === 'cylinder' && axis === 'x' && height !== undefined) return mirrorSpanX(v, height);
  return negMask(v, [true, false, false]);
};

const mirrorProperties = (
  node: InstantiatedGeometryNode,
): readonly InstantiatedGeometryProperty[] => {
  const size = vecProp(node.properties, 'size');
  if (node.kind === 'plane') {
    const u = vecProp(node.properties, 'u_axis');
    return freeze(
      node.properties.map((p) =>
        freeze({
          name: p.name,
          value: mirrorPlaneValue(p, u, size),
          span: p.span,
        }),
      ),
    );
  }
  const height = unitProp(node.properties, 'height');
  const mapped = node.properties.map((p) =>
    freeze({
      name: p.name,
      value: mirrorSolidValue(p, node.kind, node.axis, size, height),
      span: p.span,
    }),
  );
  if (node.kind !== 'cylinder' || node.axis !== 'x') return freeze(mapped);
  const r = unitProp(node.properties, 'radius');
  const rTop = unitProp(node.properties, 'radius_top');
  if (r === undefined || rTop === undefined) return freeze(mapped);
  return freeze(
    mapped.map((p) =>
      p.name === 'radius'
        ? freeze({ ...p, value: rTop })
        : p.name === 'radius_top'
          ? freeze({ ...p, value: r })
          : p,
    ),
  );
};

const swapEastWest = <T extends string | undefined>(value: T): T =>
  (value === 'east' ? 'west' : value === 'west' ? 'east' : value) as T;

const mirrorNode = (
  node: InstantiatedGeometryNode,
  mirroredId: string,
  span: SourceSpan,
): InstantiatedGeometryNode => {
  const hasUvMirror = BOX_KINDS.has(node.kind) || node.kind === 'plane';
  const slope = swapEastWest(node.slope);
  const children = freeze(
    node.children.map((child) => {
      const slash = child.id.lastIndexOf('/');
      const suffix = swapEastWest(slash >= 0 ? child.id.slice(slash + 1) : child.id);
      return freeze({ ...child, id: `${mirroredId}/${suffix}` });
    }),
  );
  return freeze({
    kind: node.kind,
    id: mirroredId,
    attachmentBoneId: node.attachmentBoneId,
    properties: mirrorProperties(node),
    surface: node.surface,
    children,
    ...(hasUvMirror ? { uvMirrorX: !(node.uvMirrorX === true) } : {}),
    ...(node.axis !== undefined ? { axis: node.axis } : {}),
    ...(slope !== undefined ? { slope } : {}),
    sourcePath: node.sourcePath,
    span,
  });
};

const resolveSurface = (
  ctx: GeometryWalkContext,
  port: string,
  chart: string,
  span: SourceSpan,
  messagePrefix: string,
): InstantiatedGeometrySurface | null => {
  const surface = ctx.surfaceBindings[port];
  if (surface === undefined || ctx.session.hir.surfaces[surface.key] === undefined) {
    ctx.session.issue(
      ctx.path,
      span,
      'asset.missing-surface-binding',
      `${messagePrefix} "${port}" has no concrete binding.`,
    );
    return null;
  }
  return freeze({ port, chart, surface, span });
};

const registerNodeId = (
  ctx: GeometryWalkContext,
  id: string,
  span: SourceSpan,
  kind: InstantiatedGeometryNode['kind'],
): void => {
  if (ctx.session.nodeIds.has(id)) {
    ctx.session.issue(
      ctx.path,
      span,
      'asset.duplicate-emitted-id',
      `Instantiated node id "${id}" is not unique.`,
    );
  }
  ctx.session.nodeIds.add(id);
  ctx.session.ledger.use(kind === 'face' ? 'faces' : 'nodes', ctx.path, span);
};

interface BlockParts {
  readonly properties: InstantiatedGeometryProperty[];
  surface: InstantiatedGeometrySurface | null;
  readonly variants: InstantiatedExpressionVariant[];
  readonly childBlocks: TypedGeometryBlock[];
  mirrorBind: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-mirror' }> | null;
  axis?: 'x' | 'y' | 'z';
  slope?: 'north' | 'south' | 'east' | 'west';
  placement?: 'front' | 'lateral_pair' | 'corner_wrap';
}

const applyGeomOption = (
  stmt: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-option' }>,
  parts: BlockParts,
): void => {
  if (stmt.name === 'axis') parts.axis ??= stmt.value as 'x' | 'y' | 'z';
  else if (stmt.name === 'slope') parts.slope ??= stmt.value as 'north' | 'south' | 'east' | 'west';
  else parts.placement ??= stmt.value as 'front' | 'lateral_pair' | 'corner_wrap';
};

const applyGeomStatement = (
  ctx: GeometryWalkContext,
  keyword: TypedGeometryBlock['keyword'],
  stmt: TypedGeometryStatement,
  parts: BlockParts,
): void => {
  if (stmt.kind === 'typed-geometry-block') {
    parts.childBlocks.push(stmt);
    return;
  }
  if (stmt.kind === 'typed-geometry-mirror') {
    parts.mirrorBind ??= stmt;
    return;
  }
  if (stmt.kind === 'typed-geometry-option') {
    applyGeomOption(stmt, parts);
    return;
  }
  if (stmt.kind === 'typed-geometry-surface-bind') {
    parts.surface ??= resolveSurface(
      ctx,
      stmt.surfacePort,
      stmt.chart,
      stmt.span,
      'Geometry surface port',
    );
    return;
  }
  if (stmt.kind === 'typed-geometry-expr-variant') {
    if (keyword !== 'expression_slot') return;
    const surface = resolveSurface(
      ctx,
      stmt.surfacePort,
      stmt.chart,
      stmt.span,
      'Expression variant port',
    );
    if (surface !== null)
      parts.variants.push(freeze({ variant: stmt.variant, surface, span: stmt.span }));
    return;
  }
  const result = evaluateAssetExpression(stmt.expression, ctx.environment);
  if (result.ok)
    parts.properties.push(freeze({ name: stmt.name, value: result.value, span: stmt.span }));
  else
    for (const item of result.diagnostics)
      ctx.session.issue(ctx.path, item.span, item.code, item.message);
};

const emitMirrored = (
  ctx: GeometryWalkContext,
  node: InstantiatedGeometryNode,
  targetId: string,
  span: SourceSpan,
  lexicalPath: readonly string[],
  out: InstantiatedGeometryNode[],
): void => {
  const mirroredId = [ctx.instanceId, ...lexicalPath, targetId].join('/');
  let mirrored: InstantiatedGeometryNode;
  try {
    mirrored = mirrorNode(node, mirroredId, span);
  } catch (error) {
    if (!(error instanceof AssetValueNumericLimitError)) throw error;
    ctx.session.issue(ctx.path, span, 'asset.value.rational-limit', error.message);
    return;
  }
  registerNodeId(ctx, mirroredId, span, node.kind);
  for (const child of mirrored.children) registerNodeId(ctx, child.id, child.span, child.kind);
  out.push(mirrored);
};

const instantiateBlock = (
  ctx: GeometryWalkContext,
  stmt: TypedGeometryBlock,
  attachment: string | null,
  lexicalPath: readonly string[],
  out: InstantiatedGeometryNode[],
): void => {
  const nextPath = [...lexicalPath, stmt.id];
  const bound = stmt.keyword === 'bone' ? ctx.jointBindings.get(stmt.id) : undefined;
  if (bound !== undefined) {
    instantiateStatements(ctx, stmt.statements, bound, nextPath, out);
    return;
  }
  const id = [ctx.instanceId, ...nextPath].join('/');
  registerNodeId(ctx, id, stmt.span, stmt.keyword);
  const parts: BlockParts = {
    properties: [],
    surface: null,
    variants: [],
    childBlocks: [],
    mirrorBind: null,
  };
  for (const childStmt of stmt.statements) applyGeomStatement(ctx, stmt.keyword, childStmt, parts);
  const children: InstantiatedGeometryNode[] = [];
  instantiateStatements(
    ctx,
    parts.childBlocks,
    stmt.keyword === 'bone' ? id : attachment,
    nextPath,
    children,
  );
  const node: InstantiatedGeometryNode = freeze({
    kind: stmt.keyword,
    id,
    attachmentBoneId: attachment,
    properties: freeze(parts.properties),
    surface: parts.surface,
    children: freeze(children),
    ...(parts.axis !== undefined ? { axis: parts.axis } : {}),
    ...(parts.slope !== undefined ? { slope: parts.slope } : {}),
    ...(parts.placement !== undefined ? { placement: parts.placement } : {}),
    ...(stmt.keyword === 'expression_slot' ? { expressionVariants: freeze(parts.variants) } : {}),
    sourcePath: ctx.path,
    span: stmt.span,
  });
  out.push(node);
  if (parts.mirrorBind !== null)
    emitMirrored(ctx, node, parts.mirrorBind.targetId, parts.mirrorBind.span, lexicalPath, out);
};

export const instantiateStatements = (
  ctx: GeometryWalkContext,
  statements: readonly TypedGeometryStatement[],
  attachment: string | null,
  lexicalPath: readonly string[],
  out: InstantiatedGeometryNode[],
): void => {
  for (const stmt of statements) {
    if (stmt.kind === 'typed-geometry-block')
      instantiateBlock(ctx, stmt, attachment, lexicalPath, out);
  }
};
