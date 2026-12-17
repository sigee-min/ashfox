import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import type { CubeNode, SceneNode, TaperNode, WedgeNode } from '../../../model/scene';
import type { SourceSpan } from '../../../project/source/contract';
import type { BoneIndex } from './canonicalBones';
import {
  addExact,
  exactVector,
  lowerGeometryNode,
  report,
  solidNodeBounds,
  type CanonicalGeometryIssue,
  type Context,
  type ParentSolidBounds,
  type SurfaceBindings,
} from './canonicalPrimitives';
import { composeAssetFrames, type AssetExactFrame, type AssetExactUnitVector } from './frame';
import { identityTypedFrame } from './hirFrames';
import type {
  InstantiatedAssetIr,
  InstantiatedComponentInstance,
  InstantiatedGeometryNode,
  InstantiatedSocketConnection,
} from './ir';
import type { AssetTexturePlan } from './texture/contract';

interface CanonicalGeometryProduct {
  readonly nodes: readonly SceneNode[];
}

interface GeomEntry {
  readonly node: InstantiatedGeometryNode;
  readonly parentNodeId: string | null;
}

interface Layout {
  readonly origin: AssetExactUnitVector;
  readonly componentOffset: AssetExactUnitVector;
}

const ZERO_EXACT: AssetExactUnitVector = identityTypedFrame().origin;

const addExactVec = (a: AssetExactUnitVector, b: AssetExactUnitVector): AssetExactUnitVector => [
  addExact(a[0], b[0]),
  addExact(a[1], b[1]),
  addExact(a[2], b[2]),
];

const firstSpan = (ir: InstantiatedAssetIr): SourceSpan | undefined =>
  ir.instances[0]?.span ?? ir.bones[0]?.span ?? ir.surfaces[0]?.span ?? ir.connections[0]?.span;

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
      if (node.id.length === 0) {
        report(
          context,
          sourcePath,
          node.span,
          'asset.invalid-geometry-id',
          'Geometry node identifiers cannot be empty.',
        );
      }
      entries.push({ node, parentNodeId });
      if (node.children.length > 0) walk(node.children, sourcePath, node.id);
    }
  };
  for (const inst of [...instances].sort((l, r) => compareText(l.id, r.id))) {
    walk(inst.geometry, inst.sourcePath, null);
  }
  return entries;
};

