import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  AssetSymbolId,
  TypedComponent,
  TypedGeometryBlock,
  TypedGeometryStatement,
} from './contract';
import { visitGeometry } from './geometryVisit';
import { mirrorInstantiatedNode } from './instantiateMirror';
import type { InstantiationSession } from './instantiatePlan';
import type {
  InstantiatedExpressionVariant,
  InstantiatedGeometryNode,
  InstantiatedGeometryProperty,
  InstantiatedGeometrySurface,
} from './ir';
import { AssetValueNumericLimitError, type AssetValue } from './value/contract';
import { evaluateAssetExpression } from './value/evaluate';

const evaluated = (
  session: InstantiationSession,
  path: string,
  statement: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-property' }>,
  environment: ReadonlyMap<string, AssetValue>,
): InstantiatedGeometryProperty | null => {
  const result = evaluateAssetExpression(statement.expression, environment);
  if (!result.ok) {
    for (const item of result.diagnostics) session.issue(path, item.span, item.code, item.message);
    return null;
  }
  return freeze({ name: statement.name, value: result.value, span: statement.span });
};

const surfaceOf = (
  session: InstantiationSession,
  path: string,
  block: TypedGeometryBlock,
  bindings: Readonly<Record<string, AssetSymbolId>>,
): InstantiatedGeometrySurface | null => {
  const surfaces = block.statements.filter(
    (statement) => statement.kind === 'typed-geometry-surface-bind',
  );
  if (surfaces.length === 0) return null;
  const source = surfaces[0]!;
  const surface = bindings[source.surfacePort];
  if (surface === undefined || session.hir.surfaces[surface.key] === undefined) {
    session.issue(
      path,
      source.span,
      'asset.missing-surface-binding',
      `Geometry surface port "${source.surfacePort}" has no concrete binding.`,
    );
    return null;
  }
  return freeze({ port: source.surfacePort, chart: source.chart, surface, span: source.span });
};

interface GeometryWalkContext {
  readonly session: InstantiationSession;
  readonly path: string;
  readonly instanceId: string;
  readonly environment: ReadonlyMap<string, AssetValue>;
  readonly surfaceBindings: Readonly<Record<string, AssetSymbolId>>;
  readonly jointBindings: ReadonlyMap<string, string>;
}

const expressionVariantsOf = (
  ctx: GeometryWalkContext,
  block: TypedGeometryBlock,
): readonly InstantiatedExpressionVariant[] | undefined => {
  if (block.keyword !== 'expression_slot') return undefined;
  const variants: InstantiatedExpressionVariant[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind !== 'typed-geometry-expr-variant') continue;
    const surface = ctx.surfaceBindings[stmt.surfacePort];
    if (surface === undefined || ctx.session.hir.surfaces[surface.key] === undefined) {
      ctx.session.issue(
        ctx.path,
        stmt.span,
        'asset.missing-surface-binding',
        `Expression variant port "${stmt.surfacePort}" has no concrete binding.`,
      );
      continue;
    }
    variants.push(
      freeze({
        variant: stmt.variant,
        surface: freeze({
          port: stmt.surfacePort,
          chart: stmt.chart,
          surface,
          span: stmt.span,
        }),
        span: stmt.span,
      }),
    );
  }
  return freeze(variants);
};

