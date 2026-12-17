import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { jointBinding } from '../../../model/joint';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  compareDiagnostics,
  composeAssetFrames,
  identityTypedFrame,
  invertAssetFrame,
  type AssetBudgetDimension,
  type AssetBudgetLedger,
  type AssetExactFrame,
  type AssetInstantiationResult,
  type AssetSymbolId,
  type InstantiatedAssetIr,
  type InstantiatedBone,
  type InstantiatedComponentInstance,
  type InstantiatedExpressionVariant,
  type InstantiatedGeometryNode,
  type InstantiatedGeometryProperty,
  type InstantiatedGeometrySurface,
  type InstantiatedSocketConnection,
  type InstantiatedSocketEndpoint,
  type InstantiatedSurfaceBinding,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedComponent,
  type TypedGeometryBlock,
  type TypedGeometryStatement,
  type TypedMotion,
  type TypedMotionKey,
  type TypedMotionLayer,
  type TypedMotionTrack,
  type TypedPoseEntry,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedWaveBinding,
} from './ir';
import {
  assetExactNumber,
  assetNumberValue,
  AssetValueNumericLimitError,
  assetVectorDescriptor,
  assetVectorValue,
  evaluateAssetExpression,
  isAssetNumberValueShape,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './value';

// ── Budget ledger & instantiation session ────────────────────────────────────────────────────

const INSTANTIATION_LIMITS: Readonly<Record<AssetBudgetDimension, number>> = freeze({
  instances: 1024,
  bones: 4096,
  nodes: 16384,
  faces: 65536,
  motionKeys: 65536,
  diagnostics: ASSET_BUDGET.diagnostics,
});

class InstantiationLedger {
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

interface ComponentBindingIndex {
  readonly placementAuthority: InstantiatedComponentInstance['placementAuthority'];
  readonly contractByPort: ReadonlyMap<string, AssetSymbolId>;
  readonly semanticByBone: ReadonlyMap<string, string>;
  readonly endpointByPort: ReadonlyMap<string, number>;
}

interface InstantiationSession {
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

interface GeometryWalkContext {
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
        freeze({ name: p.name, value: mirrorPlaneValue(p, u, size), span: p.span }),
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

const instantiateStatements = (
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

// ── Socket connection placement & motion frame mapping ───────────────────────────────────────

const endpointOf = (
  session: InstantiationSession,
  instance: InstantiatedComponentInstance,
  port: string,
): InstantiatedSocketEndpoint | null => {
  const index = session.componentBindings.get(instance.component.key)!.endpointByPort.get(port);
  return index === undefined ? null : instance.socketEndpoints[index]!;
};

const resolveProviderPlacement = (
  session: InstantiationSession,
  connection: TypedAssetAssembly['connections'][number],
  byId: ReadonlyMap<string, InstantiatedComponentInstance>,
  rig: TypedRigContract,
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
  placements: ReadonlyMap<string, AssetExactFrame>,
): Readonly<{
  readonly providerWorld: AssetExactFrame;
  readonly providerLocal: AssetExactFrame;
  readonly parentBoneId: string;
}> | null => {
  if (connection.fromInstance === 'skeleton') {
    const socket = rig.sockets[connection.fromPort];
    const jointWorld = socket === undefined ? undefined : skeletonWorld.get(socket.joint);
    if (socket === undefined || jointWorld === undefined) return null;
    const providerWorld = composeAssetFrames(jointWorld, socket.frame);
    return providerWorld === null
      ? null
      : { providerWorld, providerLocal: socket.frame, parentBoneId: socket.joint };
  }
  const provider = byId.get(connection.fromInstance);
  const provided =
    provider === undefined ? null : endpointOf(session, provider, connection.fromPort);
  const ownerWorld =
    (provided === null ? undefined : skeletonWorld.get(provided.geometryBoneId)) ??
    (provider === undefined ? undefined : placements.get(provider.id));
  if (provided === null || ownerWorld === undefined) return null;
  const providerWorld = composeAssetFrames(ownerWorld, provided.frame);
  return providerWorld === null
    ? null
    : { providerWorld, providerLocal: provided.frame, parentBoneId: provided.geometryBoneId };
};

const tryPlaceConnection = (
  session: InstantiationSession,
  connection: TypedAssetAssembly['connections'][number],
  byId: ReadonlyMap<string, InstantiatedComponentInstance>,
  rig: TypedRigContract,
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
  placements: Map<string, AssetExactFrame>,
  ready: string[],
  connections: InstantiatedSocketConnection[],
): boolean => {
  const { toInstance, toPort } = connection;
  const target = byId.get(toInstance);
  const required = target === undefined ? null : endpointOf(session, target, toPort);
  const provider = resolveProviderPlacement(
    session,
    connection,
    byId,
    rig,
    skeletonWorld,
    placements,
  );
  if (provider === null || required === null) return false;
  const inverse = invertAssetFrame(required.frame);
  const parentPlacement = inverse && composeAssetFrames(provider.providerLocal, inverse);
  const placement = inverse && composeAssetFrames(provider.providerWorld, inverse);
  if (parentPlacement === null || placement === null) {
    session.issue(
      session.hir.rootPath,
      connection.span,
      'asset.connection-frame',
      'Socket connection frames cannot be composed exactly.',
    );
    return true;
  }
  if (!placements.has(toInstance)) ready.push(toInstance);
  placements.set(toInstance, placement);
  connections.push(
    freeze({
      id: `${connection.fromInstance}.${connection.fromPort}->${toInstance}.${toPort}`,
      fromInstance: connection.fromInstance,
      fromPort: connection.fromPort,
      toInstance,
      toPort,
      role: required.contract.socketRole,
      targetBoneId: required.geometryBoneId,
      parentBoneId: provider.parentBoneId,
      parentPlacement,
      span: connection.span,
    }),
  );
  return true;
};

const placeConnections = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
  instances: readonly InstantiatedComponentInstance[],
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
): Readonly<{
  readonly instances: readonly InstantiatedComponentInstance[];
  readonly connections: readonly InstantiatedSocketConnection[];
}> => {
  const skeleton = session.hir.skeletons[asset.skeleton.key]!;
  const rig = session.hir.rigs[skeleton.rig.key]!;
  const byId = new Map(instances.map((instance) => [instance.id, instance]));
  const placements = new Map(
    instances.filter((i) => i.placementAuthority === 'rig').map((i) => [i.id, i.placement]),
  );
  const outgoing = new Map<string, TypedAssetAssembly['connections'][number][]>();
  for (const edge of asset.connections) {
    const bucket = outgoing.get(edge.fromInstance);
    if (bucket) bucket.push(edge);
    else outgoing.set(edge.fromInstance, [edge]);
  }
  const pending = new Set(asset.connections);
  const connections: InstantiatedSocketConnection[] = [];
  const ready = ['skeleton', ...placements.keys()];
  for (const provider of ready) {
    const edges = outgoing.get(provider);
    if (!edges) continue;
    outgoing.delete(provider);
    for (const edge of edges) {
      if (
        tryPlaceConnection(session, edge, byId, rig, skeletonWorld, placements, ready, connections)
      )
        pending.delete(edge);
    }
  }
  for (const conn of pending) {
    session.issue(
      session.hir.rootPath,
      conn.span,
      'asset.connection-order',
      'Socket connection cannot resolve a provider placement.',
    );
  }
  connections.sort((a, b) => compareText(a.id, b.id));
  return freeze({
    instances: freeze(
      instances.map((i) => freeze({ ...i, placement: placements.get(i.id) ?? i.placement })),
    ),
    connections: freeze(connections),
  });
};

const axisDot = (l: readonly number[], r: readonly number[]): -1 | 0 | 1 =>
  (l[0]! * r[0]! + l[1]! * r[1]! + l[2]! * r[2]!) as -1 | 0 | 1;

const bindList = <T>(items: readonly T[], bind: (item: T) => T | null): readonly T[] => {
  let changed: T[] | undefined;
  for (const [index, item] of items.entries()) {
    const bound = bind(item);
    if (bound !== item) changed ??= items.slice(0, index);
    if (bound !== null) changed?.push(bound);
  }
  return changed ? freeze(changed) : items;
};

const AXIS_NAMES = ['x', 'y', 'z'] as const;

const createFrameMapping = (rig: TypedRigContract, skeleton: TypedSkeleton) => {
  const cache = new Map<string, { index: number; sign: number }[]>();
  return (target: string) => {
    const known = cache.get(target);
    if (known) return known;
    const semantic = rig.joints[target]?.frame;
    const concrete = skeleton.binds[target];
    if (!semantic || !concrete) return [];
    const source = [semantic.xAxis, semantic.yAxis, semantic.zAxis];
    const mapping = [concrete.xAxis, concrete.yAxis, concrete.zAxis].map((axis) => {
      const index = source.findIndex((a) => axisDot(axis, a) !== 0);
      return { index, sign: axisDot(axis, source[index]!) };
    });
    cache.set(target, mapping);
    return mapping;
  };
};

const bindMotionValue = <T extends TypedMotionKey | TypedPoseEntry>(
  mapping: ReturnType<typeof createFrameMapping>,
  issue: InstantiationSession['issue'],
  sourcePath: string,
  { target, property }: Pick<TypedMotionTrack, 'target' | 'property'>,
  key: T,
): T | null => {
  try {
    const { value } = key;
    const map = mapping(target);
    if (
      map.length &&
      value.values.length === 3 &&
      value.values.every(
        (v) =>
          isAssetNumberValueShape(v) && v.type === assetVectorDescriptor(value.type)?.component,
      ) &&
      map.every(({ index, sign }, i) => index === i && (property === 'scale' || sign === 1))
    ) {
      return key;
    }
    const values = map.map(({ index, sign }) => {
      const input = value.values[index]!;
      if (sign === 1 || property === 'scale') return input;
      const { numerator, denominator, unit } = input.value;
      return assetNumberValue(assetExactNumber(-numerator, denominator, unit));
    });
    return freeze({ ...key, value: assetVectorValue(values, value.type) });
  } catch {
    issue(
      sourcePath,
      key.span,
      'asset.motion-frame-map',
      `Motion key cannot map semantic joint "${target}" into its skeleton frame.`,
    );
    return null;
  }
};

const bindWave = (
  mapping: ReturnType<typeof createFrameMapping>,
  wave: TypedWaveBinding,
): TypedWaveBinding => {
  const map = mapping(wave.target);
  const i = map.findIndex(({ index }) => AXIS_NAMES[index] === wave.axis);
  if (i < 0) return wave;
  const axis = AXIS_NAMES[i]!;
  const scale = wave.property === 'scale' ? wave.scale : wave.scale * map[i]!.sign;
  return axis === wave.axis && scale === wave.scale ? wave : freeze({ ...wave, axis, scale });
};

const bindMotionLayer = <T extends TypedMotion | TypedMotionLayer>(
  layer: T,
  mapping: ReturnType<typeof createFrameMapping>,
  session: InstantiationSession,
  sourcePath: string,
  poseCounts: ReadonlyMap<string, number>,
): T => {
  const tracks = bindList(layer.tracks, (track) => {
    const keyframes = bindList(track.keyframes, (key) => {
      session.ledger.use('motionKeys', sourcePath, key.span);
      return bindMotionValue(mapping, session.issue, sourcePath, track, key);
    });
    return keyframes === track.keyframes ? track : freeze({ ...track, keyframes });
  });
  const waves = bindList(layer.waves, (wave) => bindWave(mapping, wave));
  for (const { poseId, span } of layer.poseKeys) {
    const count = poseCounts.get(poseId);
    if (count === undefined) throw new TypeError('Typed pose key has no resolved pose.');
    session.ledger.use('motionKeys', sourcePath, span, count);
  }
  return tracks === layer.tracks && waves === layer.waves
    ? layer
    : freeze({ ...layer, tracks, waves });
};

const buildInstantiatedMotions = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
): InstantiatedAssetIr['motions'] => {
  const skeleton = session.hir.skeletons[asset.skeleton.key]!;
  const mapping = createFrameMapping(session.hir.rigs[skeleton.rig.key]!, skeleton);
  return asset.motions.map((symbol) => {
    const motion = session.hir.motions[symbol.key]!;
    const sourcePath = session.pathFor(motion.symbol);
    const counts = new Map<string, number>();
    const poses = bindList(motion.poses, (pose) => {
      const entries = bindList(pose.entries, (entry) =>
        bindMotionValue(mapping, session.issue, sourcePath, entry, entry),
      );
      counts.set(pose.id, new Set(entries.map((e) => `${e.target}:${e.property}`)).size);
      return entries === pose.entries ? pose : freeze({ ...pose, entries });
    });
    return freeze({
      ...bindMotionLayer(motion, mapping, session, sourcePath, counts),
      sourcePath,
      poses,
      layers: bindList(motion.layers, (layer) =>
        bindMotionLayer(layer, mapping, session, sourcePath, counts),
      ),
    });
  });
};

// ── Bones, instances, surfaces & top-level instantiation ─────────────────────────────────────

interface BoneBuildContext {
  readonly session: InstantiationSession;
  readonly rig: TypedRigContract;
  readonly skeleton: TypedSkeleton;
  readonly path: string;
  readonly bones: InstantiatedBone[];
  readonly world: Map<string, AssetExactFrame>;
  readonly active: Set<string>;
}

const addBone = (id: string, ctx: BoneBuildContext): AssetExactFrame | null => {
  const known = ctx.world.get(id);
  if (known !== undefined) return known;
  const joint = ctx.rig.joints[id];
  const local = ctx.skeleton.binds[id];
  if (joint === undefined || local === undefined || ctx.active.has(id)) return null;
  ctx.active.add(id);
  const parentWorld = joint.parent === null ? identityTypedFrame() : addBone(joint.parent, ctx);
  const restFrame = parentWorld === null ? null : composeAssetFrames(parentWorld, local);
  ctx.active.delete(id);
  if (restFrame === null) {
    ctx.session.issue(
      ctx.path,
      joint.span,
      'asset.invalid-rest-frame',
      `Cannot compose rest frame for semantic joint "${id}".`,
    );
    return null;
  }
  ctx.session.ledger.use('bones', ctx.path, joint.span);
  ctx.world.set(id, restFrame);
  ctx.bones.push(
    freeze({
      id,
      semanticJoint: id,
      parentId: joint.parent,
      parentRestFrame: local,
      ...jointBinding(joint),
      channels: joint.channels,
      mirror: joint.mirror,
      limits: joint.limits,
      sourcePath: ctx.path,
      span: joint.span,
    }),
  );
  return restFrame;
};

const indexComponentBindings = (
  session: InstantiationSession,
  component: TypedComponent,
): ComponentBindingIndex => {
  const cached = session.componentBindings.get(component.symbol.key);
  if (cached) return cached;
  const contractByPort = new Map<string, AssetSymbolId>();
  let placementAuthority: ComponentBindingIndex['placementAuthority'] = 'socket';
  for (const port of component.ports) {
    if (port.domain === 'socket') contractByPort.set(port.id, port.type);
    if (port.domain === 'rig' && port.direction === 'requires') placementAuthority = 'rig';
  }
  const semanticByBone = new Map(component.jointBindings.map((j) => [j.geometryBone, j.rigJoint]));
  const endpointByPort = new Map(component.socketBindings.map((b, i) => [b.port, i]));
  const index = { placementAuthority, contractByPort, semanticByBone, endpointByPort };
  session.componentBindings.set(component.symbol.key, index);
  return index;
};

const buildInstance = (
  session: InstantiationSession,
  use: TypedAssetAssembly['uses'][number],
): InstantiatedComponentInstance | null => {
  const component = session.hir.components[use.component.key];
  if (component === undefined) return null;
  const componentPath = session.pathFor(component.symbol);
  session.ledger.use('instances', session.hir.rootPath, use.span);
  const surfaceBindings = Object.create(null) as Record<string, AssetSymbolId>;
  for (const [port, symbol] of Object.entries(use.portBindings)) {
    if (session.hir.surfaces[symbol.key] !== undefined) surfaceBindings[port] = symbol;
  }
  const { placementAuthority, contractByPort, semanticByBone } = indexComponentBindings(
    session,
    component,
  );
  const socketEndpoints: InstantiatedSocketEndpoint[] = component.socketBindings.map((binding) =>
    freeze({
      port: binding.port,
      geometryBoneId:
        semanticByBone.get(binding.geometryBone) ?? `${use.id}/${binding.geometryBone}`,
      frame: binding.frame,
      contract: contractByPort.get(binding.port)!,
      sourcePath: componentPath,
      span: binding.span,
    }),
  );
  const geomCtx: GeometryWalkContext = {
    session,
    path: componentPath,
    instanceId: use.id,
    environment: new Map(Object.entries(use.parameters)),
    surfaceBindings: freeze(surfaceBindings),
    jointBindings: semanticByBone,
  };
  const geometry: InstantiatedGeometryNode[] = [];
  instantiateStatements(geomCtx, component.geometry.statements, null, [], geometry);
  return freeze({
    id: use.id,
    component: component.symbol,
    placementAuthority,
    placement: identityTypedFrame(),
    parameters: use.parameters,
    socketEndpoints: freeze(socketEndpoints),
    geometry: freeze(geometry),
    sourcePath: session.hir.rootPath,
    span: use.span,
  });
};

const collectSelectedSurfaces = (
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
): readonly InstantiatedSurfaceBinding[] => {
  const selected = new Map<string, InstantiatedSurfaceBinding>();
  for (const use of asset.uses) {
    for (const symbol of Object.values(use.portBindings)) {
      const surface = hir.surfaces[symbol.key];
      const contract =
        surface === undefined ? undefined : hir.surfaceContracts[surface.contract.key];
      if (surface === undefined || contract === undefined || selected.has(symbol.key)) continue;
      selected.set(
        symbol.key,
        freeze({
          surface: symbol,
          contract: contract.symbol,
          material: surface.material,
          charts: freeze(Object.keys(contract.charts).sort(compareText)),
          span: surface.span,
        }),
      );
    }
  }
  return freeze([...selected.values()].sort((a, b) => compareText(a.surface.key, b.surface.key)));
};

const collectRigSockets = (rig: TypedRigContract) =>
  freeze(
    Object.entries(rig.sockets)
      .sort(([a], [b]) => compareText(a, b))
      .map(([id, s]) =>
        freeze({
          id,
          contract: s.contract.name,
          role: s.contract.socketRole,
          joint: s.joint,
          origin: freeze([
            Number(s.frame.origin[0].numerator) / Number(s.frame.origin[0].denominator),
            Number(s.frame.origin[1].numerator) / Number(s.frame.origin[1].denominator),
            Number(s.frame.origin[2].numerator) / Number(s.frame.origin[2].denominator),
          ] as const),
          xAxis: freeze([s.frame.xAxis[0], s.frame.xAxis[1], s.frame.xAxis[2]] as const),
          upAxis: freeze([s.frame.yAxis[0], s.frame.yAxis[1], s.frame.yAxis[2]] as const),
          zAxis: freeze([s.frame.zAxis[0], s.frame.zAxis[1], s.frame.zAxis[2]] as const),
        }),
      ),
  );

const createInstantiationSession = (
  hir: TypedAssetHir,
  diagnostics: AssetDiagnostic[],
): InstantiationSession => {
  const modulePaths = new Map(Object.entries(hir.modules).map(([key, mod]) => [key, mod.path]));
  let ledger!: InstantiationLedger;
  const issue = (path: string, span: SourceSpan, code: string, message: string): void => {
    if (diagnostics.length >= INSTANTIATION_LIMITS.diagnostics) throw new AssetBudgetAbort();
    diagnostics.push(freeze({ severity: 'error', code, message, path, span }));
    if (ledger !== undefined) ledger.note('diagnostics');
  };
  ledger = new InstantiationLedger(issue);
  return freeze({
    hir,
    diagnostics,
    ledger,
    componentBindings: new Map<string, ComponentBindingIndex>(),
    nodeIds: new Set<string>(),
    pathFor: (symbol: AssetSymbolId) => modulePaths.get(symbol.modulePath) ?? hir.rootPath,
    issue,
  });
};

const buildAssetIr = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  bones: readonly InstantiatedBone[],
  placed: ReturnType<typeof placeConnections>,
): InstantiatedAssetIr =>
  freeze({
    asset: asset.symbol,
    settings: freeze({
      density: asset.settings.density,
      forward: asset.settings.forward!,
      profile: asset.settings.profile,
      ...(asset.settings.crowd === true
        ? { crowd: true, crowdFps: asset.settings.crowdFps ?? 30 }
        : {}),
    }),
    rig: rig.symbol,
    skeleton: skeleton.symbol,
    bones,
    chains: rig.chains,
    ikLimbs: rig.ikLimbs,
    anchors: rig.anchors,
    rigSockets: collectRigSockets(rig),
    instances: placed.instances,
    surfaces: collectSelectedSurfaces(session.hir, asset),
    connections: placed.connections,
    motions: freeze(buildInstantiatedMotions(session, asset)),
    ...(asset.hitzones && asset.hitzones.length > 0 ? { hitzones: asset.hitzones } : {}),
    budget: session.ledger.snapshot(),
  });

export const instantiateAsset = (hir: TypedAssetHir): AssetInstantiationResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const session = createInstantiationSession(hir, diagnostics);
  try {
    const rootKeys = new Set(
      Object.entries(hir.modules)
        .filter(([, m]) => m.path === hir.rootPath)
        .map(([k]) => k),
    );
    const matches = Object.values(hir.assets).filter((a) => rootKeys.has(a.symbol.modulePath));
    const asset = matches.length === 1 ? matches[0]! : null;
    if (asset === null || asset.settings.forward === null) {
      const owner = asset ?? Object.values(hir.assets)[0];
      if (owner === undefined) throw new TypeError('Typed HIR has no selected root asset span.');
      session.issue(
        session.pathFor(owner.symbol),
        owner.span,
        'asset.root-entry',
        'Typed HIR must contain one selected root asset.',
      );
      throw new AssetBudgetAbort();
    }
    const skeleton = hir.skeletons[asset.skeleton.key];
    const rig = skeleton === undefined ? undefined : hir.rigs[skeleton.rig.key];
    if (skeleton === undefined || rig === undefined) {
      session.issue(
        session.pathFor(asset.symbol),
        asset.span,
        'asset.missing-skeleton',
        'Selected asset requires a complete typed skeleton and rig.',
      );
      throw new AssetBudgetAbort();
    }
    const boneCtx: BoneBuildContext = {
      session,
      rig,
      skeleton,
      path: session.pathFor(rig.symbol),
      bones: [],
      world: new Map(),
      active: new Set(),
    };
    for (const id of Object.keys(rig.joints).sort(compareText)) addBone(id, boneCtx);
    boneCtx.bones.sort((a, b) => compareText(a.id, b.id));
    const rawInstances = asset.uses.flatMap((use) => buildInstance(session, use) ?? []);
    const placed = placeConnections(session, asset, rawInstances, boneCtx.world);
    const ir = buildAssetIr(session, asset, rig, skeleton, freeze(boneCtx.bones), placed);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({ ok: true, ir });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({ ok: false, diagnostics: freeze([...diagnostics].sort(compareDiagnostics)) });
  }
};
