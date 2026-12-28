import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  abortResult,
  composeAssetFrames,
  identityTypedFrame,
  invertAssetFrame,
  type AssetExactFrame,
  type AssetInstantiationResult,
  type AssetSymbolId,
  type InstantiatedAssetIr,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
  type InstantiatedGeometryProperty,
  type InstantiatedGeometrySurface,
  type InstantiatedSocketConnection,
  type InstantiatedSurfaceBinding,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedGeometryBlock,
  type TypedGeometryStatement,
  type TypedMotion,
  type TypedMotionKey,
  type TypedMotionLayer,
  type TypedMotionTrack,
  type TypedPoseEntry,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedSocketBinding,
} from './ir';
import {
  addExact,
  assetExactNumber,
  assetNumberValue,
  AssetValueNumericLimitError,
  assetVectorDescriptor,
  assetVectorValue,
  evaluateAssetExpression,
  type AssetNumberValue,
  type AssetValue,
  type AssetVectorValue,
} from './value';

// ── Budget ledger & instantiation session ────────────────────────────────────────────────────

type InstantiationBudgetDimension = 'instances' | 'bones' | 'nodes' | 'faces' | 'motionKeys';

const INSTANTIATION_LIMITS: Readonly<Record<InstantiationBudgetDimension, number>> = freeze({
  instances: 1024,
  bones: 4096,
  nodes: 16384,
  faces: 65536,
  motionKeys: ASSET_BUDGET.motionKeys,
});

const createLedger = (
  issue: (path: string, span: SourceSpan, code: string, msg: string) => void,
) => {
  const values = new Map<InstantiationBudgetDimension, number>();
  return {
    use(dim: InstantiationBudgetDimension, path: string, span: SourceSpan, amount = 1): void {
      const used = values.get(dim) ?? 0;
      if (amount > INSTANTIATION_LIMITS[dim] - used) {
        issue(
          path,
          span,
          'asset.instantiation-limit',
          `Asset instantiation exceeds the ${dim} budget.`,
        );
        throw new AssetBudgetAbort();
      }
      values.set(dim, used + amount);
    },
    used: (dim: InstantiationBudgetDimension): number => values.get(dim) ?? 0,
  };
};
type InstantiationLedger = ReturnType<typeof createLedger>;