const evaluateBlockProperties = (
  ctx: GeometryWalkContext,
  block: TypedGeometryBlock,
): readonly InstantiatedGeometryProperty[] => {
  const properties: InstantiatedGeometryProperty[] = [];
  for (const child of block.statements) {
    if (child.kind !== 'typed-geometry-property') continue;
    const property = evaluated(ctx.session, ctx.path, child, ctx.environment);
    if (property !== null) properties.push(property);
  }
  return freeze(properties);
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

const emitMirroredSibling = (
  ctx: GeometryWalkContext,
  statement: TypedGeometryBlock,
  node: InstantiatedGeometryNode,
  lexicalPath: readonly string[],
  nodes: InstantiatedGeometryNode[],
): void => {
  const mirrorBind = statement.statements.find((entry) => entry.kind === 'typed-geometry-mirror');
  if (mirrorBind === undefined) return;
  const mirroredId = [ctx.instanceId, ...lexicalPath, mirrorBind.targetId].join('/');
  let mirrored: InstantiatedGeometryNode;
  try {
    mirrored = mirrorInstantiatedNode(node, mirroredId, mirrorBind.span);
  } catch (error) {
    if (!(error instanceof AssetValueNumericLimitError)) throw error;
    ctx.session.issue(ctx.path, mirrorBind.span, 'asset.value.rational-limit', error.message);
    return;
  }
  registerNodeId(ctx, mirroredId, mirrorBind.span, node.kind);
  for (const child of mirrored.children) registerNodeId(ctx, child.id, child.span, child.kind);
  nodes.push(mirrored);
};

const optionValueOf = (
  statement: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-block' }>,
  name: 'axis' | 'slope' | 'placement',
): string | undefined => {
  const opt = statement.statements.find(
    (entry) => entry.kind === 'typed-geometry-option' && entry.name === name,
  );
  return opt?.kind === 'typed-geometry-option' ? opt.value : undefined;
};

const buildGeometryNodeDraft = (
  ctx: GeometryWalkContext,
  statement: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-block' }>,
  id: string,
  attachment: string | null,
): Omit<InstantiatedGeometryNode, 'children'> => {
  const axis = optionValueOf(statement, 'axis');
  const slope = optionValueOf(statement, 'slope');
  const placement = optionValueOf(statement, 'placement');
  const expressionVariants = expressionVariantsOf(ctx, statement);
  return {
    kind: statement.keyword,
    id,
    attachmentBoneId: attachment,
    properties: evaluateBlockProperties(ctx, statement),
    surface: surfaceOf(ctx.session, ctx.path, statement, ctx.surfaceBindings),
    ...(axis !== undefined ? { axis: axis as 'x' | 'y' | 'z' } : {}),
    ...(slope !== undefined ? { slope: slope as 'north' | 'south' | 'east' | 'west' } : {}),
    ...(placement !== undefined
      ? { placement: placement as 'front' | 'lateral_pair' | 'corner_wrap' }
      : {}),
    ...(expressionVariants !== undefined ? { expressionVariants } : {}),
    sourcePath: ctx.path,
    span: statement.span,
  };
};

const finalizeGeometryNode = (
  draft: Omit<InstantiatedGeometryNode, 'children'>,
  children: readonly InstantiatedGeometryNode[],
): InstantiatedGeometryNode => {
  const { kind, id, attachmentBoneId, properties, surface, sourcePath, span, ...optional } = draft;
  return freeze({
    kind,
    id,
    attachmentBoneId,
    properties,
    surface,
    children: freeze(children),
    ...optional,
    sourcePath,
    span,
  });
};

interface GeometryFrame {
  readonly nodes: InstantiatedGeometryNode[];
  readonly attachment: string | null;
  readonly lexicalPath: readonly string[];
  readonly statement?: Extract<TypedGeometryStatement, { readonly kind: 'typed-geometry-block' }>;
  readonly draft?: Omit<InstantiatedGeometryNode, 'children'>;
  readonly parentNodes?: InstantiatedGeometryNode[];
  readonly parentLexicalPath?: readonly string[];
}

const enterGeometryStatement = (
  ctx: GeometryWalkContext,
  stack: GeometryFrame[],
  statement: TypedGeometryStatement,
): boolean => {
  if (statement.kind !== 'typed-geometry-block') return false;
  const current = stack[stack.length - 1]!;
  const nextPath = [...current.lexicalPath, statement.id];
  const bound = statement.keyword === 'bone' ? ctx.jointBindings.get(statement.id) : undefined;
  if (bound !== undefined) {
    stack.push({ nodes: current.nodes, attachment: bound, lexicalPath: nextPath });
    return true;
  }
  const id = [ctx.instanceId, ...nextPath].join('/');
  registerNodeId(ctx, id, statement.span, statement.keyword);
  const draft = buildGeometryNodeDraft(ctx, statement, id, current.attachment);
  const nextAttachment = statement.keyword === 'bone' ? id : current.attachment;
  stack.push({
    nodes: [],
    attachment: nextAttachment,
    lexicalPath: nextPath,
    statement,
    draft,
    parentNodes: current.nodes,
    parentLexicalPath: current.lexicalPath,
  });
  return true;
};

const leaveGeometryStatement = (ctx: GeometryWalkContext, stack: GeometryFrame[]): void => {
  const frame = stack.pop()!;
  if (!frame.draft || !frame.statement || !frame.parentNodes || !frame.parentLexicalPath) return;
  const node = finalizeGeometryNode(frame.draft, frame.nodes);
  frame.parentNodes.push(node);
  emitMirroredSibling(ctx, frame.statement, node, frame.parentLexicalPath, frame.parentNodes);
};

/** Instantiate a component's geometry statements into concrete geometry nodes. */
export const instantiateGeometry = (
  session: InstantiationSession,
  component: TypedComponent,
  jointBindings: ReadonlyMap<string, string>,
  instanceId: string,
  environment: ReadonlyMap<string, AssetValue>,
  surfaceBindings: Readonly<Record<string, AssetSymbolId>>,
): readonly InstantiatedGeometryNode[] => {
  const ctx: GeometryWalkContext = {
    session,
    path: session.pathFor(component.symbol),
    instanceId,
    environment,
    surfaceBindings,
    jointBindings,
  };
  const rootNodes: InstantiatedGeometryNode[] = [];
  const stack: GeometryFrame[] = [{ nodes: rootNodes, attachment: null, lexicalPath: freeze([]) }];
  visitGeometry(component.geometry.statements, {
    childrenOf: (statement) =>
      statement.kind === 'typed-geometry-block' ? statement.statements : undefined,
    enter: (statement) => enterGeometryStatement(ctx, stack, statement),
    leave: () => leaveGeometryStatement(ctx, stack),
  });
  return freeze(rootNodes);
};
