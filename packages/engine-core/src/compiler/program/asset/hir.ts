import { choices, compareText, declFailure } from '@ashfox/internal-contracts';
import { deepFreeze, freeze } from '../../../immutable';
import type {
  AssetAssemblyDecl,
  AssetAssemblyUse,
  AssetDiagnostic,
  AssetParamSetDecl,
  AssetQualifiedName,
} from '../../../project/program/asset/contract';
import type { ProgramExpr } from '../../../project/program/syntax/contract';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorkspaceCompilationClosure,
  WorkspaceCompilationFile,
} from '../../../project/workspace/closure';
import {
  ASSET_BUDGET,
  AssetBudgetAbort,
  compareDiagnostics,
  compileAndEvaluateHirExpression,
  directNames,
  nullRecord,
  type AssemblyContext,
  type AssemblyEntry,
  type AssemblyState,
  type AssetHirResult,
  type AssetIntegerValue,
  type AssetSymbolId,
  type AssetSymbolKind,
  type HirIssue,
  type TypedAssetAssembly,
  type TypedAssetHir,
  type TypedAssetModule,
  type TypedAssetUse,
  type TypedAssemblyConnection,
  type TypedComponent,
  type TypedHitZone,
  type TypedMotion,
  type TypedRigContract,
  type TypedSkeleton,
  type TypedSocketContract,
  type TypedSurface,
  type TypedSurfaceContract,
} from './ir';
import { assetExactNumber, assetNumberValue, type AssetValue } from './value';
import { toAssetCanonicalNumber } from './valueEval';

import { elaborateAssetDesigns } from './design';
import { buildComponent } from './hirComponent';
import { buildMotion } from './hirMotion';
import { buildRigContract, buildSkeleton, buildSocketContract } from './hirRig';
import { buildSurface, buildSurfaceContract, resolveStyles } from './hirSurface';

// ── Asset assembly builder ───────────────────────────────────────────────────────────────────

const DEFAULT_CROWD_FPS = 30;
const CROWD_FPS_BOUNDARY = {
  minimum: 1,
  maximum: 120,
  integral: true,
} as const;

const evalCrowdFps = (
  expr: ProgramExpr | null | undefined,
  path: string,
  issue: HirIssue,
): number => {
  if (expr === null || expr === undefined) return DEFAULT_CROWD_FPS;
  const fpsEval = compileAndEvaluateHirExpression(
    expr,
    'integer',
    new Map(),
    new Map(),
    path,
    issue,
  );
  if (fpsEval?.kind !== 'number') return DEFAULT_CROWD_FPS;
  const converted = toAssetCanonicalNumber(fpsEval.value, CROWD_FPS_BOUNDARY, expr.span);
  if (converted.ok) return converted.value;
  issue(
    path,
    expr.span,
    'asset.invalid-settings',
    'Asset settings crowd_fps must be an integer between 1 and 120.',
  );
  return DEFAULT_CROWD_FPS;
};

const buildAssemblySettings = (
  decl: AssetAssemblyDecl,
  path: string,
  issue: HirIssue,
): TypedAssetAssembly['settings'] => {
  const settings = decl.settings;
  const density = settings?.density
    ? compileAndEvaluateHirExpression(
        settings.density,
        'integer',
        new Map(),
        new Map(),
        path,
        issue,
      )
    : null;
  const validDensity =
    density?.kind === 'number' &&
    density.type === 'integer' &&
    density.value.numerator === 16n &&
    density.value.denominator === 1n;
  if (settings === null || !validDensity || settings.forward === null) {
    issue(
      path,
      decl.span,
      'asset.invalid-settings',
      'Asset assemblies require density = 16 and a horizontal forward direction.',
    );
  }
  const crowdEval = settings?.crowd
    ? compileAndEvaluateHirExpression(settings.crowd, 'bool', new Map(), new Map(), path, issue)
    : null;
  const crowd = crowdEval?.kind === 'boolean' && crowdEval.value;
  const crowdFps = evalCrowdFps(settings?.crowdFps, path, issue);
  return freeze({
    density: validDensity
      ? (density as AssetIntegerValue)
      : (assetNumberValue(assetExactNumber(0n, 1n, 'plain')) as AssetIntegerValue),
    forward: settings?.forward ?? null,
    profile: settings?.profile ?? null,
    ...(crowd ? { crowd: true, crowdFps } : {}),
  });
};

