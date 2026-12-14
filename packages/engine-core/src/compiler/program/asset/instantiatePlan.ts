import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../../project/source/contract';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import {
  type AssetSymbolId,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedMotion,
  type TypedMotionTrack,
  type TypedPoseKey,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedWaveBinding,
} from './contract';
import { ASSET_BUDGET, AssetBudgetAbort } from './budgets';
import { composeAssetFrames, invertAssetFrame, type AssetExactFrame } from './frame';
import {
  type AssetBudgetDimension,
  type AssetBudgetLedger,
  type InstantiatedComponentInstance,
  type InstantiatedMotion,
  type InstantiatedMotionChannel,
  type InstantiatedMotionKey,
  type InstantiatedMotionLayer,
  type InstantiatedPose,
  type InstantiatedPoseEntry,
  type InstantiatedPoseKey,
  type InstantiatedSocketConnection,
  type InstantiatedSocketEndpoint,
  type InstantiatedSurfaceBinding,
  type InstantiatedWaveBinding,
} from './ir';
import {
  assetExactNumber,
  assetNumberValue,
  assetVectorValue,
  type AssetVectorValue,
} from './value/contract';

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

const endpoint = (
  session: InstantiationSession,
  instance: InstantiatedComponentInstance,
  port: string,
): InstantiatedSocketEndpoint | null => {
  const index = session.componentBindings.get(instance.component.key)!.endpointByPort.get(port);
  return index === undefined ? null : instance.socketEndpoints[index]!;
};

interface ProviderPlacement {
  readonly providerWorld: AssetExactFrame;
  readonly providerLocal: AssetExactFrame;
  readonly parentBoneId: string;
}

const resolveProviderPlacement = (
  session: InstantiationSession,
  connection: TypedAssetAssembly['connections'][number],
  byId: ReadonlyMap<string, InstantiatedComponentInstance>,
  rig: TypedRigContract,
  skeletonWorld: ReadonlyMap<string, AssetExactFrame>,
  placements: ReadonlyMap<string, AssetExactFrame>,
): ProviderPlacement | null => {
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
  const provided = provider === undefined ? null : endpoint(session, provider, connection.fromPort);
  const placement = provider === undefined ? undefined : placements.get(provider.id);
  const semanticWorld = provided === null ? undefined : skeletonWorld.get(provided.geometryBoneId);
  const ownerWorld = semanticWorld ?? placement;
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
  const required = target === undefined ? null : endpoint(session, target, toPort);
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

export const placeConnections = (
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
    instances
      .filter((instance) => instance.placementAuthority === 'rig')
      .map((instance) => [instance.id, instance.placement]),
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
      ) {
        pending.delete(edge);
      }
    }
  }
  for (const connection of pending) {
    session.issue(
      session.hir.rootPath,
      connection.span,
      'asset.connection-order',
      'Socket connection cannot resolve a provider placement.',
    );
  }
  const placedInstances = instances.map((instance) =>
    freeze({ ...instance, placement: placements.get(instance.id) ?? instance.placement }),
  );
  connections.sort((left, right) => compareText(left.id, right.id));
  return freeze({ instances: freeze(placedInstances), connections: freeze(connections) });
};

const axisDot = (left: readonly number[], right: readonly number[]): -1 | 0 | 1 =>
  (left[0]! * right[0]! + left[1]! * right[1]! + left[2]! * right[2]!) as -1 | 0 | 1;

const mapMotionVector = (
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  source: AssetVectorValue,
  target: string,
  property: InstantiatedMotionChannel['property'],
): AssetVectorValue | null => {
  const semantic = rig.joints[target]?.frame;
  const concrete = skeleton.binds[target];
  if (semantic === undefined || concrete === undefined) return null;
  const semanticAxes = [semantic.xAxis, semantic.yAxis, semantic.zAxis];
  const concreteAxes = [concrete.xAxis, concrete.yAxis, concrete.zAxis];
  try {
    const values = concreteAxes.map((targetAxis) => {
      const sourceIndex = semanticAxes.findIndex(
        (sourceAxis) => axisDot(targetAxis, sourceAxis) !== 0,
      );
      const coefficient = axisDot(targetAxis, semanticAxes[sourceIndex]!);
      const input = source.values[sourceIndex]!.value;
      return assetNumberValue(
        assetExactNumber(
          input.numerator * BigInt(property === 'scale' ? Math.abs(coefficient) : coefficient),
          input.denominator,
          input.unit,
        ),
      );
    });
    return assetVectorValue(values, source.type);
  } catch {
    return null;
  }
};

