import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { AnimationClip } from '../../model/motion';
import type { BoneNode, SceneNode } from '../../model/scene';
import type { AuditGateResult } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './geometry';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
  prepareBonePoseSampler,
  transformObb,
  type PosedTransform,
} from './poseObb';
import { obbPenetrationDepth, obbsTouchWithin } from './shearedBox';

const MAX_SEAM_GAP = 0.4;
const MAX_DISTAL_TORSO_CLIP = 0.7;
const MAX_PROXIMAL_PARENT_CLIP = 2.2;
const MAX_PROXIMAL_OTHER_CLIP = 1.2;
const MIN_FLOOR_Y = -0.5;
const MAX_PAW_GROUND_Y = 0.6;

interface SeamPair {
  readonly parentId: string;
  readonly childId: string;
}

const skipJointGate = (message: string): AuditGateResult => ({
  id: 'articulated_joint_integrity',
  passed: true,
  message,
  targets: [],
  fix: '',
});

const groupSolidsByBone = (obbs: readonly AuditObb[]): Map<string, AuditObb[]> => {
  const byBone = new Map<string, AuditObb[]>();
  for (const obb of obbs) {
    if (obb.isPlane || obb.parentId === null) continue;
    const list = byBone.get(obb.parentId);
    if (list) list.push(obb);
    else byBone.set(obb.parentId, [obb]);
  }
  return byBone;
};

const hasArticulatedChains = (
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
  legs: ReadonlySet<string>,
): boolean => {
  const parentsWithChildLeg = new Set<string>();
  for (const b of bones) {
    if (
      b.parentId !== null &&
      solidsByBone.has(b.id) &&
      solidsByBone.has(b.parentId) &&
      legs.has(b.id) &&
      legs.has(b.parentId)
    ) {
      parentsWithChildLeg.add(b.parentId);
    }
  }
  const legChainRoots = bones.filter(
    (b) => parentsWithChildLeg.has(b.id) && (b.parentId === null || !legs.has(b.parentId)),
  );
  return legChainRoots.length >= 4;
};

const collectSeamPairs = (
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): readonly SeamPair[] =>
  bones
    .filter((b) => b.parentId !== null && solidsByBone.has(b.id) && solidsByBone.has(b.parentId))
    .map((b) => ({ parentId: b.parentId!, childId: b.id }))
    .sort((a, b) => compareText(a.parentId, b.parentId) || compareText(a.childId, b.childId));

const collectTargetClips = (model: CompiledModel): readonly AnimationClip[] =>
  Object.values(model.animations)
    .filter((c) => Object.values(c.channels).some((ch) => ch.keys.length > 1))
    .sort((a, b) => compareText(a.name, b.name));

const pairTouches = (
  parentSolids: readonly AuditObb[],
  childSolids: readonly AuditObb[],
): boolean => {
  for (const p of parentSolids) {
    for (const c of childSolids) {
      if (obbsTouchWithin(p, c, MAX_SEAM_GAP)) return true;
    }
  }
  return false;
};

const findSeamGapIssue = (
  label: string,
  seams: readonly SeamPair[],
  posedByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  for (const seam of seams) {
    const pSolids = posedByBone.get(seam.parentId);
    const cSolids = posedByBone.get(seam.childId);
    if (!pSolids || !cSolids || pairTouches(pSolids, cSolids)) continue;
    return `Joint seam separation (> ${MAX_SEAM_GAP.toFixed(2)}u) between "${seam.parentId}" and "${seam.childId}" at ${label}.`;
  }
  return null;
};

const isProximalShoulderDislocated = (
  limbSolid: AuditObb,
  torsoSolids: readonly AuditObb[],
): boolean => {
  const touchesTorso = torsoSolids.some((tObb) => obbsTouchWithin(limbSolid, tObb, MAX_SEAM_GAP));
  if (touchesTorso) return false;
  const torsoMinY = Math.min(...torsoSolids.map((t) => t.aabbMin[1]));
  const torsoMaxY = Math.max(...torsoSolids.map((t) => t.aabbMax[1]));
  return limbSolid.center[1] >= torsoMinY - 1.5 && limbSolid.center[1] <= torsoMaxY + 1.5;
};

