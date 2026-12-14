import {
  createEyeFindings,
  type EyeFindings,
  eyeFailure,
  eyeFix,
  marginalEyes,
} from './eyeEvidence';
import { isExpressionVariantNode } from '../../model/expression';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import { resolveModelViewAxes, type ModelViewAxes } from '../../model/identity';
import type { BoneNode } from '../../model/scene';
import type { AuditDeduction } from '../contract';
import { analyzeRasterStats, type AuditRasterStats } from '../raster/rasterStats';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';

type CraftCheckId =
  | 'craft.primitiveAppropriateness'
  | 'craft.eyePlacement'
  | 'craft.wingedProportions'
  | 'craft.limbCoherence'
  | 'craft.pbrHeadroom'
  | 'craft.silhouetteLayers';

interface CraftFloorCheck {
  readonly id: CraftCheckId;
  readonly passed: boolean;
  readonly blocking: boolean;
  readonly lostPoints: number;
  readonly summary: string;
  readonly targets: readonly string[];
  readonly fix: string;
}

export interface CraftFloorReport {
  /** Shared evidence prepared once for both craft checks and the model quality pillars. */
  readonly eyes: EyeFindings;
  readonly raster: AuditRasterStats;
  readonly checks: readonly CraftFloorCheck[];
  readonly formPenalty: number;
  readonly texturePenalty: number;
  readonly blockingFailures: readonly CraftFloorCheck[];
  readonly deductions: readonly AuditDeduction[];
}

const isAppropriateWedge = (o: AuditObb) => o.jointRole === 'prop' || o.jointRole === 'wing';
const torso = (o: AuditObb) =>
  !o.isPlane && (o.jointRole === 'hips' || o.jointRole === 'spine' || o.jointRole === 'chest');

/** True when an OBB contributes valid angled sculpting (filtering inappropriate wedges). */
export const isRewardedAngledPart = (obb: AuditObb): boolean =>
  obb.primKind === 'wedge' ? isAppropriateWedge(obb) : obb.angled || obb.isPlane;

const passCheck = (id: CraftCheckId, summary: string): CraftFloorCheck => ({
  id,
  passed: true,
  blocking: false,
  lostPoints: 0,
  summary,
  targets: [],
  fix: '',
});

const failCheck = (
  id: CraftCheckId,
  lostPoints: number,
  summary: string,
  targets: readonly string[],
  fix: string,
): CraftFloorCheck => ({
  id,
  passed: false,
  blocking: true,
  lostPoints,
  summary,
  targets: targets.slice(0, 6),
  fix,
});

const isBadPrimitive = (o: AuditObb, totalVol: number): boolean => {
  const share = totalVol > 0 ? o.volume / totalVol : 0;
  if (o.primKind === 'cylinder') return (torso(o) || o.jointRole === 'tail') && share > 0.015;
  if (o.primKind !== 'wedge' || isAppropriateWedge(o)) return false;
  if (torso(o) || o.jointRole === 'head' || o.jointRole === 'end_limb') return share > 0.005;
  return (o.jointRole === 'lower_limb' || o.jointRole === 'upper_limb') && share > 0.03;
};

const checkPrimitiveAppropriateness = (
  profile: AssetQualityProfile,
  obbs: readonly AuditObb[],
): CraftFloorCheck => {
  if (profile !== 'creature') {
    return passCheck('craft.primitiveAppropriateness', 'Applies to creature profile.');
  }
  const totalVol = obbs.reduce((s, o) => s + (o.isPlane ? 0 : o.volume), 0);
  const badTargets = obbs.filter((o) => isBadPrimitive(o, totalVol)).map((o) => o.nodeId);
  if (badTargets.length === 0) {
    return passCheck(
      'craft.primitiveAppropriateness',
      'Primitives match organic and armored roles cleanly.',
    );
  }
  return failCheck(
    'craft.primitiveAppropriateness',
    Math.min(8, badTargets.length * 3),
    `Inappropriate wedge/cylinder on organic anatomy: ${badTargets.slice(0, 4).join(', ')}.`,
    badTargets,
    'Replace muzzle/chest/boot wedges and furry-tail cylinders with layered angled cubes and plane tufts.',
  );
};

const checkEyePlacement = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  profile: AssetQualityProfile,
  findings: EyeFindings,
): CraftFloorCheck => {
  const failure = eyeFailure(model, { scene, profile, findings });
  if (failure === marginalEyes)
    return {
      ...failCheck('craft.eyePlacement', 2, failure, model.faceRig?.heads ?? [], eyeFix),
      blocking: false,
    };
  return failure
    ? failCheck('craft.eyePlacement', 5, failure, model.faceRig?.heads ?? [], eyeFix)
    : passCheck('craft.eyePlacement', 'Facial evidence requirements satisfied.');
};

const axisSpan = (obbs: readonly AuditObb[], axis: 0 | 2): number =>
  obbs.length > 0
    ? Math.max(...obbs.map((o) => o.aabbMax[axis]!)) -
      Math.min(...obbs.map((o) => o.aabbMin[axis]!))
    : 0;