interface ComponentBindingIndex {
  readonly placementAuthority: InstantiatedComponentInstance['placementAuthority'];
  readonly contractByPort: ReadonlyMap<string, AssetSymbolId>;
  readonly semanticByBone: ReadonlyMap<string, string>;
  readonly socketByPort: ReadonlyMap<string, TypedSocketBinding>;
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

const negNum = (e: AssetNumberValue): AssetNumberValue =>
  assetNumberValue(assetExactNumber(-e.value.numerator, e.value.denominator, e.value.unit));

const negMask = (
  vec: AssetVectorValue,
  mask: readonly [boolean, boolean, boolean],
): AssetVectorValue =>
  assetVectorValue(
    vec.values.map((v, i) => (mask[i] ? negNum(v) : v)),
    vec.type,
  );

const mirrorSpanX = (origin: AssetVectorValue, span: AssetNumberValue): AssetVectorValue =>
  origin.values.length !== 3
    ? negMask(origin, [true, false, false])
    : assetVectorValue(
        [
          negNum(assetNumberValue(addExact(origin.values[0]!.value, span.value))),
          origin.values[1]!,
          origin.values[2]!,
        ],
        origin.type,
      );

const propValue = (props: readonly InstantiatedGeometryProperty[], name: string) =>
  props.find((p) => p.name === name)?.value;

const mirrorAt = (
  v: AssetVectorValue,
  node: InstantiatedGeometryNode,
  size: AssetVectorValue | undefined,
): AssetValue => {
  if (node.kind === 'plane') {
    const reflected = negMask(v, [true, false, false]);
    const u = propValue(node.properties, 'u_axis');
    if (u?.kind !== 'vector' || !size) return reflected;
    const w = size.values[0]!.value;
    return assetVectorValue(
      reflected.values.map((e, i) => {
        const f = i === 0 ? negNum(u.values[i]!).value : u.values[i]!.value;
        return assetNumberValue(
          addExact(
            e.value,
            assetExactNumber(
              f.numerator * w.numerator,
              f.denominator * w.denominator,
              e.value.unit,
            ),
          ),
        );
      }),
      reflected.type,
    );
  }
  if (BOX_KINDS.has(node.kind) && size?.values.length === 3) return mirrorSpanX(v, size.values[0]!);
  const height = propValue(node.properties, 'height');
  return node.kind === 'cylinder' &&
    node.axis === 'x' &&
    height?.kind === 'number' &&
    height.value.unit === 'unit'
    ? mirrorSpanX(v, height)
    : negMask(v, [true, false, false]);
};

const swapEastWest = <T extends string | undefined>(v: T): T =>
  (v === 'east' ? 'west' : v === 'west' ? 'east' : v) as T;

const reflectCollision = (
  node: InstantiatedGeometryNode,
  size?: AssetVectorValue,
): InstantiatedGeometryNode['collision'] => {
  if (!node.collision) return;
  const height = propValue(node.properties, 'height');
  const span =
    size?.values[0]?.value ??
    (node.axis === 'x' && height?.kind === 'number' ? height.value : undefined);
  const width = span ? Number(span.numerator) / Number(span.denominator) : 0;
  return node.collision.map(({ from, to }) => ({
    from: [width - to[0], from[1], from[2]],
    to: [width - from[0], to[1], to[2]],
  }));
};

const mirrorNode = (
  node: InstantiatedGeometryNode,
  mirroredId: string,
  span: SourceSpan,
): InstantiatedGeometryNode => {
  const rawSize = propValue(node.properties, 'size');
  const size = rawSize?.kind === 'vector' ? rawSize : undefined;
  let properties: InstantiatedGeometryProperty[] = node.properties.map((p) => {
    const v = p.value;
    let value: AssetValue = v;
    if (v.kind === 'vector') {
      if (p.name === 'rotate' || (node.kind === 'plane' && p.name === 'u_axis'))
        value = negMask(v, [false, true, true]);
      else if (p.name === 'pivot' || p.name === 'offset' || p.name === 'v_axis')
        value = negMask(v, [true, false, false]);
      else if (p.name === 'at') value = mirrorAt(v, node, size);
    }
    return { name: p.name, value, span: p.span };
  });
  if (node.kind === 'cylinder' && node.axis === 'x') {
    const [r, rTop] = [
      propValue(node.properties, 'radius'),
      propValue(node.properties, 'radius_top'),
    ];
    if (
      r?.kind === 'number' &&
      r.value.unit === 'unit' &&
      rTop?.kind === 'number' &&
      rTop.value.unit === 'unit'
    )
      properties = properties.map((p) =>
        p.name === 'radius'
          ? { ...p, value: rTop }
          : p.name === 'radius_top'
            ? { ...p, value: r }
            : p,
      );
  }
  const hasUvMirror = BOX_KINDS.has(node.kind) || node.kind === 'plane';
  const slope = swapEastWest(node.slope);
  const children = node.children.map((child) => {
    const slash = child.id.lastIndexOf('/');
    const suffix = swapEastWest(slash >= 0 ? child.id.slice(slash + 1) : child.id);
    return { ...child, id: `${mirroredId}/${suffix}` };
  });
  return {
    kind: node.kind,
    id: mirroredId,
    collision: reflectCollision(node, size),
    attachmentBoneId: node.attachmentBoneId,
    properties,
    surface: node.surface,
    children,
    ...(hasUvMirror ? { uvMirrorX: !(node.uvMirrorX === true) } : {}),
    ...(node.axis !== undefined ? { axis: node.axis } : {}),
    ...(slope !== undefined ? { slope } : {}),
    sourcePath: node.sourcePath,
    span,
  };
};

const resolveSurface = (
  ctx: GeometryWalkContext,
  port: string,
  chart: string,
  span: SourceSpan,
  prefix: string,
): InstantiatedGeometrySurface | null => {
  const surface = ctx.surfaceBindings[port];
  if (!surface || !ctx.session.hir.surfaces[surface.key]) {
    ctx.session.issue(
      ctx.path,
      span,
      'asset.missing-surface-binding',
      `${prefix} "${port}" has no concrete binding.`,
    );
    return null;
  }
  return { port, chart, surface, span };
};

const registerNodeId = (
  ctx: GeometryWalkContext,
  id: string,
  span: SourceSpan,
  kind: InstantiatedGeometryNode['kind'],
): void => {
  if (ctx.session.nodeIds.has(id))
    ctx.session.issue(
      ctx.path,
      span,
      'asset.duplicate-emitted-id',
      `Instantiated node id "${id}" is not unique.`,
    );
  ctx.session.nodeIds.add(id);
  ctx.session.ledger.use(kind === 'face' ? 'faces' : 'nodes', ctx.path, span);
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
  if (bound !== undefined) return instantiateStatements(ctx, stmt.statements, bound, nextPath, out);
  const id = [ctx.instanceId, ...nextPath].join('/');
  registerNodeId(ctx, id, stmt.span, stmt.keyword);
  const properties: InstantiatedGeometryProperty[] = [];
  let surface: InstantiatedGeometrySurface | null = null;
  const childBlocks: TypedGeometryBlock[] = [];
  let mirrorBind: Extract<
    TypedGeometryStatement,
    { readonly kind: 'typed-geometry-mirror' }
  > | null = null;
  const opts: Record<string, string> = {};
  for (const childStmt of stmt.statements) {
    if (childStmt.kind === 'typed-geometry-block') childBlocks.push(childStmt);
    else if (childStmt.kind === 'typed-geometry-mirror') mirrorBind ??= childStmt;
    else if (childStmt.kind === 'typed-geometry-option') opts[childStmt.name] ??= childStmt.value;
    else if (childStmt.kind === 'typed-geometry-surface-bind')
      surface ??= resolveSurface(
        ctx,
        childStmt.surfacePort,
        childStmt.chart,
        childStmt.span,
        'Geometry surface port',
      );
    else {
      const res = evaluateAssetExpression(childStmt.expression, ctx.environment, childStmt.type);
      if (res.ok) properties.push({ name: childStmt.name, value: res.value, span: childStmt.span });
      else
        for (const item of res.diagnostics)
          ctx.session.issue(ctx.path, item.span, item.code, item.message);
    }
  }
  const children: InstantiatedGeometryNode[] = [];
  instantiateStatements(
    ctx,
    childBlocks,
    stmt.keyword === 'bone' ? id : attachment,
    nextPath,
    children,
  );
  const node: InstantiatedGeometryNode = {
    collision: stmt.collision,
    ...(stmt.patches ? { patches: stmt.patches } : {}),
    kind: stmt.keyword,
    id,
    attachmentBoneId: attachment,
    properties,
    surface,
    children,
    ...(opts.axis !== undefined ? { axis: opts.axis as 'x' | 'y' | 'z' } : {}),
    ...(opts.slope !== undefined
      ? { slope: opts.slope as 'north' | 'south' | 'east' | 'west' }
      : {}),
    sourcePath: ctx.path,
    span: stmt.span,
  };
  out.push(node);
  if (!mirrorBind) return;
  const mirroredId = [ctx.instanceId, ...lexicalPath, mirrorBind.targetId].join('/');
  try {
    const mirrored = mirrorNode(node, mirroredId, mirrorBind.span);
    registerNodeId(ctx, mirroredId, mirrorBind.span, node.kind);
    for (const child of mirrored.children) registerNodeId(ctx, child.id, child.span, child.kind);
    out.push(mirrored);
  } catch (error) {
    if (!(error instanceof AssetValueNumericLimitError)) throw error;
    ctx.session.issue(ctx.path, mirrorBind.span, 'asset.value.rational-limit', error.message);
  }
};

const instantiateStatements = (
  ctx: GeometryWalkContext,
  statements: readonly TypedGeometryStatement[],
  attachment: string | null,
  lexicalPath: readonly string[],
  out: InstantiatedGeometryNode[],
): void => {
  for (const stmt of statements)
    if (stmt.kind === 'typed-geometry-block')
      instantiateBlock(ctx, stmt, attachment, lexicalPath, out);
};

// ── Socket connection placement & motion frame mapping ───────────────────────────────────────

interface ResolvedSocketEndpoint {
  readonly geometryBoneId: string;
  readonly frame: AssetExactFrame;
  readonly socketRole: AssetSymbolId['socketRole'];
}

const resolveProvider = (
  conn: TypedAssetAssembly['connections'][number],
  rig: TypedRigContract,
  byId: ReadonlyMap<string, InstantiatedComponentInstance>,
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
  placements: ReadonlyMap<string, AssetExactFrame>,
  endpointOf: (inst: InstantiatedComponentInstance, port: string) => ResolvedSocketEndpoint | null,
) => {
  if (conn.fromInstance === 'skeleton') {
    const socket = rig.sockets[conn.fromPort];
    const jointWorld = socket ? skeletonWorld.get(socket.joint) : undefined;
    const providerWorld =
      socket && jointWorld ? composeAssetFrames(jointWorld, socket.frame) : null;
    return providerWorld
      ? { providerWorld, providerLocal: socket!.frame, parentBoneId: socket!.joint }
      : null;
  }
  const provider = byId.get(conn.fromInstance);
  const provided = provider ? endpointOf(provider, conn.fromPort) : null;
  const ownerWorld =
    (provided ? skeletonWorld.get(provided.geometryBoneId) : undefined) ??
    (provider ? placements.get(provider.id) : undefined);
  const providerWorld =
    provided && ownerWorld ? composeAssetFrames(ownerWorld, provided.frame) : null;
  return providerWorld
    ? { providerWorld, providerLocal: provided!.frame, parentBoneId: provided!.geometryBoneId }
    : null;
};

const placeConnections = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
  instances: readonly InstantiatedComponentInstance[],
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
) => {
  const rig = session.hir.skeletons[asset.skeleton.key]!.rig;
  const byId = new Map(instances.map((i) => [i.id, i]));
  const placements = new Map(
    instances.filter((i) => i.placementAuthority === 'rig').map((i) => [i.id, i.placement]),
  );
  const outgoing = new Map<string, TypedAssetAssembly['connections'][number][]>();
  for (const edge of asset.connections) {
    let bucket = outgoing.get(edge.fromInstance);
    if (!bucket) outgoing.set(edge.fromInstance, (bucket = []));
    bucket.push(edge);
  }
  const endpointOf = (
    instance: InstantiatedComponentInstance,
    port: string,
  ): ResolvedSocketEndpoint | null => {
    const binding = session.componentBindings.get(instance.component.key)!;
    const socket = binding.socketByPort.get(port);
    if (!socket) return null;
    return {
      geometryBoneId:
        binding.semanticByBone.get(socket.geometryBone) ?? `${instance.id}/${socket.geometryBone}`,
      frame: socket.frame,
      socketRole: binding.contractByPort.get(port)!.socketRole,
    };
  };
  const pending = new Set(asset.connections);
  const connections: InstantiatedSocketConnection[] = [];
  const ready = ['skeleton', ...placements.keys()];
  for (const providerName of ready) {
    const edges = outgoing.get(providerName);
    if (!edges) continue;
    outgoing.delete(providerName);
    for (const conn of edges) {
      const { toInstance, toPort } = conn;
      const target = byId.get(toInstance);
      const required = target ? endpointOf(target, toPort) : null;
      const provider = resolveProvider(conn, rig, byId, skeletonWorld, placements, endpointOf);
      if (!provider || !required) continue;
      pending.delete(conn);
      const inverse = invertAssetFrame(required.frame);
      const parentPlacement = inverse && composeAssetFrames(provider.providerLocal, inverse);
      const placement = inverse && composeAssetFrames(provider.providerWorld, inverse);
      if (!parentPlacement || !placement) {
        session.issue(
          session.hir.rootPath,
          conn.span,
          'asset.connection-frame',
          'Socket connection frames cannot be composed exactly.',
        );
        continue;
      }
      if (!placements.has(toInstance)) ready.push(toInstance);
      placements.set(toInstance, placement);
      connections.push({
        id: `${conn.fromInstance}.${conn.fromPort}->${toInstance}.${toPort}`,
        fromInstance: conn.fromInstance,
        fromPort: conn.fromPort,
        toInstance,
        toPort,
        role: required.socketRole,
        targetBoneId: required.geometryBoneId,
        parentBoneId: provider.parentBoneId,
        parentPlacement,
        span: conn.span,
      });
    }
  }
  for (const conn of pending)
    session.issue(
      session.hir.rootPath,
      conn.span,
      'asset.connection-order',
      'Socket connection cannot resolve a provider placement.',
    );
  connections.sort((a, b) => compareText(a.id, b.id));
  return {
    instances: instances.map((i) => ({ ...i, placement: placements.get(i.id) ?? i.placement })),
    connections,
  };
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
  return changed ?? items;
};