const qualifiedTarget = (expr: ProgramExpr): AssetQualifiedName | null => {
  if (expr.kind === 'name')
    return freeze({
      kind: 'qualified-name',
      segments: freeze(expr.value.split('.')),
      span: expr.span,
    });
  if (expr.kind === 'member' && expr.object.kind === 'name') {
    return freeze({
      kind: 'qualified-name',
      segments: freeze([...expr.object.value.split('.'), expr.member]),
      span: expr.span,
    });
  }
  return null;
};

const buildUseParameters = (
  context: AssemblyContext,
  state: AssemblyState,
  use: AssetAssemblyUse,
  component: TypedComponent,
  paramSets: readonly AssetParamSetDecl[],
) => {
  const parameters = nullRecord<AssetValue>();
  const seenParams = new Set<string>();
  for (const set of paramSets) {
    if (seenParams.has(set.id))
      context.issue(
        state.path,
        set.span,
        'asset.duplicate-parameter-set',
        'Component parameter "' + set.id + '" is set more than once.',
      );
    seenParams.add(set.id);
    const type = component.parameters[set.id];
    if (type === undefined) {
      context.issue(
        state.path,
        set.span,
        'asset.unknown-parameter',
        `Component use sets an undeclared parameter "${set.id}".`,
        undefined,
        choices(set.id, Object.keys(component.parameters)),
      );
      continue;
    }
    const val = compileAndEvaluateHirExpression(
      set.value,
      type,
      new Map(),
      new Map(),
      state.path,
      context.issue,
    );
    if (val !== null) parameters[set.id] = val;
  }
  for (const id of Object.keys(component.parameters)) {
    if (seenParams.has(id)) continue;
    const fallback = component.parameterDefaults?.[id];
    if (fallback !== undefined) parameters[id] = fallback;
    else
      context.issue(
        state.path,
        use.span,
        'asset.missing-parameter',
        'Component parameter "' + id + '" must be set exactly once.',
      );
  }
  return freeze(parameters);
};

const bindUsePort = (
  context: AssemblyContext,
  state: AssemblyState,
  binding: { port: string; target: AssetQualifiedName; span: SourceSpan },
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
  portBindings: Record<string, AssetSymbolId>,
): void => {
  const port = component.ports.find((p) => p.id === binding.port);
  if (!port) {
    context.issue(
      state.path,
      binding.span,
      'asset.unknown-port-binding',
      `Component binding names an undeclared port "${binding.port}".`,
      undefined,
      choices(
        binding.port,
        component.ports.map((p) => p.id),
      ),
    );
    return;
  }
  if (port.domain === 'socket') {
    context.issue(
      state.path,
      binding.span,
      'asset.socket-port-binding',
      'Socket ports are bound only by connect provider -> required statements.',
    );
    return;
  }
  if (port.direction !== 'requires') {
    context.issue(
      state.path,
      binding.span,
      'asset.provided-port-binding',
      'Provided component ports cannot be bound by an assembly use.',
    );
    return;
  }
  const target = context.resolve(
    state,
    binding.target,
    port.domain === 'rig' ? 'rig-contract' : 'surface',
  );
  if (!target) return;
  if (port.domain === 'rig') {
    if (target.symbol.key === skeleton.rig.key && target.symbol.key === port.type.key)
      portBindings[binding.port] = target.symbol;
    else
      context.issue(
        state.path,
        binding.span,
        'asset.port-binding-mismatch',
        'The bound rig must match both the component port type and the selected skeleton rig.',
      );
    return;
  }
  const surface = surfaces[target.symbol.key];
  if (surface !== undefined && surface.contract.key === port.type.key)
    portBindings[binding.port] = target.symbol;
  else
    context.issue(
      state.path,
      binding.span,
      'asset.port-binding-mismatch',
      'A component surface port must bind a concrete surface implementing its nominal contract.',
    );
};

