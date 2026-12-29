import { compareText } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import {
  contributesToHitZone,
  measureModelParts,
  partBounds,
  visibleModelParts,
} from '../../../model/collider';
import { MODEL_BUDGET_PROFILES, type CompiledModel } from '../../../model/compiled';
import type { ExpressionPlan } from '../../../model/expression';
import type { CompiledHitZone } from '../../../model/hitzone';
import { firstSurfaceIssue } from '../../../model/measurement/coplanar';
import type { AnimationClip } from '../../../model/motion';
import type { SceneNode } from '../../../model/scene';
import type { WorkspaceDiagnostic } from '../../../project/workspace/diagnostic';
import { sha256Digest } from '../../../provenance/digest';
import {
  lowerGeometryNode,
  nodeReader,
  type GeometryContext,
  type PrimitiveState,
} from './geometryPrimitives';
import {
  IDENTITY_FRAME,
  checkGraphAcyclic,
  composeAssetFrames,
  resolveChain,
  rootDiagnostic,
  type AssetExactFrame,
  type AssetExactUnitVector,
  type AssetIssue,
  type InstantiatedAssetIr,
  type InstantiatedGeometryNode,
  type InstantiatedSocketConnection,
  type RootLocation,
  type TypedRigContract,
} from './ir';
import type { AssetTexturePlan } from './textureRaster';
import type { GameSpace } from '../../../../../library/sdk/spec/gameNested';
import { lowerSpace } from './spaces';
import { addExact } from './value';

// ── Indexed geometry stage ───────────────────────────────────────────────────────────────────

const ZERO_EXACT: AssetExactUnitVector = IDENTITY_FRAME.origin;

const addExactVec = (a: AssetExactUnitVector, b: AssetExactUnitVector): AssetExactUnitVector => [
  addExact(a[0], b[0]),
  addExact(a[1], b[1]),
  addExact(a[2], b[2]),
];

interface Layout {
  readonly origin: AssetExactUnitVector;
  readonly componentOffset: AssetExactUnitVector;
}

interface GeometryIndex {
  readonly rig: TypedRigContract;
  readonly spaces: GameSpace[];
  readonly boneLayouts: ReadonlyMap<string, AssetExactFrame>;
  readonly geomBones: ReadonlyMap<string, InstantiatedGeometryNode>;
  readonly connections: ReadonlyMap<string, InstantiatedSocketConnection>;
  readonly parentCache: Map<string, string | null>;
  readonly layoutCache: Map<string, Layout | null>;
  readonly context: GeometryContext;
}

const resolveNodeParent = (node: InstantiatedGeometryNode, idx: GeometryIndex): string | null => {
  const cached = idx.parentCache.get(node.id);
  if (cached !== undefined) return cached;
  const requested = idx.connections.get(node.id)?.parentBoneId ?? node.attachmentBoneId;
  if (requested === null || requested === undefined) {
    idx.context.fail(
      node,
      'asset.geometry-parent',
      `Geometry node "${node.id}" has no bone parent.`,
    );
    idx.parentCache.set(node.id, null);
    return null;
  }
  const parent = idx.boneLayouts.has(requested) || idx.geomBones.has(requested) ? requested : null;
  if (parent === null || parent === node.id)
    idx.context.fail(
      node,
      'asset.geometry-parent',
      `Geometry parent "${requested}" is missing or is not a bone.`,
    );
  idx.parentCache.set(node.id, parent);
  return parent;
};

