import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import {
  type CubeNode,
  type SceneNode,
  type TaperNode,
  type WedgeNode,
} from '../../../model/scene';
import type { SourceSpan } from '../../../project/source/contract';
import {
  composeAssetFrames,
  identityTypedFrame,
  type AssetExactFrame,
  type AssetExactUnitVector,
} from './frame';
import {
  type InstantiatedAssetIr,
  type InstantiatedComponentInstance,
  type InstantiatedGeometryNode,
  type InstantiatedSocketConnection,
} from './ir';
import type { BoneIndex } from './rigBones';
import type { AssetTexturePlan } from './texture/contract';

import {
  CanonicalGeometryIssue,
  Context,
  ParentSolidBounds,
  SurfaceBindings,
  ZERO_EXACT,
  report,
  addExactVec,
  exactVector,
  solidNodeBounds,
  lowerGeometryNode,
} from './geometryPrimitives';

// ── Indexed geometry stage ───────────────────────────────────────────────────────────────────

interface GeomEntry {
  readonly node: InstantiatedGeometryNode;
  readonly parentNodeId: string | null;
}

interface Layout {
  readonly origin: AssetExactUnitVector;
  readonly componentOffset: AssetExactUnitVector;
}

const CHILD_KINDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  bone: ['bone', 'cube', 'plane', 'taper', 'wedge', 'cylinder', 'expression_slot', 'locator'],
  cube: ['face'],
});

const childScopeMessage = (kind: string): string =>
  kind === 'bone'
    ? 'Bones may contain only bone, cube, plane, taper, wedge, cylinder, expression_slot, or locator children.'
    : kind === 'cube'
      ? 'Cubes may contain only direct face children.'
      : 'Plane, locator, and face nodes cannot contain geometry children.';

const firstSpan = (ir: InstantiatedAssetIr): SourceSpan | undefined =>
  ir.instances[0]?.span ?? ir.bones[0]?.span ?? ir.surfaces[0]?.span ?? ir.connections[0]?.span;

const collectEntries = (
  instances: readonly InstantiatedComponentInstance[],
  context: Context,
): readonly GeomEntry[] => {
  const entries: GeomEntry[] = [];
  const walk = (
    nodes: readonly InstantiatedGeometryNode[],
    sourcePath: string,
    parentNodeId: string | null,
  ): void => {
    for (const node of nodes) {
      if (node.id.length === 0)
        report(
          context,
          sourcePath,
          node.span,
          'asset.invalid-geometry-id',
          'Geometry node identifiers cannot be empty.',
        );
      entries.push({ node, parentNodeId });
      if (node.children.length > 0) walk(node.children, sourcePath, node.id);
    }
  };
  for (const inst of [...instances].sort((l, r) => compareText(l.id, r.id)))
    walk(inst.geometry, inst.sourcePath, null);
  return entries;
};

const checkEntryScope = (
  { node, parentNodeId }: GeomEntry,
  firstById: ReadonlyMap<string, InstantiatedGeometryNode>,
  context: Context,
): void => {
  const allowed = CHILD_KINDS[node.kind] ?? [];
  for (const child of node.children) {
    if (!allowed.includes(child.kind))
      report(
        context,
        child.sourcePath,
        child.span,
        'asset.invalid-geometry-scope',
        childScopeMessage(node.kind),
      );
  }
  if (
    node.kind === 'face' &&
    (parentNodeId === null || firstById.get(parentNodeId)?.kind !== 'cube')
  ) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.invalid-geometry-scope',
      'Face nodes must be direct children of a cube.',
    );
  }
};

const validateEntries = (
  entries: readonly GeomEntry[],
  bones: BoneIndex,
  context: Context,
): void => {
  const firstById = new Map<string, InstantiatedGeometryNode>();
  for (const { node } of entries) if (!firstById.has(node.id)) firstById.set(node.id, node);
  for (const entry of entries) checkEntryScope(entry, firstById, context);
  const seen = new Set<string>();
  for (const { node } of entries) {
    const dup = seen.has(node.id);
    if (dup || bones.byId.has(node.id) || bones.semanticToId.has(node.id)) {
      report(
        context,
        node.sourcePath,
        node.span,
        dup ? 'asset.duplicate-emitted-id' : 'asset.geometry-id-collision',
        `Geometry identifier "${node.id}" is not unique.`,
      );
    } else seen.add(node.id);
  }
};