const buildAssemblyUse = (
  context: AssemblyContext,
  state: AssemblyState,
  use: AssetAssemblyUse,
  component: TypedComponent,
  skeleton: TypedSkeleton,
  surfaces: Readonly<Record<string, TypedSurface>>,
  instances: Map<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >,
): TypedAssetUse => {
  if (instances.has(use.id))
    context.issue(
      state.path,
      use.span,
      'asset.duplicate-instance',
      'Component instance "' + use.id + '" is declared more than once.',
    );
  const portNames = new Set(component.ports.map((p) => p.id));
  const paramSets: AssetParamSetDecl[] = [];
  const portList: {
    port: string;
    target: AssetQualifiedName;
    span: SourceSpan;
  }[] = [];
  for (const entry of use.parameterSets) {
    if (!portNames.has(entry.id)) {
      paramSets.push(entry);
      continue;
    }
    const target = qualifiedTarget(entry.value);
    if (target === null)
      context.issue(
        state.path,
        entry.value.span,
        'asset.invalid-port-binding',
        'Component port binding "' + entry.id + '" requires a qualified symbol.',
      );
    else portList.push({ port: entry.id, target, span: entry.span });
  }
  const parameters = buildUseParameters(context, state, use, component, paramSets);
  const portBindings = nullRecord<AssetSymbolId>();
  const seenPorts = new Set<string>();
  for (const binding of portList) {
    if (seenPorts.has(binding.port))
      context.issue(
        state.path,
        binding.span,
        'asset.duplicate-port-binding',
        'Component port "' + binding.port + '" is bound more than once.',
      );
    seenPorts.add(binding.port);
    bindUsePort(context, state, binding, component, skeleton, surfaces, portBindings);
  }
  for (const port of component.ports) {
    if (port.direction === 'requires' && port.domain !== 'socket' && !seenPorts.has(port.id)) {
      context.issue(
        state.path,
        use.span,
        'asset.missing-port-binding',
        'Required component port "' + port.id + '" must be bound by the assembly.',
      );
    }
  }
  instances.set(use.id, { use, component });
  return freeze({
    component: component.symbol,
    id: use.id,
    parameters,
    portBindings: freeze(portBindings),
    span: use.span,
  });
};

const checkConnectionGraphAcyclic = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): void => {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) {
      context.issue(
        state.path,
        decl.span,
        'asset.socket-cycle',
        'Socket provider connections must not form a cycle.',
      );
      return;
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const next of edges.get(id) ?? []) visit(next);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of instances.keys()) visit(id);
};

const resolveConnectionSource = (
  from: readonly string[],
  instances: ReadonlyMap<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >,
  rig: TypedRigContract,
) => {
  if (from[0] === 'skeleton') {
    const socket = rig.sockets[from[1]!];
    return {
      sourceInstance: null,
      sourceType: socket?.contract,
      capacity: socket?.capacity,
      isSkeletonMissing: socket === undefined,
    };
  }
  const sourceInstance = instances.get(from[0]!) ?? null;
  const sourcePort = sourceInstance?.component.ports.find((p) => p.id === from[1]);
  const sourceType =
    sourcePort?.domain === 'socket' && sourcePort.direction === 'provides'
      ? sourcePort.type
      : undefined;
  return {
    sourceInstance,
    sourceType,
    capacity: sourcePort?.capacity,
    isSkeletonMissing: false,
  };
};