const resolveLayout = (start: string, idx: GeometryIndex): Layout | null =>
  resolveChain(
    start,
    idx.layoutCache,
    (id) => {
      const geomBone = idx.geomBones.get(id);
      if (!geomBone) return undefined;
      return resolveNodeParent(geomBone, idx) ?? undefined;
    },
    () => ({ origin: ZERO_EXACT, componentOffset: ZERO_EXACT }),
    (id, parent) => {
      const conn = idx.connections.get(id);
      if (conn) {
        const frame = composeAssetFrames(
          { ...IDENTITY_FRAME, origin: parent.origin },
          conn.parentPlacement,
        );
        return frame ? { origin: frame.origin, componentOffset: frame.origin } : null;
      }
      const r = nodeReader(idx.context, idx.geomBones.get(id)!);
      const readUnit = (name: string): AssetExactUnitVector | null => {
        const entry = r.props.get(name);
        if (!entry) return ZERO_EXACT;
        const vec = r.vec(entry, 'vec3<unit>');
        return vec === null ? null : [vec[0]!, vec[1]!, vec[2]!];
      };
      const [pivot, pos] = [readUnit('pivot'), readUnit('at')];
      return pivot && pos
        ? {
            origin: addExactVec(addExactVec(pivot, pos), parent.componentOffset),
            componentOffset: parent.componentOffset,
          }
        : null;
    },
  );

interface EmitState extends PrimitiveState {
  readonly idx: GeometryIndex;
  readonly output: SceneNode[];
}

const lowerAndRecord = (node: InstantiatedGeometryNode, state: EmitState): void => {
  const { idx } = state;
  const parentId = resolveNodeParent(node, idx);
  if (parentId === null) return;
  const conn = idx.connections.get(node.id);
  let offset: AssetExactUnitVector | null = null;
  if (!conn && node.kind !== 'locator') {
    const layout = resolveLayout(parentId, idx);
    if (!layout) {
      idx.context.fail(
        node,
        'asset.geometry-layout',
        'Geometry bind layout could not be resolved.',
      );
      return;
    }
    offset = layout.componentOffset.every((v) => v.numerator === 0n)
      ? null
      : layout.componentOffset;
  }
  const connLayout = conn ? resolveLayout(conn.targetBoneId, idx) : null;
  const connFrame: AssetExactFrame | null =
    conn && connLayout ? { ...conn.parentPlacement, origin: connLayout.origin } : null;
  for (const item of lowerGeometryNode(
    node,
    parentId,
    offset,
    state,
    connFrame,
    conn?.span ?? null,
  )) {
    state.output.push(
      item.kind === 'locator' && !item.patch
        ? lowerSpace(idx.context, node, item, idx.rig, idx.spaces)
        : item,
    );
  }
};

const emitNodes = (
  nodes: readonly InstantiatedGeometryNode[],
  ir: InstantiatedAssetIr,
  idx: GeometryIndex,
  planMap: ReadonlyMap<string, AssetTexturePlan>,
): SceneNode[] => {
  const surfaces = new Map<string, InstantiatedAssetIr['surfaces'][number][]>();
  for (const b of ir.surfaces) {
    const list = surfaces.get(b.surface.key);
    if (list) list.push(b);
    else surfaces.set(b.surface.key, [b]);
  }
  const nonFace = nodes.filter((n) => n.kind !== 'face').sort((l, r) => compareText(l.id, r.id));
  const state: EmitState = { idx, surfaces, planMap, context: idx.context, output: [] };
  for (const node of nonFace) lowerAndRecord(node, state);
  return state.output;
};

