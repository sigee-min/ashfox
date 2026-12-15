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
  type TypedMotionKey,
  type TypedPoseEntry,
  type TypedMotionLayer,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedWaveBinding,
} from './contract';
import { ASSET_BUDGET, AssetBudgetAbort } from './budgets';
import { composeAssetFrames, invertAssetFrame, type AssetExactFrame } from './frame';
import {
  type AssetBudgetDimension,
  type AssetBudgetLedger,
  type InstantiatedAssetIr,
  type InstantiatedComponentInstance,
  type InstantiatedSocketConnection,
  type InstantiatedSocketEndpoint,
  type InstantiatedSurfaceBinding,
} from './ir';
import {
  assetExactNumber,
  assetNumberValue,
  assetVectorValue,
  isAssetNumberValueShape,
  assetVectorDescriptor,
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

// Copy only the path to a changed (or rejected) value in the frozen HIR.
const bindList = <T>(items: readonly T[], bind: (item: T) => T | null): readonly T[] => {
  let changed: T[] | undefined;
  for (const [index, item] of items.entries()) {
    const bound = bind(item);
    if (bound !== item) changed ??= items.slice(0, index);
    if (bound !== null) changed?.push(bound);
  }
  return changed ? freeze(changed) : items;
};

const axes = (frame: AssetExactFrame) => [frame.xAxis, frame.yAxis, frame.zAxis];
const axisNames = ['x', 'y', 'z'] as const;

const frameMapping = (rig: TypedRigContract, skeleton: TypedSkeleton) => {
  const cache = new Map<string, { index: number; sign: number }[]>();
  return (target: string) => {
    const known = cache.get(target);
    if (known) return known;
    const semantic = rig.joints[target]?.frame;
    const concrete = skeleton.binds[target];
    if (!semantic || !concrete) return [];
    const source = axes(semantic);
    const mapping = axes(concrete).map((axis) => {
      const index = source.findIndex((a) => axisDot(axis, a) !== 0);
      return { index, sign: axisDot(axis, source[index]!) };
    });
    cache.set(target, mapping);
    return mapping;
  };
};

const bindWave = (mapping: ReturnType<typeof frameMapping>, wave: TypedWaveBinding) => {
  const map = mapping(wave.target);
  const i = map.findIndex(({ index }) => axisNames[index] === wave.axis);
  if (i < 0) return wave;
  const axis = axisNames[i]!;
  const scale = wave.property === 'scale' ? wave.scale : wave.scale * map[i]!.sign;
  return axis === wave.axis && scale === wave.scale ? wave : freeze({ ...wave, axis, scale });
};

const bindValue = <T extends TypedMotionKey | TypedPoseEntry>(
  mapping: ReturnType<typeof frameMapping>,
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
    )
      return key;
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

// One charge per distinct joint property for every base or layer reference.
const poseCost = (counts: ReadonlyMap<string, number>, id: string) => {
  const count = counts.get(id);
  if (count === undefined) throw new TypeError('Typed pose key has no resolved pose.');
  return count;
};

export const buildMotions = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
): InstantiatedAssetIr['motions'] => {
  const skeleton = session.hir.skeletons[asset.skeleton.key]!;
  const mapping = frameMapping(session.hir.rigs[skeleton.rig.key]!, skeleton);
  return asset.motions.map((symbol) => {
    const motion = session.hir.motions[symbol.key]!;
    const sourcePath = session.pathFor(motion.symbol);
    const counts = new Map<string, number>();
    const poses = bindList(motion.poses, (pose) => {
      const entries = bindList(pose.entries, (entry) =>
        bindValue(mapping, session.issue, sourcePath, entry, entry),
      );
      counts.set(pose.id, new Set(entries.map((e) => `${e.target}:${e.property}`)).size);
      return entries === pose.entries ? pose : freeze({ ...pose, entries });
    });
    const bindTrack = (track: TypedMotionTrack) => {
      const keyframes = bindList(track.keyframes, (key) => {
        session.ledger.use('motionKeys', sourcePath, key.span);
        return bindValue(mapping, session.issue, sourcePath, track, key);
      });
      return keyframes === track.keyframes ? track : freeze({ ...track, keyframes });
    };
    const bindLayer = <T extends TypedMotion | TypedMotionLayer>(layer: T): T => {
      const tracks = bindList(layer.tracks, bindTrack);
      const waves = bindList(layer.waves, (wave) => bindWave(mapping, wave));
      for (const { poseId, span } of layer.poseKeys) {
        session.ledger.use('motionKeys', sourcePath, span, poseCost(counts, poseId));
      }
      return tracks === layer.tracks && waves === layer.waves
        ? layer
        : freeze({ ...layer, tracks, waves });
    };
    return freeze({
      ...bindLayer(motion),
      sourcePath,
      poses,
      layers: bindList(motion.layers, bindLayer),
    });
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