const indexPlansAndConnections = (
  ir: InstantiatedAssetIr,
  plans: readonly AssetTexturePlan[],
  context: Context,
) => {
  const planMap = new Map<string, AssetTexturePlan>();
  for (const plan of [...plans].sort((l, r) =>
    compareText(l.surfaceSymbol.key, r.surfaceSymbol.key),
  )) {
    if (!planMap.has(plan.surfaceSymbol.key)) planMap.set(plan.surfaceSymbol.key, plan);
    else {
      const span = firstSpan(ir);
      if (span === undefined) throw new Error('No source span for duplicate texture plan.');
      report(
        context,
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        span,
        'asset.duplicate-texture-plan',
        `Texture plan for surface "${plan.surfaceSymbol.key}" is duplicated.`,
      );
    }
  }
  const connections = new Map<string, InstantiatedSocketConnection>();
  for (const conn of [...ir.connections].sort((l, r) => compareText(l.id, r.id))) {
    if (connections.has(conn.targetBoneId)) {
      report(
        context,
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        conn.span,
        'asset.duplicate-socket-authority',
        `Socket target "${conn.targetBoneId}" has more than one connection.`,
      );
    } else connections.set(conn.targetBoneId, conn);
  }
  return { planMap, connections };
};

const validateGeomBone = (
  node: InstantiatedGeometryNode,
  connected: boolean,
  context: Context,
): void => {
  if (!connected) {
    if (node.attachmentBoneId === null) {
      report(
        context,
        node.sourcePath,
        node.span,
        'asset.missing-geometry-parent',
        'A private geometry bone requires a mapped parent or socket authority.',
      );
    }
    return;
  }
  for (const prop of node.properties) {
    report(
      context,
      node.sourcePath,
      prop.span,
      'asset.geometry-authority-transform',
      'A socket authority bone cannot author a duplicate transform.',
    );
  }
  if (node.surface !== null) {
    report(
      context,
      node.sourcePath,
      node.surface.span,
      'asset.geometry-surface',
      'Socket authority bones cannot own surface chart bindings.',
    );
  }
};

const collectGeometryBones = (
  entries: readonly GeomEntry[],
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  ir: InstantiatedAssetIr,
  context: Context,
): Map<string, InstantiatedGeometryNode> => {
  const geomBones = new Map<string, InstantiatedGeometryNode>();
  for (const { node } of entries) {
    if (node.kind !== 'bone') continue;
    geomBones.set(node.id, node);
    validateGeomBone(node, connections.has(node.id), context);
  }
  for (const [target, conn] of connections) {
    if (!geomBones.has(target)) {
      report(
        context,
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        conn.span,
        'asset.missing-socket-authority',
        `Socket target bone "${target}" is not an emitted geometry bone.`,
      );
    }
  }
  return geomBones;
};

const resolveNodeParent = (
  node: InstantiatedGeometryNode,
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  cache: Map<string, string | null>,
  context: Context,
): string | null => {
  const cached = cache.get(node.id);
  if (cached !== undefined) return cached;
  const requested = connections.get(node.id)?.parentBoneId ?? node.attachmentBoneId;
  if (requested === null || requested === undefined) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-parent',
      `Geometry node "${node.id}" has no bone parent.`,
    );
    cache.set(node.id, null);
    return null;
  }
  const parent = bones.byId.has(requested)
    ? requested
    : (bones.semanticToId.get(requested) ?? (geomBones.has(requested) ? requested : undefined));
  if (parent === undefined || parent === node.id) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-parent',
      `Geometry parent "${requested}" is missing or is not a bone.`,
    );
  }
  const resolved = parent ?? null;
  cache.set(node.id, resolved);
  return resolved;
};

const createParentResolver = (
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  context: Context,
) => {
  const cache = new Map<string, string | null>();
  return (node: InstantiatedGeometryNode): string | null =>
    resolveNodeParent(node, bones, geomBones, connections, cache, context);
};

const checkGeometryBoneCycles = (
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
  context: Context,
): void => {
  const parentOf = new Map<string, string>();
  for (const node of geomBones.values()) {
    const parent = parentFor(node);
    if (parent !== null) parentOf.set(node.id, parent);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      const node = geomBones.get(id);
      if (node)
        report(
          context,
          node.sourcePath,
          node.span,
          'asset.geometry-parent-cycle',
          'Geometry bone parents must be acyclic.',
        );
      return;
    }
    visiting.add(id);
    const parent = parentOf.get(id);
    if (parent !== undefined && geomBones.has(parent)) visit(parent);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of [...geomBones.keys()].sort(compareText)) visit(id);
};