const findTorsoSolidsClip = (
  label: string,
  limbId: string,
  lObb: AuditObb,
  torsoSolids: readonly AuditObb[],
  limit: number,
  proximalToTorso: boolean,
): string | null => {
  if (proximalToTorso && isProximalShoulderDislocated(lObb, torsoSolids)) {
    return `Dislocated shoulder/hip solid "${lObb.nodeId}" (${limbId}) detached (> ${MAX_SEAM_GAP.toFixed(2)}u) from torso at ${label}.`;
  }
  for (const tObb of torsoSolids) {
    const depth = obbPenetrationDepth(lObb, tObb);
    if (depth > limit) {
      return `Limb-torso clip (${depth.toFixed(2)}u > ${limit.toFixed(2)}u) between "${lObb.nodeId}" (${limbId}) and "${tObb.nodeId}" at ${label}.`;
    }
  }
  return null;
};

const clipLimitForPair = (proximal: boolean, parentId: string | null, torsoId: string): number =>
  !proximal
    ? MAX_DISTAL_TORSO_CLIP
    : torsoId === parentId
      ? MAX_PROXIMAL_PARENT_CLIP
      : MAX_PROXIMAL_OTHER_CLIP;

const checkLimbAgainstTorso = (
  label: string,
  limbId: string,
  limbSolids: readonly AuditObb[],
  torsoEntries: readonly (readonly [string, readonly AuditObb[]])[],
  parentId: string | null,
): string | null => {
  const proximal = torsoEntries.some(([id]) => id === parentId);
  for (const lObb of limbSolids) {
    for (const [torsoId, torsoSolids] of torsoEntries) {
      const hit = findTorsoSolidsClip(
        label,
        limbId,
        lObb,
        torsoSolids,
        clipLimitForPair(proximal, parentId, torsoId),
        proximal && torsoId === parentId,
      );
      if (hit) return hit;
    }
  }
  return null;
};

const findLimbClipIssue = (
  label: string,
  limbIds: readonly string[],
  torsoIds: readonly string[],
  posedByBone: ReadonlyMap<string, readonly AuditObb[]>,
  nodes: Readonly<Record<string, SceneNode>>,
): string | null => {
  const torsoEntries = torsoIds
    .map((id) => [id, posedByBone.get(id) ?? []] as const)
    .filter((entry) => entry[1].length > 0);
  if (torsoEntries.length === 0) return null;
  for (const limbId of limbIds) {
    const limbSolids = posedByBone.get(limbId);
    if (!limbSolids || limbSolids.length === 0) continue;
    const parentId = nodes[limbId]?.parentId ?? null;
    const hit = checkLimbAgainstTorso(label, limbId, limbSolids, torsoEntries, parentId);
    if (hit) return hit;
  }
  return null;
};

const obbWorldMinY = (o: AuditObb): number =>
  o.center[1] -
  (Math.abs(o.ax[1]) * o.half[0] + Math.abs(o.ay[1]) * o.half[1] + Math.abs(o.az[1]) * o.half[2]);

const findFloorPenetrationIssue = (
  label: string,
  posedSolids: readonly AuditObb[],
): string | null => {
  let minY = Infinity;
  for (const obb of posedSolids) minY = Math.min(minY, obbWorldMinY(obb));
  if (Number.isFinite(minY) && minY < MIN_FLOOR_Y) {
    return `Floor penetration minY = ${minY.toFixed(2)}u (< ${MIN_FLOOR_Y.toFixed(2)}u) at ${label}.`;
  }
  return null;
};

const poseSolids = (
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
): { readonly byBone: Map<string, AuditObb[]>; readonly all: AuditObb[] } => {
  const byBone = new Map<string, AuditObb[]>();
  const all: AuditObb[] = [];
  for (const [boneId, list] of solidsByBone) {
    const posedList = list.map((o) => transformObb(o, restWorld, posedWorld));
    byBone.set(boneId, posedList);
    all.push(...posedList);
  }
  return { byBone, all };
};

interface AuditContext {
  readonly model: CompiledModel;
  readonly seams: readonly SeamPair[];
  readonly limbIds: readonly string[];
  readonly torsoIds: readonly string[];
  readonly solidsByBone: ReadonlyMap<string, readonly AuditObb[]>;
  readonly restWorld: ReadonlyMap<string, PosedTransform>;
}