export const lowerIndexedAssetGeometry = (
  ir: InstantiatedAssetIr,
  plans: readonly AssetTexturePlan[],
  rig: TypedRigContract,
  issue: AssetIssue,
): Readonly<{
  readonly nodes: readonly SceneNode[];
  readonly spaces: readonly GameSpace[];
}> | null => {
  const context: GeometryContext = {
    props: new Map(),
    failed: false,
    report(path, span, code, msg, hint, details) {
      context.failed = true;
      issue(path, span, code, msg, hint, details);
    },
    fail(node, code, msg, span = node.span) {
      context.report(node.sourcePath, span, code, msg);
      return null;
    },
  };
  try {
    const connections = new Map(ir.connections.map((c) => [c.targetBoneId, c]));
    const nodes: InstantiatedGeometryNode[] = [];
    const geomBones = new Map<string, InstantiatedGeometryNode>();
    const walk = (list: readonly InstantiatedGeometryNode[]): void => {
      for (const node of list) {
        nodes.push(node);
        if (node.kind === 'bone') {
          geomBones.set(node.id, node);
          if (!connections.has(node.id) && node.attachmentBoneId === null)
            context.fail(
              node,
              'asset.missing-geometry-parent',
              'A private geometry bone requires a mapped parent or socket authority.',
            );
        }
        if (node.children.length > 0) walk(node.children);
      }
    };
    for (const inst of [...ir.instances].sort((l, r) => compareText(l.id, r.id)))
      walk(inst.geometry);
    const idx: GeometryIndex = {
      rig,
      spaces: [],
      boneLayouts: ir.boneLayouts,
      geomBones,
      connections,
      parentCache: new Map(),
      layoutCache: new Map(
        [...ir.boneLayouts].map(([id, frame]) => [
          id,
          { origin: frame.origin, componentOffset: ZERO_EXACT },
        ]),
      ),
      context,
    };
    const parentOf = new Map<string, string>();
    for (const node of geomBones.values()) {
      const parent = resolveNodeParent(node, idx);
      if (parent !== null && geomBones.has(parent)) parentOf.set(node.id, parent);
    }
    checkGraphAcyclic(
      [...geomBones.keys()].sort(compareText),
      (id) => (parentOf.has(id) ? [parentOf.get(id)!] : []),
      (id) => {
        const node = geomBones.get(id);
        if (node)
          context.fail(
            node,
            'asset.geometry-parent-cycle',
            'Geometry bone parents must be acyclic.',
          );
      },
    );
    if (context.failed) return null;
    const output = emitNodes(nodes, ir, idx, new Map(plans.map((p) => [p.surfaceSymbol.key, p])));
    return context.failed
      ? null
      : deepFreeze({ spaces: idx.spaces, nodes: output.sort((l, r) => compareText(l.id, r.id)) });
  } catch {
    const span =
      ir.instances[0]?.span ??
      ir.surfaces[0]?.span ??
      ir.connections[0]?.span ??
      ir.motions[0]?.span;
    if (span !== undefined)
      context.report(
        ir.instances[0]?.sourcePath ?? ir.asset.key,
        span,
        'asset.canonical-geometry',
        'Canonical geometry lowering failed closed.',
      );
    return null;
  }
};

// ── Scene indexing & CompiledModel finalization ──────────────────────────────────────────────

const checkBudgetEligibility = (
  scene: CompiledModel['scene'],
  explicitBudget: CompiledModel['explicitBudget'],
  ir: InstantiatedAssetIr,
  location: RootLocation,
): WorkspaceDiagnostic[] => {
  if (!explicitBudget) return [];
  if (explicitBudget.kind === 'vehicle') {
    const character = Object.values(scene.nodes).some(
      (n) =>
        n.kind === 'bone' &&
        (n.locomotion || n.limb || (n.role && n.role !== 'root' && n.role !== 'prop')),
    );
    if (
      ir.settings.profile === 'prop' &&
      !ir.settings.crowd &&
      !ir.states &&
      scene.roots.length === 1 &&
      !character
    )
      return [];
    return [
      rootDiagnostic(
        location,
        'asset.ineligible-budget-profile',
        'A vehicle requires one prop root without character joints, crowd playback or stationary states.',
      ),
    ];
  }
  const parts = measureModelParts(scene);
  const { min, max } = partBounds(parts.flatMap((p) => p.vertices));
  const extent = Math.max(...max.map((value, i) => value - min[i]!));
  const joints = new Set(
    parts.flatMap(({ node }) => {
      const parent = node.parentId && scene.nodes[node.parentId];
      return parent && parent.kind === 'bone' && parent.role ? [parent.id] : [];
    }),
  );
  if (extent >= explicitBudget.minExtent && joints.size >= explicitBudget.minJoints) return [];
  return [
    rootDiagnostic(
      location,
      'asset.ineligible-budget-profile',
      `${explicitBudget.kind} requires at least ${explicitBudget.minExtent} m and ${explicitBudget.minJoints} occupied rig joints. Measured ${extent} m and ${joints.size} joints.`,
    ),
  ];
};