const buildAssemblyConnection = (
  context: AssemblyContext,
  state: AssemblyState,
  item: AssetAssemblyDecl['connections'][number],
  instances: ReadonlyMap<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >,
  rig: TypedRigContract,
  requiredConnected: Set<string>,
  providerUseCount: Map<string, number>,
  edges: Map<string, Set<string>>,
): TypedAssemblyConnection | null => {
  const from = item.from.segments;
  const to = item.to.segments;
  if (from.length !== 2 || to.length !== 2) {
    context.issue(
      state.path,
      item.span,
      'asset.invalid-connection',
      'Connections require provider.port -> required.port endpoints.',
    );
    return null;
  }
  const targetPort = instances.get(to[0]!)?.component.ports.find((p) => p.id === to[1]);
  if (
    targetPort === undefined ||
    targetPort.domain !== 'socket' ||
    targetPort.direction !== 'requires'
  ) {
    context.issue(
      state.path,
      item.span,
      'asset.socket-direction',
      'Connection targets must be declared required socket ports.',
    );
    return null;
  }
  const src = resolveConnectionSource(from, instances, rig);
  if (src.isSkeletonMissing && targetPort.type.socketRole === 'armor') {
    context.issue(
      state.path,
      item.span,
      'armor.unsupported-slot',
      `Armor slot "${from[1]!}" is not declared on rig contract "${rig.symbol.name}".`,
    );
    return null;
  }
  if (src.sourceType === undefined || src.sourceType.key !== targetPort.type.key) {
    context.issue(
      state.path,
      item.span,
      'asset.socket-mismatch',
      'Connected socket contracts must match nominally and have explicit endpoints.',
    );
    return null;
  }
  const key = to.join('.');
  if (requiredConnected.has(key))
    context.issue(
      state.path,
      item.span,
      'asset.socket-cardinality',
      'Every required socket endpoint must connect exactly once.',
    );
  requiredConnected.add(key);
  const providerKey = from.join('.');
  const count = (providerUseCount.get(providerKey) ?? 0) + 1;
  providerUseCount.set(providerKey, count);
  if (src.capacity === 'one' && count > 1)
    context.issue(
      state.path,
      item.span,
      'asset.socket-cardinality',
      'A one-capacity provider cannot feed multiple required endpoints.',
    );
  if (src.sourceInstance) {
    const targets = edges.get(from[0]!) ?? new Set<string>();
    targets.add(to[0]!);
    edges.set(from[0]!, targets);
  }
  return freeze({
    fromInstance: from[0]!,
    fromPort: from[1]!,
    toInstance: to[0]!,
    toPort: to[1]!,
    span: item.span,
  });
};

const buildAssemblyConnections = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  instances: ReadonlyMap<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >,
  rig: TypedRigContract,
): readonly TypedAssemblyConnection[] => {
  const connections: TypedAssemblyConnection[] = [];
  const requiredConnected = new Set<string>();
  const providerUseCount = new Map<string, number>();
  const edges = new Map<string, Set<string>>();
  for (const item of decl.connections) {
    const conn = buildAssemblyConnection(
      context,
      state,
      item,
      instances,
      rig,
      requiredConnected,
      providerUseCount,
      edges,
    );
    if (conn !== null) connections.push(conn);
  }
  for (const [id, item] of instances) {
    for (const port of item.component.ports) {
      if (
        port.domain === 'socket' &&
        port.direction === 'requires' &&
        !requiredConnected.has(id + '.' + port.id)
      ) {
        context.issue(
          state.path,
          item.use.span,
          'asset.missing-socket-connection',
          'Every required socket port needs exactly one provider connection.',
        );
      }
    }
  }
  checkConnectionGraphAcyclic(context, state, decl, instances, edges);
  return freeze(connections);
};