const checkEntryScope = (
  entry: GeomEntry,
  firstById: ReadonlyMap<string, InstantiatedGeometryNode>,
  context: Context,
): void => {
  const { node, parentNodeId } = entry;
  const allowed = CHILD_KINDS[node.kind] ?? [];
  for (const child of node.children) {
    if (!allowed.includes(child.kind)) {
      report(
        context,
        child.sourcePath,
        child.span,
        'asset.invalid-geometry-scope',
        childScopeMessage(node.kind),
      );
    }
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

const indexPlans = (
  plans: readonly AssetTexturePlan[],
  ir: InstantiatedAssetIr,
  context: Context,
): Map<string, AssetTexturePlan> => {
  const map = new Map<string, AssetTexturePlan>();
  for (const plan of [...plans].sort((l, r) =>
    compareText(l.surfaceSymbol.key, r.surfaceSymbol.key),
  )) {
    if (!map.has(plan.surfaceSymbol.key)) {
      map.set(plan.surfaceSymbol.key, plan);
      continue;
    }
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
  return map;
};

const indexConnections = (
  ir: InstantiatedAssetIr,
  context: Context,
): Map<string, InstantiatedSocketConnection> => {
  const map = new Map<string, InstantiatedSocketConnection>();
  for (const conn of [...ir.connections].sort((l, r) => compareText(l.id, r.id))) {
    if (map.has(conn.targetBoneId)) {
      report(
        context,
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        conn.span,
        'asset.duplicate-socket-authority',
        `Socket target "${conn.targetBoneId}" has more than one connection.`,
      );
    } else map.set(conn.targetBoneId, conn);
  }
  return map;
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

const lookupBoneParent = (
  requested: string,
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
): string | undefined =>
  bones.byId.has(requested)
    ? requested
    : (bones.semanticToId.get(requested) ?? (geomBones.has(requested) ? requested : undefined));

const createParentResolver = (
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  context: Context,
) => {
  const cache = new Map<string, string | null>();
  return (node: InstantiatedGeometryNode): string | null => {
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
    const parent = lookupBoneParent(requested, bones, geomBones);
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

const createLayoutResolver = (
  bones: BoneIndex,
  geomBones: ReadonlyMap<string, InstantiatedGeometryNode>,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  parentFor: (node: InstantiatedGeometryNode) => string | null,
  context: Context,
) => {
  const cache = new Map<string, Layout | null>();
  return (start: string): Layout | null => {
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
};

const groupSurfaces = (ir: InstantiatedAssetIr): SurfaceBindings => {
  const map = new Map<string, InstantiatedAssetIr['surfaces'][number][]>();
  for (const binding of ir.surfaces) {
    const list = map.get(binding.surface.key);
    if (list) list.push(binding);
    else map.set(binding.surface.key, [binding]);
  }
  return map;
};

const offsetForNode = (
  node: InstantiatedGeometryNode,
  parentId: string,
  connections: ReadonlyMap<string, InstantiatedSocketConnection>,
  resolveLayout: (id: string) => Layout | null,
  context: Context,
): AssetExactUnitVector | null | undefined => {
  if (connections.has(node.id) || node.kind === 'locator') return null;
  const layout = resolveLayout(parentId);
  if (!layout) {
    report(
      context,
      node.sourcePath,
      node.span,
      'asset.geometry-layout',
      'Geometry bind layout could not be resolved.',
    );
    return undefined;
  }
  return layout.componentOffset.every((v) => v.numerator === 0n) ? null : layout.componentOffset;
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
    if (!cur || (cur.kind === 'cube' && node.kind !== 'cube')) {
      preferred.set(parentId, { id: node.id, kind: node.kind });
    }
  }
  return new Map([...preferred.entries()].map(([parentId, info]) => [parentId, info.id]));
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
  const offset = offsetForNode(
    node,
    parentId,
    state.connections,
    state.resolveLayout,
    state.context,
  );
  if (offset === undefined) return;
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
    if (item.kind === 'cube' || item.kind === 'taper' || item.kind === 'wedge') {
      state.loweredSolids.set(item.id, item);
    }
  }
};

const cachedParentBounds = (
  parentId: string | null,
  preferredSolidId: ReadonlyMap<string, string>,
  loweredSolids: ReadonlyMap<string, CubeNode | TaperNode | WedgeNode>,
  cache: Map<string, ParentSolidBounds | undefined>,
): ParentSolidBounds | undefined => {
  if (parentId === null) return undefined;
  if (!cache.has(parentId)) {
    const solidId = preferredSolidId.get(parentId);
    const solid = solidId ? loweredSolids.get(solidId) : undefined;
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
  surfaces: SurfaceBindings,
  planMap: ReadonlyMap<string, AssetTexturePlan>,
  context: Context,
): SceneNode[] => {
  const preferredSolidId = indexPreferredSolids(entries, parentFor);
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
    if (slot.kind !== 'expression_slot') continue;
    const bounds = cachedParentBounds(
      parentFor(slot),
      preferredSolidId,
      state.loweredSolids,
      boundsCache,
    );
    lowerAndRecord(slot, state, bounds);
  }
  return state.output;
};

const lowerAssetGeometryChecked = (
  bones: BoneIndex,
  ir: InstantiatedAssetIr,
  plans: readonly AssetTexturePlan[],
  context: Context,
): CanonicalGeometryProduct | null => {
  const planMap = indexPlans(plans, ir, context);
  const entries = collectEntries(ir.instances, context);
  validateEntries(entries, bones, context);
  const connections = indexConnections(ir, context);
  const geomBones = collectGeometryBones(entries, connections, ir, context);
  const parentFor = createParentResolver(bones, geomBones, connections, context);
  checkGeometryBoneCycles(geomBones, parentFor, context);
  if (context.failed) return null;
  const resolveLayout = createLayoutResolver(bones, geomBones, connections, parentFor, context);
  const output = emitNodes(
    entries,
    ir,
    connections,
    parentFor,
    resolveLayout,
    groupSurfaces(ir),
    planMap,
    context,
  );
  if (context.failed) return null;
  return deepFreeze({ nodes: output.sort((l, r) => compareText(l.id, r.id)) });
};

/** Reuse the validated identities from rig lowering for the entire geometry stage. */
export const lowerIndexedAssetGeometry = (
  ir: InstantiatedAssetIr,
  plans: readonly AssetTexturePlan[],
  bones: BoneIndex,
  issue: CanonicalGeometryIssue,
): CanonicalGeometryProduct | null => {
  const context: Context = { issue, failed: false };
  try {
    return lowerAssetGeometryChecked(bones, ir, plans, context);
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