const readUnitProp = (
  node: InstantiatedGeometryNode,
  name: string,
  context: Context,
): AssetExactUnitVector | null => {
  const entry = node.properties.find((v) => v.name === name);
  if (!entry) return ZERO_EXACT;
  const vec = exactVector(entry, 'vec3<unit>', context, node.sourcePath, node.span);
  return vec === null ? null : [vec[0]!, vec[1]!, vec[2]!];
};

const appendLayout = (
  id: string,
  parent: Layout,
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  context: Context,
): Layout | null => {
  const rigBone = bones.byId.get(id);
  if (rigBone) {
    const frame = composeAssetFrames(
      { ...identityTypedFrame(), origin: parent.origin },
      rigBone.parentRestFrame,
    );
    return frame ? { origin: frame.origin, componentOffset: ZERO_EXACT } : null;
  }
  const conn = connections.get(id);
  if (conn) {
    const frame = composeAssetFrames(
      { ...identityTypedFrame(), origin: parent.origin },
      conn.parentPlacement,
    );
    return frame ? { origin: frame.origin, componentOffset: frame.origin } : null;
  }
  const node = geomBones.get(id)!;
  const pivot = readUnitProp(node, 'pivot', context);
  const pos = readUnitProp(node, 'at', context);
  return pivot && pos
    ? {
        origin: addExactVec(addExactVec(pivot, pos), parent.componentOffset),
        componentOffset: parent.componentOffset,
      }
    : null;
};

const layoutParentOf = (
  id: string,
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
): string | null | undefined => {
  const rigBone = bones.byId.get(id);
  if (rigBone) return rigBone.parentId;
  const geomBone = geomBones.get(id);
  return geomBone ? (parentFor(geomBone) ?? undefined) : undefined;
};

const resolveLayoutEntry = (
  start: string,
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
  cache: Map<string, Layout | null>,
  context: Context,
): Layout | null => {
  let cur = bones.semanticToId.get(start) ?? start;
  let layout = cache.get(cur);
  if (layout !== undefined) return layout;
  const path: string[] = [];
  while (layout === undefined) {
    cache.set(cur, null);
    path.push(cur);
    const parent = layoutParentOf(cur, bones, geomBones, parentFor);
    if (parent === undefined) return null;
    if (parent === null) {
      layout = { origin: ZERO_EXACT, componentOffset: ZERO_EXACT };
      break;
    }
    cur = bones.semanticToId.get(parent) ?? parent;
    layout = cache.get(cur);
  }
  while (path.length && layout !== null) {
    const next = path.pop()!;
    layout = appendLayout(next, layout, bones, geomBones, connections, context);
    cache.set(next, layout);
  }
  return layout;
};

const createLayoutResolver = (
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
  context: Context,
) => {
  const cache = new Map<string, Layout | null>();
  return (start: string): Layout | null =>
    resolveLayoutEntry(start, bones, geomBones, connections, parentFor, cache, context);
};

interface EmitState {
  readonly forward: InstantiatedAssetIr['settings']['forward'];
  readonly connections: ReadonlyMap<string, InstantiatedSocketConnection>;
  readonly parentFor: (node: InstantiatedGeometryNode) => string | null;
  readonly resolveLayout: (id: string) => Layout | null;
  readonly surfaces: SurfaceBindings;
  readonly planMap: ReadonlyMap<string, AssetTexturePlan>;
  readonly context: Context;
  readonly output: SceneNode[];
  readonly loweredSolids: Map<string, CubeNode | TaperNode | WedgeNode>;
}

const lowerAndRecord = (
  node: InstantiatedGeometryNode,
  state: EmitState,
  parentBounds?: ParentSolidBounds,
): void => {
  const parentId = state.parentFor(node);
  if (parentId === null) return;
  let offset: AssetExactUnitVector | null = null;
  if (!state.connections.has(node.id) && node.kind !== 'locator') {
    const layout = state.resolveLayout(parentId);
    if (!layout) {
      report(
        state.context,
        node.sourcePath,
        node.span,
        'asset.geometry-layout',
        'Geometry bind layout could not be resolved.',
      );
      return;
    }
    offset = layout.componentOffset.every((v) => v.numerator === 0n)
      ? null
      : layout.componentOffset;
  }
  const conn = state.connections.get(node.id);
  const connLayout = conn ? state.resolveLayout(conn.targetBoneId) : null;
  const connFrame: AssetExactFrame | null =
    conn && connLayout ? { ...conn.parentPlacement, origin: connLayout.origin } : null;
  const emitted = lowerGeometryNode(
    node,
    parentId,
    offset,
    connFrame,
    conn?.span ?? null,
    state.surfaces,
    state.planMap,
    state.forward,
    parentBounds,
    state.context,
  );
  for (const item of emitted) {
    state.output.push(item);
    if (item.kind === 'cube' || item.kind === 'taper' || item.kind === 'wedge')
      state.loweredSolids.set(item.id, item);
  }
};