const buildAssemblyMotions = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
  skeleton: TypedSkeleton,
  motions: Readonly<Record<string, TypedMotion>>,
): readonly AssetSymbolId[] => {
  const motionIds: AssetSymbolId[] = [];
  const motionKeys = new Set<string>();
  for (const ref of decl.motions) {
    const motionEntry = context.resolve(state, ref, 'motion');
    const motion = motionEntry === null ? null : motions[motionEntry.symbol.key];
    if (!motion) continue;
    if (motionKeys.has(motion.symbol.key))
      context.issue(
        state.path,
        ref.span,
        'asset.duplicate-motion',
        'An asset cannot select the same motion more than once.',
      );
    motionKeys.add(motion.symbol.key);
    if (motion.rig.key !== skeleton.rig.key)
      context.issue(
        state.path,
        ref.span,
        'asset.nominal-mismatch',
        'Motion rig contract is incompatible with the assembly skeleton.',
      );
    motionIds.push(motion.symbol);
  }
  return freeze(motionIds);
};

const buildAssemblyHitzones = (
  context: AssemblyContext,
  state: AssemblyState,
  decl: AssetAssemblyDecl,
): readonly TypedHitZone[] =>
  (decl.hitzones ?? []).map((hz) => {
    let multiplier = 1;
    if (hz.multiplier !== null) {
      const val = compileAndEvaluateHirExpression(
        hz.multiplier,
        'ratio',
        new Map(),
        new Map(),
        state.path,
        context.issue,
      );
      if (val?.kind === 'number') {
        multiplier = Number(val.value.numerator) / Number(val.value.denominator);
        if (multiplier <= 0)
          context.issue(
            state.path,
            hz.multiplier.span,
            'asset.invalid-hitzone-multiplier',
            `Hitzone "${hz.id}" multiplier must be > 0.`,
          );
      }
    }
    return freeze({
      id: hz.id,
      bone: hz.bone.segments.join('.'),
      shape: hz.shape,
      multiplier,
      tag: hz.tag ?? hz.id,
      span: hz.span,
    });
  });

const buildAssetAssembly = (
  context: AssemblyContext,
  state: AssemblyState,
  entry: AssemblyEntry,
  skeletons: Readonly<Record<string, TypedSkeleton>>,
  rigs: Readonly<Record<string, TypedRigContract>>,
  surfaces: Readonly<Record<string, TypedSurface>>,
  components: Readonly<Record<string, TypedComponent>>,
  motions: Readonly<Record<string, TypedMotion>>,
): TypedAssetAssembly | null => {
  const decl = entry.declaration as AssetAssemblyDecl;
  const settings = buildAssemblySettings(decl, state.path, context.issue);
  const skeletonEntry =
    decl.skeleton === null ? null : context.resolve(state, decl.skeleton, 'skeleton');
  if (skeletonEntry === null) {
    context.issue(
      state.path,
      decl.span,
      'asset.missing-skeleton',
      'Asset assemblies require a concrete skeleton.',
    );
    return null;
  }
  const skeleton = skeletons[skeletonEntry.symbol.key];
  const rig = skeleton === undefined ? undefined : rigs[skeleton.rig.key];
  if (skeleton === undefined || rig === undefined) return null;
  const motionIds = buildAssemblyMotions(context, state, decl, skeleton, motions);
  const instances = new Map<
    string,
    Readonly<{
      readonly use: AssetAssemblyUse;
      readonly component: TypedComponent;
    }>
  >();
  const typedUses: TypedAssetUse[] = [];
  for (const use of decl.uses) {
    const compEntry = context.resolve(state, use.component, 'component');
    const comp = compEntry === null ? null : components[compEntry.symbol.key];
    if (comp)
      typedUses.push(buildAssemblyUse(context, state, use, comp, skeleton, surfaces, instances));
  }
  const connections = buildAssemblyConnections(context, state, decl, instances, rig);
  const hitzones = buildAssemblyHitzones(context, state, decl);
  return freeze({
    symbol: entry.symbol,
    settings,
    skeleton: skeleton.symbol,
    motions: motionIds,
    uses: freeze(typedUses),
    connections,
    ...(hitzones.length > 0 ? { hitzones: freeze(hitzones) } : {}),
    span: decl.span,
  });
};

