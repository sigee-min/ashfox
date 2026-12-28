import { jointBinding } from '../../model/joint';
import { auditSubmetric, ramp, round2 } from '@ashfox/internal-contracts';
import type { BakedClip, RigJoint } from '../../animation/contract';
import { quatFromEulerXyzDeg } from '../../animation/quat';
import type { AssetQualityProfile, CompiledModel } from '../../model/compiled';
import type { AnimationClip } from '../../model/motion';
import { evaluateMotionQuality } from './motion';
import {
  makePillarDeduction,
  PROFILE_WEIGHTS,
  type AuditDeduction,
  type AuditPillarReport,
} from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { WorldPose } from '../../animation/worldPose';
import type { AuditRasterStats } from '../raster/rasterStats';

const toBakedClips = (animations: Readonly<Record<string, AnimationClip>>): BakedClip[] =>
  Object.values(animations).map((clip) => ({
    id: clip.id,
    name: clip.name,
    purpose: clip.purpose,
    duration: clip.durationSeconds,
    fps: clip.fps,
    loop: clip.loop === 'loop' ? 'loop' : 'once',
    loopMode: clip.loop,
    channels: Object.values(clip.channels).map((ch) => ({
      jointId: ch.targetNodeId,
      property: ch.property,
      keys: ch.keys.map((k) => {
        const nums: readonly [number, number, number] = [
          typeof k.value[0] === 'number' ? k.value[0] : 0,
          typeof k.value[1] === 'number' ? k.value[1] : 0,
          typeof k.value[2] === 'number' ? k.value[2] : 0,
        ];
        return {
          time: k.timeSeconds,
          value: ch.property === 'rotation' ? (k.quaternion ?? quatFromEulerXyzDeg(nums)) : nums,
          interpolation: k.interpolation === 'step' ? 'step' : 'linear',
        };
      }),
    })),
    cues: clip.cues ?? [],
    sampledFrames: Math.max(2, Math.round(clip.durationSeconds * clip.fps)),
  }));

export const evaluateRigPillar = (
  profile: AssetQualityProfile,
  model: CompiledModel,
  scene: AuditSceneGeometry,
  raster: AuditRasterStats,
  restWorld?: ReadonlyMap<string, WorldPose>,
): { readonly pillar: AuditPillarReport; readonly deductions: readonly AuditDeduction[] } => {
  const w = PROFILE_WEIGHTS[profile];
  let ratio: number;
  let rigDetail: string;
  if (profile === 'creature') {
    const clips = toBakedClips(model.animations);
    const joints: RigJoint[] = Object.values(model.scene.nodes)
      .filter((node) => node.kind === 'bone')
      .map((node) => ({
        id: node.id,
        parentId: node.parentId,
        ...jointBinding(node),
        channels: ['position', 'rotation', 'scale'],
        restPosition: node.transform.pivot,
        restRotation: quatFromEulerXyzDeg(node.transform.rotation),
        restScale: node.transform.scale,
      }));
    const motion = evaluateMotionQuality({ clips, joints, model, obbs: scene.obbs, restWorld });
    const skeletonRatio = 0.7 * ramp(scene.boneCount, 3, 9) + 0.3 * ramp(scene.maxBoneDepth, 1, 3);
    ratio = 0.4 * skeletonRatio + 0.6 * (clips.length === 0 ? 0 : motion.score / 100);
    rigDetail = `${scene.boneCount} bones (depth ${scene.maxBoneDepth}), motionAudit=${motion.score}/100, clips=${clips.length}.`;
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
