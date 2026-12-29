import { auditSubmetric, ramp, round2 } from '@ashfox/internal-contracts';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import { evaluateMotionScore } from './motion';
import {
  makePillarDeduction,
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
} from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { WorldPose } from '../../animation/worldPose';
import type { AuditRasterStats } from '../raster/rasterStats';

export const evaluateRigPillar = (
  profile: AssetQualityProfile,
  model: CompiledModel,
  scene: AuditSceneGeometry,
  raster: AuditRasterStats,
  restWorld: ReadonlyMap<string, WorldPose>,
  held: string | undefined,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const w = PROFILE_WEIGHTS[profile];
  let ratio: number;
  let rigDetail: string;
  if (profile === 'creature') {
    const clipCount = Object.keys(model.animations).length;
    const motionScore = evaluateMotionScore(model, scene.obbs, restWorld, held);
    const skeletonRatio = 0.7 * ramp(scene.boneCount, 3, 9) + 0.3 * ramp(scene.maxBoneDepth, 1, 3);
    ratio = 0.4 * skeletonRatio + 0.6 * (clipCount === 0 ? 0 : motionScore / 100);
    rigDetail = `${scene.boneCount} bones (depth ${scene.maxBoneDepth}), motionAudit=${motionScore}/100, clips=${clipCount}.`;
  } else {
    const cleanHierarchy = !scene.hasOrphanEmptyBones && scene.obbs.length >= 1;
    ratio = cleanHierarchy ? 1.0 : 0.35;
    rigDetail = `cleanHierarchy=${cleanHierarchy}, bones=${scene.boneCount}, clips=${Object.values(model.animations).length}.`;
  }
  const ppuScore =
    profile === 'block' ? ramp(raster.meanPpu, 0.5, 1.0) : ramp(raster.meanPpu, 1.0, 2.0);
  const uvRatio =
    ppuScore *
    (0.7 + 0.18 * raster.ppuConsistency + 0.12 * ramp(raster.atlasUtilization, 0.08, 0.45));
  const metrics = [
    auditSubmetric(
      'rig.rigAndMotion',
      profile === 'creature' ? 'Skeleton Depth & Idle Motion' : 'Hierarchy & Rig Cleanliness',
      ratio,
      w.rigAndMotion,
      ratio,
      1.0,
      rigDetail,
    ),
    auditSubmetric(
      'rig.uvEfficiency',
      'UV Density & Atlas Packing',
      uvRatio,
      w.uvEfficiency,
      raster.meanPpu,
      profile === 'block' ? 1.0 : 2.0,
      `meanPpu=${round2(raster.meanPpu)}, ppuConsistency=${round2(raster.ppuConsistency)}, atlasUtil=${Math.round(raster.atlasUtilization * 100)}%.`,
    ),
  ] as const;
  const deductions = [
    makePillarDeduction(
      'rig',
      metrics[0],
      profile === 'creature'
        ? `Rig/motion incomplete (${rigDetail}).`
        : `Static hierarchy has empty orphan bones or lacks secondary structure (${rigDetail}).`,
      profile === 'creature'
        ? 'Build >= 9 hierarchical bones and animate >= 5 joints cleanly in `motion idle` plus a second clip.'
        : 'Remove unused empty bones.',
    ),
    makePillarDeduction(
      'rig',
      metrics[1],
      `UV density/packing (${metrics[1].detail}).`,
      'Use density = 2 for creature/prop (density = 1 for block) with consistent texel scale and auto-atlas.',
    ),
  ].filter((d): d is AuditDeduction => d !== null);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  return {
    pillar: { id: 'rig', label: 'Rig & UV Craft', score, maxScore: w.rigMax, metrics },
    deductions,
  };
};