// ── Top-level HIR assembly ───────────────────────────────────────────────────────────────────

interface BuildState extends AssemblyState {
  readonly direct: ReadonlySet<string>;
  readonly file: WorkspaceCompilationFile;
}

interface BuildSession {
  readonly diagnostics: AssetDiagnostic[];
  readonly direct: Map<AssemblyState, ReadonlySet<string>>;
  states: ReadonlyMap<string, BuildState>;
  declarations: number;
  treeNodes: number;
  treeLimitReported: boolean;
}

const createHirStates = (
  closure: WorkspaceCompilationClosure,
  session: BuildSession,
  issue: HirIssue,
): ReadonlyMap<string, BuildState> => {
  const edgeMaps = new Map<string, Map<string, string>>();
  for (const edge of closure.imports) {
    const aliases = edgeMaps.get(edge.importer.key) ?? new Map<string, string>();
    if (aliases.has(edge.alias)) {
      issue(
        edge.importer.path,
        freeze({ start: edge.source.start, end: edge.source.end }),
        'asset.duplicate-import-alias',
        `Import alias "${edge.alias}" is declared more than once.`,
      );
    }
    aliases.set(edge.alias, edge.target.key);
    edgeMaps.set(edge.importer.key, aliases);
  }
  const states = new Map<string, BuildState>();
  for (const file of closure.files) {
    const symbols = new Map<string, AssemblyEntry>();
    const exports = new Map<string, AssemblyEntry>();
    for (const decl of file.unit.declarations) {
      session.declarations += 1;
      if (session.declarations > ASSET_BUDGET.declarations) {
        issue(
          file.identity.path,
          decl.span,
          'asset.declaration-limit',
          'Selected asset closure exceeds the declaration budget.',
        );
        throw new AssetBudgetAbort();
      }
      const symbol: AssetSymbolId = freeze({
        modulePath: file.identity.key,
        name: decl.id,
        kind: decl.kind,
        ...(decl.kind === 'socket-contract' && decl.role && { socketRole: decl.role }),
        key: [file.identity.key, decl.kind, decl.id].join('\u0000'),
      });
      const entry = freeze({
        symbol,
        declaration: decl,
        path: file.identity.path,
      });
      symbols.set(decl.id, entry);
      if (decl.exported) exports.set(decl.id, entry);
    }
    states.set(
      file.identity.key,
      freeze({
        path: file.identity.path,
        file,
        imports: new Map(edgeMaps.get(file.identity.key) ?? []),
        direct: directNames(file),
        symbols,
        exports,
      }),
    );
  }
  return states;
};

const entriesOfKind = (states: ReadonlyMap<string, BuildState>, kind: AssetSymbolKind) => {
  const entries: { state: BuildState; entry: AssemblyEntry }[] = [];
  for (const state of states.values())
    for (const entry of state.symbols.values())
      if (entry.symbol.kind === kind) entries.push({ state, entry });
  return entries.sort((a, b) => compareText(a.entry.symbol.key, b.entry.symbol.key));
};

const collectDecls = <T extends { readonly symbol: AssetSymbolId }>(
  states: ReadonlyMap<string, BuildState>,
  kind: AssetSymbolKind,
  build: (state: BuildState, entry: AssemblyEntry) => T | null,
): Record<string, T> => {
  const target = nullRecord<T>();
  for (const item of entriesOfKind(states, kind)) {
    const val = build(item.state, item.entry);
    if (val !== null) target[val.symbol.key] = val;
  }
  return target;
};

