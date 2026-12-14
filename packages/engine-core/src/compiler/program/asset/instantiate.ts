import { jointBinding } from '../../../model/joint';
import { compareText } from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import type { SourceSpan } from '../../../project/source/contract';
import type { AssetDiagnostic } from '../../../project/program/asset/contract';
import { compareDiagnostics } from './diagnostics';
import {
  type AssetSymbolId,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedComponent,
  type TypedRigContract,
  type TypedSkeleton,
} from './contract';
import { AssetBudgetAbort } from './budgets';
import { composeAssetFrames, type AssetExactFrame } from './frame';
import { identityTypedFrame } from './hirFrames';
import { instantiateGeometry } from './instantiateGeom';
import {
  INSTANTIATION_LIMITS,
  InstantiationLedger,
  buildMotions,
  collectSelectedSurfaces,
  placeConnections,
  type ComponentBindingIndex,
  type InstantiationSession,
} from './instantiatePlan';
import {
  type AssetInstantiationResult,
  type InstantiatedBone,
  type InstantiatedComponentInstance,
  type InstantiatedSocketEndpoint,
} from './ir';

const rootAsset = (hir: TypedAssetHir): TypedAssetAssembly | null => {
  const rootKeys = new Set(
    Object.entries(hir.modules)
      .filter(([, module]) => module.path === hir.rootPath)
      .map(([key]) => key),
  );
  const matches = Object.values(hir.assets).filter((asset) =>
    rootKeys.has(asset.symbol.modulePath),
  );
  return matches.length === 1 ? matches[0]! : null;
};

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

const buildBones = (
  session: InstantiationSession,
  asset: TypedAssetAssembly,
): Readonly<{
  readonly bones: readonly InstantiatedBone[];
  readonly world: ReadonlyMap<string, AssetExactFrame>;
}> | null => {
  const skeleton = session.hir.skeletons[asset.skeleton.key];
  const rig = skeleton === undefined ? undefined : session.hir.rigs[skeleton.rig.key];
  if (skeleton === undefined || rig === undefined) return null;
  const ctx: BoneBuildContext = {
    session,
    rig,
    skeleton,
    path: session.pathFor(rig.symbol),
    bones: [],
    world: new Map<string, AssetExactFrame>(),
    active: new Set<string>(),
  };
  for (const id of Object.keys(rig.joints).sort(compareText)) addBone(id, ctx);
  ctx.bones.sort((left, right) => compareText(left.id, right.id));
  return freeze({ bones: freeze(ctx.bones), world: ctx.world });
};

// Every use emits endpoints in declaration order, so one port index serves all instances.
const indexBindings = (
  session: InstantiationSession,
  component: TypedComponent,
): ComponentBindingIndex => {
  const key = component.symbol.key;
  const cached = session.componentBindings.get(key);
  if (cached) return cached;
  const contractByPort = new Map<string, AssetSymbolId>();
  let placementAuthority: ComponentBindingIndex['placementAuthority'] = 'socket';
  for (const port of component.ports) {
    if (port.domain === 'socket') contractByPort.set(port.id, port.type);
    if (port.domain === 'rig' && port.direction === 'requires') placementAuthority = 'rig';
  }
  const semanticByBone = new Map<string, string>();
  for (const joint of component.jointBindings)
    semanticByBone.set(joint.geometryBone, joint.rigJoint);
  const endpointByPort = new Map<string, number>();
  component.socketBindings.forEach((binding, i) => endpointByPort.set(binding.port, i));
  const index = { placementAuthority, contractByPort, semanticByBone, endpointByPort };
  session.componentBindings.set(key, index);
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
  const environment = new Map(Object.entries(use.parameters));
  const { placementAuthority, contractByPort, semanticByBone } = indexBindings(session, component);
  const socketEndpoints: InstantiatedSocketEndpoint[] = component.socketBindings.map((binding) => {
    const semantic = semanticByBone.get(binding.geometryBone);
    return freeze({
      port: binding.port,
      geometryBoneId: semantic ?? `${use.id}/${binding.geometryBone}`,
      frame: binding.frame,
      contract: contractByPort.get(binding.port)!,
      sourcePath: componentPath,
      span: binding.span,
    });
  });
  return freeze({
    id: use.id,
    component: component.symbol,
    placementAuthority,
    placement: identityTypedFrame(),
    parameters: use.parameters,
    socketEndpoints: freeze(socketEndpoints),
    geometry: instantiateGeometry(
      session,
      component,
      semanticByBone,
      use.id,
      environment,
      freeze(surfaceBindings),
    ),
    sourcePath: session.hir.rootPath,
    span: use.span,
  });
};

