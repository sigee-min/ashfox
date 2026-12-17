import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { jointBinding } from '../../../model/joint';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import type { SourceSpan } from '../../../project/source/contract';
import {
  AssetBudgetAbort,
  compareDiagnostics,
  type AssetInstantiationResult,
  type AssetSymbolId,
  type InstantiatedAssetIr,
  type InstantiatedBone,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
  type InstantiatedSocketConnection,
  type InstantiatedSocketEndpoint,
  type InstantiatedSurfaceBinding,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedComponent,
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
  composeAssetFrames,
  identityTypedFrame,
  invertAssetFrame,
  type AssetExactFrame,
} from './frame';
import {
  assetExactNumber,
  assetNumberValue,
  assetVectorDescriptor,
  assetVectorValue,
  isAssetNumberValueShape,
} from './value';

import {
  INSTANTIATION_LIMITS,
  InstantiationLedger,
  ComponentBindingIndex,
  InstantiationSession,
  GeometryWalkContext,
  instantiateStatements,
} from './instantiateGeom';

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
      : {
          providerWorld,
          providerLocal: socket.frame,
          parentBoneId: socket.joint,
        };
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
    : {
        providerWorld,
        providerLocal: provided.frame,
        parentBoneId: provided.geometryBoneId,
      };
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
  const index = {
    placementAuthority,
    contractByPort,
    semanticByBone,
    endpointByPort,
  };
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
    return freeze({
      ok: false,
      diagnostics: freeze([...diagnostics].sort(compareDiagnostics)),
    });
  }
};