const resolveAssemblySymbol = (
  session: BuildSession,
  issue: HirIssue,
  state: AssemblyState,
  name: AssetQualifiedName,
  expected?: AssetSymbolKind,
): AssemblyEntry | null => {
  let entry: AssemblyEntry | undefined;
  const head = name.segments[0]!;
  const direct = session.direct.get(state)?.has(head);
  if (name.segments.length === 1 && !direct) entry = state.symbols.get(head);
  else if (name.segments.length === (direct ? 1 : 2)) {
    const targetKey = state.imports.get(head);
    entry =
      targetKey === undefined
        ? undefined
        : session.states.get(targetKey)?.exports.get(name.segments.at(-1)!);
  }
  if (entry === undefined) {
    issue(
      state.path,
      name.span,
      'asset.unresolved-symbol',
      `Cannot resolve nominal symbol "${name.segments.join('.')}".`,
    );
    return null;
  }
  if (expected !== undefined && entry.symbol.kind !== expected) {
    issue(
      state.path,
      name.span,
      'asset.symbol-kind',
      `Symbol "${name.segments.join('.')}" is ${entry.symbol.kind}, expected ${expected}.`,
    );
    return null;
  }
  return entry;
};

const createAssemblyContext = (session: BuildSession, issue: HirIssue): AssemblyContext =>
  freeze({
    issue,
    chargeTree: (path, span, count) => {
      session.treeNodes += count;
      if (session.treeNodes <= ASSET_BUDGET.treeNodes) return;
      if (!session.treeLimitReported) {
        session.treeLimitReported = true;
        issue(
          path,
          span,
          'asset.tree-limit',
          'Selected asset closure exceeds the semantic tree budget.',
        );
      }
      throw new AssetBudgetAbort();
    },
    resolve: (state, name, expected) =>
      resolveAssemblySymbol(session, issue, state, name, expected),
  });

const buildAllDeclarations = (
  context: AssemblyContext,
  states: ReadonlyMap<string, BuildState>,
) => {
  const socketContracts = collectDecls<TypedSocketContract>(states, 'socket-contract', (s, e) =>
    buildSocketContract(context, s, e),
  );
  const rigs = collectDecls<TypedRigContract>(states, 'rig-contract', (s, e) =>
    buildRigContract(context, s, e, socketContracts),
  );
  const skeletons = collectDecls<TypedSkeleton>(states, 'skeleton', (s, e) =>
    buildSkeleton(context, s, e, rigs),
  );
  const surfaceContracts = collectDecls<TypedSurfaceContract>(states, 'surface-contract', (s, e) =>
    e.declaration.kind === 'surface-contract'
      ? buildSurfaceContract(context, s, e, e.declaration)
      : null,
  );
  const resolveChart = resolveStyles(context, states, entriesOfKind(states, 'style'));
  const surfaces = collectDecls<TypedSurface>(states, 'surface', (s, e) =>
    buildSurface(context, s, e, surfaceContracts, resolveChart),
  );
  const components = collectDecls<TypedComponent>(states, 'component', (s, e) =>
    buildComponent(context, s, e, rigs, socketContracts, surfaceContracts),
  );
  const motions = collectDecls<TypedMotion>(states, 'motion', (s, e) =>
    buildMotion(context, s, e, rigs),
  );
  const assets = collectDecls<TypedAssetAssembly>(states, 'asset', (s, e) =>
    buildAssetAssembly(context, s, e, skeletons, rigs, surfaces, components, motions),
  );
  return {
    socketContracts,
    rigs,
    skeletons,
    surfaceContracts,
    surfaces,
    components,
    motions,
    assets,
  };
};