const AXIS_NAMES = ['x', 'y', 'z'] as const;

const createFrameMapping = (rig: TypedRigContract, skeleton: TypedSkeleton) => {
  const cache = new Map<string, { index: number; sign: number }[]>();
  return (target: string) => {
    const known = cache.get(target);
    if (known) return known;
    const [semantic, concrete] = [rig.joints[target]?.frame, skeleton.binds[target]];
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
      value.values.every((v) => v.type === assetVectorDescriptor(value.type)?.component) &&
      map.every(({ index, sign }, i) => index === i && (property === 'scale' || sign === 1))
    )
      return key;
    const values = map.map(({ index, sign }) => {
      const input = value.values[index]!;
      return sign === 1 || property === 'scale' ? input : negNum(input);
    });
    return { ...key, value: assetVectorValue(values, value.type) };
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
    return keyframes === track.keyframes ? track : { ...track, keyframes };
  });
  const waves = bindList(layer.waves, (wave) => {
    const map = mapping(wave.target);
    const i = map.findIndex(({ index }) => AXIS_NAMES[index] === wave.axis);
    if (i < 0) return wave;
    const axis = AXIS_NAMES[i]!;
    const scale = wave.property === 'scale' ? wave.scale : wave.scale * map[i]!.sign;
    return axis === wave.axis && scale === wave.scale ? wave : { ...wave, axis, scale };
  });
  for (const { poseId, span } of layer.poseKeys) {
    const count = poseCounts.get(poseId);
    if (count === undefined) throw new TypeError('Typed pose key has no resolved pose.');
    session.ledger.use('motionKeys', sourcePath, span, count);
  }
  return tracks === layer.tracks && waves === layer.waves ? layer : { ...layer, tracks, waves };
};