export const finalizeCompiledModel = (
  ir: InstantiatedAssetIr,
  rigNodes: readonly SceneNode[],
  geometryNodes: readonly SceneNode[],
  roots: readonly string[],
  animations: Readonly<Record<string, AnimationClip>>,
  plans: readonly AssetTexturePlan[],
  resolution: readonly [number, number],
  location: RootLocation,
  expressionPlans: ReadonlyMap<string, ExpressionPlan>,
):
  | Readonly<{ readonly ok: true; readonly model: CompiledModel }>
  | Readonly<{ readonly ok: false; readonly diagnostics: readonly WorkspaceDiagnostic[] }> => {
  const byKey = <T>(entries: readonly (readonly [string, T])[]) =>
    Object.fromEntries([...entries].sort(([l], [r]) => compareText(l, r)));
  const orderedNodes = [...rigNodes, ...geometryNodes].sort((l, r) => compareText(l.id, r.id));
  const textures = byKey(plans.map((p) => [p.texture.id, p.texture] as const));
  const scene = {
    roots: [...roots].sort(compareText),
    nodes: Object.fromEntries(orderedNodes.map((n) => [n.id, n])),
  };
  const explicitBudget =
    ir.settings.budgetProfile && MODEL_BUDGET_PROFILES[ir.settings.budgetProfile];
  const allDiagnostics = checkBudgetEligibility(scene, explicitBudget, ir, location);
  const hitzones: CompiledHitZone[] = [];
  if (ir.hitzones?.length) {
    const occupied = new Set(
      visibleModelParts(scene)
        .filter(contributesToHitZone)
        .map((node) => node.parentId),
    );
    for (const { inherited, span, ...zone } of ir.hitzones) {
      if (occupied.has(zone.bone)) hitzones.push(zone);
      else if (!inherited)
        allDiagnostics.push(
          rootDiagnostic(
            { ...location, span },
            'asset.empty-hitzone-bone',
            `Hitzone "${zone.id}" references bone "${zone.bone}" without eligible visible geometry.`,
          ),
        );
    }
  }
  const issue = !allDiagnostics.length && firstSurfaceIssue(scene);
  if (issue) {
    let targetLoc = location;
    const pending = ir.instances.flatMap((instance) => instance.geometry);
    while (pending.length) {
      const node = pending.pop()!;
      if (node.id === issue.targets[0]) {
        targetLoc = { ...location, path: node.sourcePath, span: node.span };
        break;
      }
      pending.push(...node.children);
    }
    allDiagnostics.push(rootDiagnostic(targetLoc, 'asset.invalid-surface-overlap', issue.message));
  }
  if (allDiagnostics.length) return deepFreeze({ ok: false as const, diagnostics: allDiagnostics });
  const mergedAnimations = byKey(
    Object.entries(animations).map(([clipId, clip]) => {
      const emit = expressionPlans.get(clipId);
      if (!emit) return [clipId, clip] as const;
      return [
        clipId,
        { ...clip, channels: byKey(Object.entries({ ...clip.channels, ...emit() })) },
      ] as const;
    }),
  );
  return deepFreeze({
    ok: true as const,
    model: {
      id: `model:${sha256Digest(ir.asset.key).slice('sha256:'.length)}`,
      name: ir.asset.name,
      forward: ir.settings.forward,
      ...(explicitBudget && { explicitBudget }),
      ...(ir.settings.profile != null ? { profile: ir.settings.profile } : {}),
      ...(ir.settings.crowd === true ? { crowd: true, crowdFps: ir.settings.crowdFps ?? 30 } : {}),
      textureDensity: 16,
      textureResolution: [resolution[0], resolution[1]],
      scene,
      textures,
      animations: mergedAnimations,
      ...(hitzones.length > 0 ? { hitzones } : {}),
    },
  });
};