const measureWingSweep = (wingBones: readonly BoneNode[], wingObbs: readonly AuditObb[]) => {
  const hasAngledSweep =
    wingBones.some((b) => b.transform.rotation.some((r) => Math.abs(r) >= 4)) ||
    wingObbs.some((o) => (o.primKind !== 'wedge' && o.angled) || o.isPlane);
  const ys = wingObbs.map((o) => o.center[1]);
  const centerYSpread = ys.length > 0 ? Math.max(...ys) - Math.min(...ys) : 0;
  return { hasAngledSweep, centerYSpread, swept: hasAngledSweep || centerYSpread >= 2.0 };
};

const checkWingedProportions = (
  profile: AssetQualityProfile,
  axes: ModelViewAxes,
  scene: AuditSceneGeometry,
  bones: readonly BoneNode[],
): CraftFloorCheck => {
  const wingBones = bones.filter((b) => b.role === 'wing');
  if (profile !== 'creature' || wingBones.length === 0) {
    return passCheck('craft.wingedProportions', 'No winged rig proportions required.');
  }
  const {
    lateral: [lat],
  } = axes;
  const wingIds = new Set(wingBones.map((b) => b.id));
  const torsoWidth = axisSpan(scene.obbs.filter(torso), lat);
  const wingObbs = scene.obbs.filter((o) => o.parentId !== null && wingIds.has(o.parentId));
  const wingspan = axisSpan(wingObbs, lat);
  const sweep = measureWingSweep(wingBones, wingObbs);
  const passed =
    (torsoWidth <= 0 || wingspan >= 1.6 * torsoWidth) && wingObbs.length >= 4 && sweep.swept;
  if (passed) {
    return passCheck(
      'craft.wingedProportions',
      `Wingspan ${wingspan.toFixed(1)}u (${(wingspan / Math.max(1, torsoWidth)).toFixed(2)}x torso) with swept plumage.`,
    );
  }
  return failCheck(
    'craft.wingedProportions',
    5,
    `Winged creature failed span/sweep (wingspan=${wingspan.toFixed(1)}u vs torso=${torsoWidth.toFixed(1)}u, angledSweep=${sweep.hasAngledSweep}, ySpread=${sweep.centerYSpread.toFixed(1)}u).`,
    wingBones.map((b) => b.id),
    'Use >= 1.6x torso wingspan with angled 26-32deg wing segments and feathered plane plumage.',
  );
};

const clusterGroundedFeet = (obbs: readonly AuditObb[]): AuditObb[] => {
  const grounded = obbs.filter((o) => !o.isPlane && o.aabbMin[1] <= 0.6);
  const clusters: AuditObb[] = [];
  for (const o of grounded) {
    const merged = clusters.some(
      (c) => Math.hypot(c.center[0] - o.center[0], c.center[2] - o.center[2]) < 1.5,
    );
    if (!merged) clusters.push(o);
  }
  return clusters;
};

const collectSubtreeBoneIds = (rootId: string, bones: readonly BoneNode[]): Set<string> => {
  const ids = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const b of bones) {
      if (b.parentId !== null && ids.has(b.parentId) && !ids.has(b.id)) {
        ids.add(b.id);
        grew = true;
      }
    }
  }
  return ids;
};

const legColumnCount = (
  boneId: string,
  obbs: readonly AuditObb[],
  groundedFeet: readonly AuditObb[],
  bones: readonly BoneNode[],
): number => {
  const subtree = collectSubtreeBoneIds(boneId, bones);
  const direct = obbs.filter((o) => !o.isPlane && o.parentId !== null && subtree.has(o.parentId));
  if (direct.length >= 2) return direct.length;
  const baseFoot =
    direct.find((o) => o.aabbMin[1] <= 0.6) ??
    groundedFeet.find((f) => f.parentId !== null && subtree.has(f.parentId));
  if (!baseFoot) return direct.length;
  return obbs.filter(
    (o) =>
      !o.isPlane &&
      Math.hypot(o.center[0] - baseFoot.center[0], o.center[2] - baseFoot.center[2]) <= 2.5,
  ).length;
};

const longWingedHaunch = (
  bones: readonly BoneNode[],
  scene: AuditSceneGeometry,
  axes: ModelViewAxes,
) => {
  if (!bones.some((b) => b.role === 'wing')) return false;
  const body = scene.obbs.filter(torso);
  return (
    body.some((o) => o.jointRole === 'hips') &&
    axisSpan(body, axes.forward[0]) > 1.15 * axisSpan(body, axes.lateral[0])
  );
};