const lowerMotionVector = (
  session: InstantiationSession,
  path: string,
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  channel: Pick<TypedMotionTrack, 'target' | 'property'>,
  key: { readonly value: AssetVectorValue; readonly span: SourceSpan },
) => {
  const value = mapMotionVector(rig, skeleton, key.value, channel.target, channel.property);
  if (value === null)
    session.issue(
      path,
      key.span,
      'asset.motion-frame-map',
      `Motion key cannot map semantic joint "${channel.target}" into its skeleton frame.`,
    );
  return value;
};

const lowerTrackList = (
  session: InstantiationSession,
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  motionSymbol: AssetSymbolId,
  path: string,
  tracks: readonly TypedMotionTrack[],
): readonly InstantiatedMotionChannel[] =>
  freeze(
    tracks.map((track) => {
      const keys: InstantiatedMotionKey[] = [];
      for (const key of track.keyframes) {
        session.ledger.use('motionKeys', path, key.span);
        const value = lowerMotionVector(session, path, rig, skeleton, track, key);
        if (value === null) continue;
        keys.push(
          freeze({
            time: key.time,
            value,
            interpolation: key.interpolation,
            curve: key.curve,
            span: key.span,
          }),
        );
      }
      return freeze({
        id: `${motionSymbol.name}:${track.target}:${track.property}`,
        targetBoneId: track.target,
        property: track.property,
        keys: freeze(keys),
        span: track.span,
      });
    }),
  );

const mapWaveAxis = (
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  wave: TypedWaveBinding,
): { readonly axis: 'x' | 'y' | 'z'; readonly sign: number } => {
  const semantic = rig.joints[wave.target]?.frame;
  const concrete = skeleton.binds[wave.target];
  if (semantic === undefined || concrete === undefined) return { axis: wave.axis, sign: 1 };
  const idx = wave.axis === 'x' ? 0 : wave.axis === 'y' ? 1 : 2;
  const semAxis = [semantic.xAxis, semantic.yAxis, semantic.zAxis][idx]!;
  const conAxes = [concrete.xAxis, concrete.yAxis, concrete.zAxis] as const;
  const targetIdx = conAxes.findIndex((axis) => axisDot(axis, semAxis) !== 0);
  if (targetIdx < 0) return { axis: wave.axis, sign: 1 };
  const coeff = axisDot(conAxes[targetIdx]!, semAxis);
  const axis = targetIdx === 0 ? 'x' : targetIdx === 1 ? 'y' : 'z';
  return { axis, sign: wave.property === 'scale' ? Math.abs(coeff) : coeff };
};

const lowerWaves = (
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  waves: readonly TypedWaveBinding[],
): readonly InstantiatedWaveBinding[] =>
  freeze(
    waves.map((wave) => {
      const mapped = mapWaveAxis(rig, skeleton, wave);
      return freeze({
        targetBoneId: wave.target,
        property: wave.property,
        axis: mapped.axis,
        spec: wave.spec,
        scale: wave.scale * mapped.sign,
        span: wave.span,
      });
    }),
  );

const poseChannelCount = (pose: InstantiatedPose): number => {
  // Baking stores one value per joint property, even if authored more than once.
  const channels = new Set<string>();
  for (const entry of pose.entries) channels.add(`${entry.targetBoneId}:${entry.property}`);
  return channels.size;
};