const assembleTypedHir = (
  closure: WorkspaceCompilationClosure,
  states: ReadonlyMap<string, BuildState>,
  declarations: ReturnType<typeof buildAllDeclarations>,
): TypedAssetHir => {
  const modules = nullRecord<TypedAssetModule>();
  const symbols = nullRecord<AssetSymbolId>();
  for (const state of [...states.values()].sort((a, b) =>
    compareText(a.file.identity.key, b.file.identity.key),
  )) {
    const imports = nullRecord<string>();
    for (const [alias, target] of [...state.imports].sort(([a], [b]) => compareText(a, b)))
      imports[alias] = target;
    const exports = nullRecord<AssetSymbolId>();
    for (const [name, entry] of [...state.exports].sort(([a], [b]) => compareText(a, b)))
      exports[name] = entry.symbol;
    const decls = [...state.symbols.values()]
      .sort((a, b) => compareText(a.symbol.key, b.symbol.key))
      .map((e) => e.symbol);
    modules[state.file.identity.key] = freeze({
      path: state.path,
      id: state.file.identity.unitName,
      imports: freeze(imports),
      exports: freeze(exports),
      declarations: freeze(decls),
    });
    for (const sym of decls) symbols[sym.key] = sym;
  }
  return deepFreeze({
    rootPath: closure.root.identity.path,
    modules: freeze(modules),
    symbols: freeze(symbols),
    socketContracts: freeze(declarations.socketContracts),
    rigs: freeze(declarations.rigs),
    skeletons: freeze(declarations.skeletons),
    surfaceContracts: freeze(declarations.surfaceContracts),
    surfaces: freeze(declarations.surfaces),
    components: freeze(declarations.components),
    motions: freeze(declarations.motions),
    assets: freeze(declarations.assets),
  });
};

const validateRootAsset = (
  closure: WorkspaceCompilationClosure,
  rootState: BuildState,
  issue: HirIssue,
): void => {
  if (rootState.file.unit.kind !== 'asset')
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-unit',
      'A selected workspace entry must be an asset source unit.',
    );
  const root = rootState.exports.get(closure.build.entryName);
  const rootAsset = root?.symbol.kind === 'asset' ? root : undefined;
  if (rootAsset === undefined)
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      `Selected entry must export asset "${closure.build.entryName}".`,
    );
  const rootAssets = [...rootState.symbols.values()].filter((e) => e.symbol.kind === 'asset');
  if (
    rootAsset !== undefined &&
    (rootAssets.length !== 1 || rootAssets[0]!.symbol.key !== rootAsset.symbol.key)
  ) {
    issue(
      rootState.path,
      rootState.file.unit.span,
      'asset.root-export',
      'A selected source unit contains exactly the selected exported asset entry.',
    );
  }
};

export const buildAssetHir = (closure: WorkspaceCompilationClosure): AssetHirResult => {
  const diagnostics: AssetDiagnostic[] = [];
  const session: BuildSession = {
    diagnostics,
    direct: new Map(),
    states: new Map(),
    declarations: 0,
    treeNodes: 0,
    treeLimitReported: false,
  };
  const issue: HirIssue = (path, span, code, message, hint, details) => {
    if (diagnostics.length >= ASSET_BUDGET.diagnostics) throw new AssetBudgetAbort();
    diagnostics.push(
      freeze({
        ...declFailure(code, message, span, details),
        path,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  };
  try {
    if (closure.files.length > ASSET_BUDGET.files) {
      issue(
        closure.root.identity.path,
        closure.root.unit.span,
        'asset.file-limit',
        'Selected asset closure exceeds the file budget.',
      );
      throw new AssetBudgetAbort();
    }
    const elaborated = elaborateAssetDesigns(closure, issue);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    const states = createHirStates(elaborated, session, issue);
    session.states = states;
    for (const state of states.values()) session.direct.set(state, state.direct);
    const rootState = states.get(closure.root.identity.key);
    if (rootState === undefined) throw new TypeError('Sealed closure omitted its root state.');
    validateRootAsset(closure, rootState, issue);
    const declarations = buildAllDeclarations(createAssemblyContext(session, issue), states);
    if (diagnostics.length > 0) throw new AssetBudgetAbort();
    return freeze({
      ok: true as const,
      hir: assembleTypedHir(closure, states, declarations),
    });
  } catch (error) {
    if (!(error instanceof AssetBudgetAbort)) throw error;
    return freeze({
      ok: false,
      diagnostics: freeze([...diagnostics].sort(compareDiagnostics)),
    });
  }
};