const checkLimbCoherence = (
  axes: ModelViewAxes,
  profile: AssetQualityProfile,
  scene: AuditSceneGeometry,
  bones: readonly BoneNode[],
): CraftFloorCheck => {
  const ok = passCheck('craft.limbCoherence', 'Limb grounding and articulation coherent.');
  if (profile !== 'creature') return ok;
  const legBones = bones.filter((b) => b.role === 'upper_limb' && b.limb === 'leg');
  const expectsQuad =
    legBones.length >= 4 ||
    bones.some((b) => b.locomotion === 'quadruped') ||
    longWingedHaunch(bones, scene, axes);
  const groundedFeet = clusterGroundedFeet(scene.obbs);
  const shortLegs = legBones
    .filter((b) => legColumnCount(b.id, scene.obbs, groundedFeet, bones) < 2)
    .map((b) => b.id);
  const missingFeet = expectsQuad && groundedFeet.length < 4;
  if (!missingFeet && shortLegs.length === 0) return ok;
  return {
    id: 'craft.limbCoherence',
    passed: false,
    blocking: true,
    lostPoints: 6,
    summary: missingFeet
      ? `Quadruped/winged-quadruped has ${groundedFeet.length} grounded feet (expected 4 with minY <= 0.6u).`
      : `Leg bone(s) lack >= 2 articulated segments: ${shortLegs.join(', ')}.`,
    targets: missingFeet ? ['root'] : shortLegs.slice(0, 6),
    fix: missingFeet
      ? 'Use winged_quadruped/quadruped rig with 4 grounded feet (minY <= 0.6u) and >= 2 segments per leg.'
      : 'Split single-block legs into >= 2 segments (thigh/shin/paw).',
  };
};

const checkPbrHeadroom = (badTargets: readonly string[]): CraftFloorCheck => {
  if (badTargets.length === 0) {
    return passCheck(
      'craft.pbrHeadroom',
      'Metallic and matte albedo luminance headroom within PBR range.',
    );
  }
  return failCheck(
    'craft.pbrHeadroom',
    4,
    `PBR luminance headroom violation (metallic L<0.42 crush or large matte L>0.94 clip) at ${badTargets.slice(0, 3).join(', ')}.`,
    badTargets,
    'Raise metallic (>=0.6) chart albedo luminance >= 0.42 and keep large matte charts <= 0.94.',
  );
};

const checkSilhouetteLayers = (
  profile: AssetQualityProfile,
  model: CompiledModel,
  scene: AuditSceneGeometry,
): CraftFloorCheck => {
  if (profile !== 'creature') {
    return passCheck('craft.silhouetteLayers', 'Applies to creature profile.');
  }
  const nonExprPlanes = scene.obbs.filter((o) => {
    const n = model.scene.nodes[o.nodeId];
    return o.isPlane && n !== undefined && !isExpressionVariantNode(n);
  }).length;
  const sculpted = scene.obbs.filter((o) => !o.isPlane && isRewardedAngledPart(o)).length;
  if (nonExprPlanes >= 1 || (sculpted >= 2 && scene.maxBoneDepth >= 3 && scene.obbs.length >= 8)) {
    return passCheck(
      'craft.silhouetteLayers',
      `Layered creature silhouette (${nonExprPlanes} decorative planes, ${sculpted} sculpted angled parts).`,
    );
  }
  return failCheck(
    'craft.silhouetteLayers',
    4,
    `Creature lacks layered silhouette breakup (planes=${nonExprPlanes}, sculpted=${sculpted}).`,
    [],
    'Add cutout plane fur tufts/feathers/fins or angled multi-part sub-sculpts.',
  );
};

/** Evaluate deterministic Anti-Derp Craft Floor checks on a compiled asset. */
export const evaluateCraftFloor = (
  profile: AssetQualityProfile,
  model: CompiledModel,
  scene: AuditSceneGeometry,
): CraftFloorReport => {
  const raster = analyzeRasterStats(scene, model.textures);
  const bones = Object.values(model.scene.nodes).filter((n): n is BoneNode => n.kind === 'bone');
  const axes = resolveModelViewAxes(model.forward);
  const eyes = createEyeFindings(model, scene);
  const checks: readonly CraftFloorCheck[] = [
    checkPrimitiveAppropriateness(profile, scene.obbs),
    checkEyePlacement(model, scene, profile, eyes),
    checkWingedProportions(profile, axes, scene, bones),
    checkLimbCoherence(axes, profile, scene, bones),
    checkPbrHeadroom(raster.badPbrHeadroomTargets),
    checkSilhouetteLayers(profile, model, scene),
  ];
  const blockingFailures = checks.filter((c) => !c.passed && c.blocking);
  const formPenalty = checks
    .filter((c) => !c.passed && c.id !== 'craft.pbrHeadroom')
    .reduce((s, c) => s + c.lostPoints, 0);
  const pbr = checks.find((c) => c.id === 'craft.pbrHeadroom');
  const texturePenalty = pbr && !pbr.passed ? pbr.lostPoints : 0;
  const deductions: AuditDeduction[] = checks
    .filter((c) => !c.passed)
    .map((c) => ({
      metricId: c.id,
      pillar: c.id === 'craft.pbrHeadroom' ? ('texture' as const) : ('form' as const),
      lostPoints: c.lostPoints,
      summary: c.summary,
      targets: c.targets,
      fix: c.fix,
    }));
  return { eyes, raster, checks, formPenalty, texturePenalty, blockingFailures, deductions };
};