const lowerInstantiatedPose = (
  session: InstantiationSession,
  path: string,
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  pose: TypedMotion['poses'][number],
): InstantiatedPose =>
  freeze({
    id: pose.id,
    entries: freeze(
      pose.entries.flatMap((entry): InstantiatedPoseEntry[] => {
        const mapped = lowerMotionVector(session, path, rig, skeleton, entry, entry);
        if (!mapped) return [];
        const { target: targetBoneId, property, span } = entry;
        return [freeze({ targetBoneId, property, value: mapped, span })];
      }),
    ),
    span: pose.span,
  });

const lowerInstantiatedMotion = (
  session: InstantiationSession,
  rig: TypedRigContract,
  skeleton: TypedSkeleton,
  motion: TypedMotion,
): InstantiatedMotion => {
  const path = session.pathFor(motion.symbol);
  const poses = freeze(
    motion.poses.map((p) => lowerInstantiatedPose(session, path, rig, skeleton, p)),
  );
  const counts = new Map(poses.map((pose) => [pose.id, poseChannelCount(pose)]));
  const lowerPoseKeys = (keys: readonly TypedPoseKey[]): readonly InstantiatedPoseKey[] =>
    freeze(
      keys.map(({ time, poseId, curve, span }) => {
        const count = counts.get(poseId);
        if (count === undefined) throw new TypeError('Typed pose key has no resolved pose.');
        session.ledger.use('motionKeys', path, span, count);
        return freeze({ time, poseId, curve, span });
      }),
    );
  const channels = lowerTrackList(session, rig, skeleton, motion.symbol, path, motion.tracks);
  const poseKeys = lowerPoseKeys(motion.poseKeys);
  const layers: InstantiatedMotionLayer[] = motion.layers.map((layer) =>
    freeze({
      id: layer.id,
      mode: layer.mode,
      weight: layer.weight,
      mask: layer.mask,
      mirrorMode: layer.mirrorMode,
      gait: layer.gait,
      channels: lowerTrackList(session, rig, skeleton, motion.symbol, path, layer.tracks),
      waves: lowerWaves(rig, skeleton, layer.waves),
      poseKeys: lowerPoseKeys(layer.poseKeys),
      span: layer.span,
    }),
  );
  return freeze({
    symbol: motion.symbol,
    sourcePath: path,
    duration: motion.duration,
    fps: motion.fps,
    loop: motion.loop,
    ...(motion.purpose && { purpose: motion.purpose }),
    restRelative: motion.restRelative,
    channels,
    layers: freeze(layers),
    waves: lowerWaves(rig, skeleton, motion.waves),
    poses,
    poseKeys,
    iks: motion.iks,
    secondaries: motion.secondaries,
    combat: motion.combat,
    cues: motion.cues,
    ...(motion.expressions ? { expressions: motion.expressions } : {}),
    span: motion.span,
  });
};

export const buildMotions = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
): readonly InstantiatedMotion[] => {
  const skeleton = session.hir.skeletons[asset.skeleton.key]!;
  const rig = session.hir.rigs[skeleton.rig.key]!;
  return asset.motions.flatMap((symbol) => {
    const motion = session.hir.motions[symbol.key];
    return motion === undefined ? [] : [lowerInstantiatedMotion(session, rig, skeleton, motion)];
  });
};

export const collectSelectedSurfaces = (
  hir: TypedAssetHir,
  asset: TypedAssetAssembly,
): readonly InstantiatedSurfaceBinding[] => {
  const selectedSurfaces = new Map<string, InstantiatedSurfaceBinding>();
  for (const use of asset.uses) {
    for (const symbol of Object.values(use.portBindings)) {
      const surface = hir.surfaces[symbol.key];
      const contract =
        surface === undefined ? undefined : hir.surfaceContracts[surface.contract.key];
      if (surface === undefined || contract === undefined || selectedSurfaces.has(symbol.key))
        continue;
      selectedSurfaces.set(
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
  return freeze(
    [...selectedSurfaces.values()].sort((left, right) =>
      compareText(left.surface.key, right.surface.key),
    ),
  );
};