const buildInstantiatedMotions = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
): InstantiatedAssetIr['motions'] => {
  const skeleton = session.hir.skeletons[asset.skeleton.key]!;
  const mapping = createFrameMapping(skeleton.rig, skeleton);
  return asset.motions.map((symbol) => {
    const motion = session.hir.motions[symbol.key]!;
    const sourcePath = session.pathFor(motion.symbol);
    const counts = new Map<string, number>();
    const poses = bindList(motion.poses, (pose) => {
      const entries = bindList(pose.entries, (entry) =>
        bindMotionValue(mapping, session.issue, sourcePath, entry, entry),
      );
      counts.set(pose.id, new Set(entries.map((e) => `${e.target}:${e.property}`)).size);
      return entries === pose.entries ? pose : { ...pose, entries };
    });
    return {
      ...bindMotionLayer(motion, mapping, session, sourcePath, counts),
      ...(motion.source?.kind === 'chain' && {
        source: {
          ...motion.source,
          joints: motion.source.joints.filter((id) => skeleton.binds[id]),
        },
      }),
      sourcePath,
      poses,
      layers: bindList(motion.layers, (layer) =>
        bindMotionLayer(layer, mapping, session, sourcePath, counts),
      ),
    };
  });
};

// ── Bones, instances, surfaces & top-level instantiation ─────────────────────────────────────