const indexPreferredSolids = (
  entries: readonly GeomEntry[],
  parentFor: (node: InstantiatedGeometryNode) => string | null,
): ReadonlyMap<string, string> => {
  const preferred = new Map<string, { id: string; kind: InstantiatedGeometryNode['kind'] }>();
  for (const { node } of entries) {
    if (node.kind !== 'cube' && node.kind !== 'taper' && node.kind !== 'wedge') continue;
    const parentId = parentFor(node);
    if (parentId === null) continue;
    const cur = preferred.get(parentId);
    if (!cur || (cur.kind === 'cube' && node.kind !== 'cube'))
      preferred.set(parentId, { id: node.id, kind: node.kind });
  }
  return new Map([...preferred.entries()].map(([k, v]) => [k, v.id]));
};

const cachedParentBounds = (
  parentId: string | null,
  preferred: ReadonlyMap<string, string>,
  solids: ReadonlyMap<string, CubeNode | TaperNode | WedgeNode>,
  cache: Map<string, ParentSolidBounds | undefined>,
): ParentSolidBounds | undefined => {
  if (parentId === null) return undefined;
  if (!cache.has(parentId)) {
    const solidId = preferred.get(parentId);
    const solid = solidId ? solids.get(solidId) : undefined;
    cache.set(parentId, solid ? solidNodeBounds(solid) : undefined);
  }
  return cache.get(parentId);
};

const emitNodes = (
  entries: readonly GeomEntry[],
  ir: InstantiatedAssetIr,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
  resolveLayout: (id: string) => Layout | null,
  planMap: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode[] => {
  const surfaces = new Map<string, InstantiatedAssetIr['surfaces'][number][]>();
  for (const binding of ir.surfaces) {
    const list = surfaces.get(binding.surface.key);
    if (list) list.push(binding);
    else surfaces.set(binding.surface.key, [binding]);
  }
  const preferred = indexPreferredSolids(entries, parentFor);
  const nonFace = entries
    .map((e) => e.node)
    .filter((n) => n.kind !== 'face')
    .sort((l, r) => compareText(l.id, r.id));
  const state: EmitState = {
    forward: ir.settings.forward,
    connections,
    parentFor,
    resolveLayout,
    surfaces,
    planMap,
    context,
    output: [],
    loweredSolids: new Map(),
  };
  for (const node of nonFace) if (node.kind !== 'expression_slot') lowerAndRecord(node, state);
  const boundsCache = new Map<string, ParentSolidBounds | undefined>();
  for (const slot of nonFace) {
    if (slot.kind === 'expression_slot') {
      lowerAndRecord(
        slot,
        state,
        cachedParentBounds(parentFor(slot), preferred, state.loweredSolids, boundsCache),
      );
    }
  }
  return state.output;
};

export const lowerIndexedAssetGeometry = (
  ir: InstantiatedAssetIr,
  plans: readonly AssetTexturePlan[],
  bones: BoneIndex,
  issue: CanonicalGeometryIssue,
): Readonly<{ readonly nodes: readonly SceneNode[] }> | null => {
  const context: Context = { issue, failed: false };
  try {
    const { planMap, connections } = indexPlansAndConnections(ir, plans, context);
    const entries = collectEntries(ir.instances, context);
    validateEntries(entries, bones, context);
    const geomBones = collectGeometryBones(entries, connections, ir, context);
    const parentFor = createParentResolver(bones, geomBones, connections, context);
    checkGeometryBoneCycles(geomBones, parentFor, context);
    if (context.failed) return null;
    const resolveLayout = createLayoutResolver(bones, geomBones, connections, parentFor, context);
    const output = emitNodes(entries, ir, connections, parentFor, resolveLayout, planMap, context);
    return context.failed
      ? null
      : deepFreeze({ nodes: output.sort((l, r) => compareText(l.id, r.id)) });
  } catch {
    const span = firstSpan(ir);
    if (span !== undefined) {
      report(
        context,
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        span,
        'asset.canonical-geometry',
        'Canonical geometry lowering failed closed.',
      );
    }
    return null;
  }
};