const createSession = (
  hir: TypedAssetHir,
  diagnostics: AssetDiagnostic[],
): InstantiationSession => {
  const modulePaths = new Map(
    Object.entries(hir.modules).map(([key, module]) => [key, module.path]),
  );
  const pathFor = (symbol: AssetSymbolId): string =>
    modulePaths.get(symbol.modulePath) ?? hir.rootPath;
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
    pathFor,
    issue,
  });
};

const exactUnit = (n: { readonly numerator: bigint; readonly denominator: bigint }): number =>
  Number(n.numerator) / Number(n.denominator);

const collectRigSockets = (rig: NonNullable<TypedAssetHir['rigs'][string]>) =>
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
            exactUnit(s.frame.origin[0]),
            exactUnit(s.frame.origin[1]),
            exactUnit(s.frame.origin[2]),
          ] as const),
          xAxis: freeze([s.frame.xAxis[0], s.frame.xAxis[1], s.frame.xAxis[2]] as const),
          upAxis: freeze([s.frame.yAxis[0], s.frame.yAxis[1], s.frame.yAxis[2]] as const),
          zAxis: freeze([s.frame.zAxis[0], s.frame.zAxis[1], s.frame.zAxis[2]] as const),
        }),
      ),
  );

const buildAssetIr = (
  session: ReturnType<typeof createSession>,
  asset: NonNullable<ReturnType<typeof rootAsset>>,
  rig: NonNullable<TypedAssetHir['rigs'][string]>,
  skeleton: NonNullable<TypedAssetHir['skeletons'][string]>,
  bonePlan: NonNullable<ReturnType<typeof buildBones>>,
  placed: ReturnType<typeof placeConnections>,
  surfaces: ReturnType<typeof collectSelectedSurfaces>,
) =>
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
    bones: bonePlan.bones,
    chains: rig.chains,
    ikLimbs: rig.ikLimbs,
    anchors: rig.anchors,
    rigSockets: collectRigSockets(rig),
    instances: placed.instances,
    surfaces,
    connections: placed.connections,
    motions: freeze(buildMotions(session, asset)),
    ...(asset.hitzones && asset.hitzones.length > 0 ? { hitzones: asset.hitzones } : {}),
    budget: session.ledger.snapshot(),
  });

/** Instantiate one selected root asset. HIR and plans never escape the compiler. */
export const instantiateAsset = (hir: TypedAssetHir): AssetInstantiationResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const session = createSession(hir, diagnostics);
  try {
    const asset = rootAsset(hir);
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
    const bonePlan = buildBones(session, asset);
    if (skeleton === undefined || rig === undefined || bonePlan === null) {
      session.issue(
        session.pathFor(asset.symbol),
        asset.span,
        'asset.missing-skeleton',
        'Selected asset requires a complete typed skeleton and rig.',
      );
      throw new AssetBudgetAbort();
    }
    const rawInstances = asset.uses.flatMap((use) => buildInstance(session, use) ?? []);
    const placed = placeConnections(session, asset, rawInstances, bonePlan.world);
    const surfaces = collectSelectedSurfaces(hir, asset);
    const ir = buildAssetIr(session, asset, rig, skeleton, bonePlan, placed, surfaces);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({ ok: true, ir });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({ ok: false, diagnostics: freeze([...diagnostics].sort(compareDiagnostics)) });
  }
};