interface BoneBuildContext {
  readonly session: InstantiationSession;
  readonly rig: TypedRigContract;
  readonly skeleton: TypedSkeleton;
  readonly path: string;
  readonly world: Map<string, AssetExactFrame>;
  readonly layouts: Map<string, AssetExactFrame>;
  readonly active: Set<string>;
}

const addBone = (id: string, ctx: BoneBuildContext): AssetExactFrame | null => {
  const known = ctx.world.get(id);
  if (known !== undefined) return known;
  const [joint, local] = [ctx.rig.joints[id], ctx.skeleton.binds[id]];
  if (!joint || !local || ctx.active.has(id)) return null;
  ctx.active.add(id);
  const parentWorld = joint.parent === null ? identityTypedFrame() : addBone(joint.parent, ctx);
  const parentOrigin =
    joint.parent === null
      ? identityTypedFrame().origin
      : (ctx.layouts.get(joint.parent)?.origin ?? null);
  const restFrame = parentWorld ? composeAssetFrames(parentWorld, local) : null;
  const layout =
    joint.parent === null
      ? restFrame
      : parentOrigin
        ? composeAssetFrames({ ...identityTypedFrame(), origin: parentOrigin }, local)
        : null;
  ctx.active.delete(id);
  if (!restFrame || !layout) {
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
  ctx.layouts.set(id, layout);
  return restFrame;
};

const buildInstance = (
  session: InstantiationSession,
  use: TypedAssetAssembly['uses'][number],
): InstantiatedComponentInstance | null => {
  const component = session.hir.components[use.component.key];
  if (!component) return null;
  const componentPath = session.pathFor(component.symbol);
  session.ledger.use('instances', session.hir.rootPath, use.span);
  const surfaceBindings = Object.create(null) as Record<string, AssetSymbolId>;
  for (const [port, symbol] of Object.entries(use.portBindings))
    if (session.hir.surfaces[symbol.key]) surfaceBindings[port] = symbol;
  const { placementAuthority, semanticByBone } = (() => {
    let entry = session.componentBindings.get(component.symbol.key);
    if (!entry) {
      const contracts = new Map<string, AssetSymbolId>();
      let authority: ComponentBindingIndex['placementAuthority'] = 'socket';
      for (const port of component.ports) {
        if (port.domain === 'socket') contracts.set(port.id, port.type);
        if (port.domain === 'rig' && port.direction === 'requires') authority = 'rig';
      }
      entry = {
        placementAuthority: authority,
        contractByPort: contracts,
        semanticByBone: new Map(component.jointBindings.map((j) => [j.geometryBone, j.rigJoint])),
        socketByPort: new Map(component.socketBindings.map((b) => [b.port, b])),
      };
      session.componentBindings.set(component.symbol.key, entry);
    }
    return entry;
  })();
  const geometry: InstantiatedGeometryNode[] = [];
  instantiateStatements(
    {
      session,
      path: componentPath,
      instanceId: use.id,
      environment: new Map(Object.entries(use.parameters)),
      surfaceBindings,
      jointBindings: semanticByBone,
    },
    component.geometry.statements,
    null,
    [],
    geometry,
  );
  return {
    id: use.id,
    component: component.symbol,
    placementAuthority,
    placement: identityTypedFrame(),
    parameters: use.parameters,
    geometry,
    sourcePath: session.hir.rootPath,
    span: use.span,
  };
};

const collectSelectedSurfaces = (
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
): readonly InstantiatedSurfaceBinding[] => {
  const selected = new Map<string, InstantiatedSurfaceBinding>();
  for (const use of asset.uses) {
    for (const symbol of Object.values(use.portBindings)) {
      const surface = hir.surfaces[symbol.key];
      const contract = surface ? hir.surfaceContracts[surface.contract.key] : undefined;
      if (!surface || !contract || selected.has(symbol.key)) continue;
      selected.set(symbol.key, {
        surface: symbol,
        contract: contract.symbol,
        material: surface.material,
        charts: Object.keys(contract.charts).sort(compareText),
        span: surface.span,
      });
    }
  }
  return [...selected.values()].sort((a, b) => compareText(a.surface.key, b.surface.key));
};

const createSession = (
  hir: TypedAssetHir,
  diagnostics: AssetDiagnostic[],
): InstantiationSession => {
  const modulePaths = new Map(Object.entries(hir.modules).map(([key, mod]) => [key, mod.path]));
  const issue = (path: string, span: SourceSpan, code: string, message: string): void => {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) throw new AssetBudgetAbort();
    diagnostics.push(freeze({ severity: 'error', code, message, path, span }));
  };
  const ledger = createLedger(issue);
  return {
    hir,
    diagnostics,
    ledger,
    componentBindings: new Map(),
    nodeIds: new Set(),
    pathFor: (sym) => modulePaths.get(sym.modulePath) ?? hir.rootPath,
    issue,
  };
};