const evaluateFrame = (
  label: string,
  posedWorld: ReadonlyMap<string, PosedTransform>,
  ctx: AuditContext,
): string | null => {
  const { byBone, all } = poseSolids(ctx.solidsByBone, ctx.restWorld, posedWorld);
  return (
    findSeamGapIssue(label, ctx.seams, byBone) ??
    findLimbClipIssue(label, ctx.limbIds, ctx.torsoIds, byBone, ctx.model.scene.nodes) ??
    findFloorPenetrationIssue(label, all)
  );
};

const collectClipIssues = (clips: readonly AnimationClip[], ctx: AuditContext): string[] => {
  const issues: string[] = [];
  const restHit = evaluateFrame('rest', ctx.restWorld, ctx);
  if (restHit) issues.push(restHit);
  for (const clip of clips) {
    const samplePose = prepareBonePoseSampler(ctx.model.scene.nodes, buildChannelLookup(clip));
    for (const t of collectClipSampleTimes(clip)) {
      const posed = samplePose(t);
      const hit = evaluateFrame(`${clip.name}@${t.toFixed(2)}s`, posed, ctx);
      if (hit) {
        issues.push(hit);
        break;
      }
    }
    if (issues.length >= 6) break;
  }
  return issues;
};

const findUngroundedPawIssue = (
  bones: readonly BoneNode[],
  solidsByBone: ReadonlyMap<string, readonly AuditObb[]>,
): string | null => {
  for (const bone of bones) {
    if (bone.limb !== 'leg' || bone.role !== 'end_limb') continue;
    const solids = solidsByBone.get(bone.id);
    if (!solids?.length) continue;
    const footMinY = Math.min(...solids.map(obbWorldMinY));
    if (footMinY > MAX_PAW_GROUND_Y) {
      return `Leg end "${bone.id}" paw is ungrounded (minY=${footMinY.toFixed(2)}u > ${MAX_PAW_GROUND_Y}u).`;
    }
  }
  return null;
};

/** Evaluate joint-seam continuity, limb-torso clearance, and floor contact across bent frames. */
export const evaluateJointIntegrityGate = (
  model: CompiledModel | undefined,
  scene: AuditSceneGeometry,
  restWorld?: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  if (!model || model.profile !== 'creature' || scene.boneCount < 6) {
    return skipJointGate('Articulated joint integrity check applies to multi-segment creatures.');
  }
  const bones = Object.values(model.scene.nodes).filter(
    (n): n is BoneNode => n.kind === 'bone' && scene.visibleNodeIds.has(n.id),
  );
  const solidsByBone = groupSolidsByBone(scene.obbs);
  const legs = new Set<string>(bones.filter((b) => b.limb === 'leg').map((b) => b.id));
  if (!hasArticulatedChains(bones, solidsByBone, legs)) {
    return skipJointGate('Non-articulated rig; multi-segment joint integrity check skipped.');
  }
  const clips = collectTargetClips(model);
  const seams = collectSeamPairs(bones, solidsByBone);
  const limbIds = [...legs];
  const torsoIds = bones
    .filter((b) => b.role === 'hips' || b.role === 'spine' || b.role === 'chest')
    .map((b) => b.id);
  const ctx: AuditContext = {
    model,
    seams,
    limbIds,
    torsoIds,
    solidsByBone,
    restWorld: restWorld ?? poseBonesAt(model.scene.nodes, new Map(), 0),
  };
  const issues = collectClipIssues(clips, ctx);
  const pawIssue = findUngroundedPawIssue(bones, solidsByBone);
  if (pawIssue) issues.push(pawIssue);
  const passed = issues.length === 0;
  return {
    id: 'articulated_joint_integrity',
    passed,
    message: passed
      ? `Verified ${seams.length} articulated joint seams and floor contact across ${clips.length} motion clip(s).`
      : issues[0]!,
    targets: issues.slice(0, 6),
    fix: 'Overlap adjacent bone geometry past joint pivots, keep distal limbs clear of torso solids, and keep posed worldMin[1] >= -0.50u.',
  };
};