const resolveRootAsset = (session: InstantiationSession) => {
  const { hir, issue } = session;
  const rootKeys = new Set(
    Object.entries(hir.modules)
      .filter(([, m]) => m.path === hir.rootPath)
      .map(([k]) => k),
  );
  const matches = Object.values(hir.assets).filter((a) => rootKeys.has(a.symbol.modulePath));
  const asset = matches.length === 1 ? matches[0]! : null;
  if (!asset || asset.settings.forward === null) {
    const owner = asset ?? Object.values(hir.assets)[0];
    if (!owner) throw new TypeError('Typed HIR has no selected root asset span.');
    issue(
      session.pathFor(owner.symbol),
      owner.span,
      'asset.root-entry',
      'Typed HIR must contain one selected root asset.',
    );
    throw new AssetBudgetAbort();
  }
  const skeleton = hir.skeletons[asset.skeleton.key];
  const rig = skeleton?.rig;
  if (!skeleton || !rig) {
    issue(
      session.pathFor(asset.symbol),
      asset.span,
      'asset.missing-skeleton',
      'Selected asset requires a complete typed skeleton and rig.',
    );
    throw new AssetBudgetAbort();
  }
  return { asset, skeleton, rig, forward: asset.settings.forward };
};

export const instantiateAsset = (hir: TypedAssetHir): AssetInstantiationResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const session = createSession(hir, diagnostics);
  try {
    const { asset, skeleton, rig, forward } = resolveRootAsset(session);
    const boneCtx: BoneBuildContext = {
      session,
      rig,
      skeleton,
      path: session.pathFor(rig.symbol),
      world: new Map(),
      layouts: new Map(),
      active: new Set(),
    };
    for (const id of Object.keys(rig.joints).sort(compareText)) addBone(id, boneCtx);
    const rawInstances = asset.uses.flatMap((use) => buildInstance(session, use) ?? []);
    const placed = placeConnections(session, asset, rawInstances, boneCtx.world);
    const ir: InstantiatedAssetIr = {
      asset: asset.symbol,
      settings: {
        density: asset.settings.density,
        forward,
        profile: asset.settings.profile,
        ...(asset.settings.budgetProfile && { budgetProfile: asset.settings.budgetProfile }),
        ...(asset.settings.crowd === true
          ? { crowd: true, crowdFps: asset.settings.crowdFps ?? 30 }
          : {}),
      },
      rig: rig.symbol,
      skeleton: skeleton.symbol,
      boneLayouts: boneCtx.layouts,
      instances: placed.instances,
      surfaces: collectSelectedSurfaces(hir, asset),
      connections: placed.connections,
      actions: asset.actions,
      motions: buildInstantiatedMotions(session, asset),
      ...(asset.states ? { states: asset.states } : {}),
      ...(asset.hitzones?.length ? { hitzones: asset.hitzones } : {}),
      motionKeysUsed: session.ledger.used('motionKeys'),
    };
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return { ok: true, ir };
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return abortResult(diagnostics);
  }
};
