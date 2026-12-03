import { conjugateQuat } from '../../animation/quat';
import { sub3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip } from '../../model/motion';
import { boneIsOrDescendsFrom, pointDistanceToObb } from './exprAudit';
import type { AuditGateId, AuditGateResult } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
  rotateVec,
  transformObb,
  type PosedTransform,
} from './poseObb';

const IDENTITY_POSE: PosedTransform = {
  pos: [0, 0, 0],
  quat: [0, 0, 0, 1],
  scale: [1, 1, 1],
};

const FOREPART_RE = /(?:^|[/_])(?:foregrip|vertical_grip|handguard|shroud|forend_pump)(?:$|[/_])/i;
const UTILITY_CLIP_RE =
  /(?:crawl|incap|revive|triage|heal|climb|swim|fall|collapse|death|die|sleep)/i;
const COUPLED_FPS_CLIP_RE = /^(?:idle_ready|ads_aim|fire_recoil|melee_bash)$/i;
const RELOAD_MAG_CLIP_RE = /reload_(?:mag|sidearm)/i;
const BOLT_CLIP_RE = /(?:fire_recoil|reload_mag|reload_sidearm|shotgun_pump|reload_shotgun_shell)/i;

const skipGate = (id: AuditGateId, message: string, fix: string): AuditGateResult => ({
  id,
  passed: true,
  message,
  targets: [],
  fix,
});

const obbSamplePoints = (obb: AuditObb): readonly Vec3[] => {
  const out: Vec3[] = [obb.center];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        out.push([
          obb.center[0] +
            sx * obb.ax[0] * obb.half[0] +
            sy * obb.ay[0] * obb.half[1] +
            sz * obb.az[0] * obb.half[2],
          obb.center[1] +
            sx * obb.ax[1] * obb.half[0] +
            sy * obb.ay[1] * obb.half[1] +
            sz * obb.az[1] * obb.half[2],
          obb.center[2] +
            sx * obb.ax[2] * obb.half[0] +
            sy * obb.ay[2] * obb.half[1] +
            sz * obb.az[2] * obb.half[2],
        ]);
      }
    }
  }
  return out;
};

const obbPairDistance = (a: AuditObb, b: AuditObb): number => {
  let minDist = Infinity;
  for (const pt of obbSamplePoints(a)) minDist = Math.min(minDist, pointDistanceToObb(pt, b));
  for (const pt of obbSamplePoints(b)) minDist = Math.min(minDist, pointDistanceToObb(pt, a));
  return minDist;
};

const minSetDistance = (setA: readonly AuditObb[], setB: readonly AuditObb[]): number => {
  let best = Infinity;
  for (const a of setA) {
    for (const b of setB) {
      const dist = obbPairDistance(a, b);
      if (dist < best) best = dist;
    }
  }
  return best;
};

const poseObbs = (
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posed: ReadonlyMap<string, PosedTransform>,
): readonly AuditObb[] => obbs.map((o) => transformObb(o, restWorld, posed));

const vecDist = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const hasTwoHandedFirearm = (model: CompiledModel, foreObbs: readonly AuditObb[]): boolean => {
  if (foreObbs.length > 0) return true;
  return Object.values(model.scene.nodes).some(
    (n) => n.kind === 'locator' && (n.name.endsWith('/foregrip') || n.name.endsWith('/stock_butt')),
  );
};

const checkTwoHandedClip = (
  model: CompiledModel,
  clip: AnimationClip,
  leftArmObbs: readonly AuditObb[],
  foreObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const chMap = buildChannelLookup(clip);
  for (const t of collectClipSampleTimes(clip)) {
    const posed = poseBonesAt(model.scene.nodes, chMap, t);
    const dist = minSetDistance(
      poseObbs(leftArmObbs, restWorld, posed),
      poseObbs(foreObbs, restWorld, posed),
    );
    if (dist > 2.4) {
      return `${clip.name}@${t.toFixed(2)}s: left_arm is ${dist.toFixed(2)}u from firearm foregrip/handguard (max 2.40u).`;
    }
  }
  return null;
};

const checkTwoHandedRest = (
  leftArmObbs: readonly AuditObb[],
  foreObbs: readonly AuditObb[],
): readonly string[] => {
  const dist = minSetDistance(leftArmObbs, foreObbs);
  return dist > 2.4
    ? [`rest: left_arm is ${dist.toFixed(2)}u from firearm foregrip/handguard (max 2.40u).`]
    : [];
};

const evaluateTwoHandedFirearmGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const fix =
    'In biped firearm stances, bring left_arm across the chest to cradle the foregrip/handguard within 2.40u.';
  const nodes = model.scene.nodes;
  if (!nodes['left_arm'] || !nodes['right_arm'] || nodes['camera_root']) {
    return skipGate('two_handed_firearm_grip', 'Not a third-person biped rig.', fix);
  }
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const foreObbs = solids.filter(
    (o) =>
      FOREPART_RE.test(o.nodeId) &&
      boneIsOrDescendsFrom(o.parentId, 'right_arm', scene.boneParents),
  );
  if (!hasTwoHandedFirearm(model, foreObbs) || foreObbs.length === 0) {
    return skipGate('two_handed_firearm_grip', 'No two-handed firearm mounted on right_arm.', fix);
  }
  const leftArmObbs = solids.filter((o) =>
    boneIsOrDescendsFrom(o.parentId, 'left_arm', scene.boneParents),
  );
  if (leftArmObbs.length === 0) {
    return {
      id: 'two_handed_firearm_grip',
      passed: false,
      message: 'left_arm has no solid geometry to support two-handed firearm.',
      targets: ['left_arm'],
      fix,
    };
  }
  const clips = Object.values(model.animations).filter((c) => !UTILITY_CLIP_RE.test(c.name));
  const issues =
    clips.length === 0
      ? checkTwoHandedRest(leftArmObbs, foreObbs)
      : clips
          .map((clip) => checkTwoHandedClip(model, clip, leftArmObbs, foreObbs, restWorld))
          .filter((msg): msg is string => msg !== null);
  const scopeLabel = clips.length === 0 ? 'in rest pose' : `across ${clips.length} clip(s)`;
  return {
    id: 'two_handed_firearm_grip',
    passed: issues.length === 0,
    message:
      issues.length === 0
        ? `Support hand stays within reach of firearm foregrip ${scopeLabel}.`
        : issues[0]!,
    targets: issues.slice(0, 6),
    fix,
  };
};

const checkFpsSubparts = (
  clips: readonly AnimationClip[],
  magObbs: readonly AuditObb[],
  boltObbs: readonly AuditObb[],
): readonly string[] => {
  const issues: string[] = [];
  if (clips.some((c) => RELOAD_MAG_CLIP_RE.test(c.name)) && magObbs.length === 0) {
    issues.push('reload clip present but mag joint has no visible solid geometry.');
  }
  if (clips.some((c) => BOLT_CLIP_RE.test(c.name)) && boltObbs.length === 0) {
    issues.push('Firearm cycling clip present but bolt joint has no visible solid geometry.');
  }
  return issues;
};

const checkReloadMagStepFree = (clip: AnimationClip): string | null => {
  for (const ch of Object.values(clip.channels)) {
    if (ch.targetNodeId === 'mag' && ch.keys.some((k) => k.interpolation === 'step')) {
      return `${clip.name}: mag track uses step teleport instead of smooth mag-out/mag-in curve.`;
    }
  }
  return null;
};

interface ReloadMetrics {
  maxMagShift: number;
  maxBoltShift: number;
  minMagHandDist: number;
  minBoltHandDist: number;
}

const posInWeaponFrame = (
  pose: PosedTransform | undefined,
  weaponPose: PosedTransform | undefined,
): Vec3 => {
  const child = pose ?? IDENTITY_POSE;
  const parent = weaponPose ?? IDENTITY_POSE;
  const local = rotateVec(conjugateQuat(parent.quat), sub3(child.pos, parent.pos));
  return [
    Math.abs(parent.scale[0]) > 1e-6 ? local[0] / parent.scale[0] : local[0],
    Math.abs(parent.scale[1]) > 1e-6 ? local[1] / parent.scale[1] : local[1],
    Math.abs(parent.scale[2]) > 1e-6 ? local[2] / parent.scale[2] : local[2],
  ];
};

const sampleReloadMetrics = (
  model: CompiledModel,
  clip: AnimationClip,
  handLObbs: readonly AuditObb[],
  magObbs: readonly AuditObb[],
  boltObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): ReloadMetrics => {
  const chMap = buildChannelLookup(clip);
  const wpnRest = restWorld.get('weapon_mount');
  const magRestInWpn = posInWeaponFrame(restWorld.get('mag'), wpnRest);
  const boltRestInWpn = posInWeaponFrame(restWorld.get('bolt'), wpnRest);
  const m: ReloadMetrics = {
    maxMagShift: 0,
    maxBoltShift: 0,
    minMagHandDist: Infinity,
    minBoltHandDist: Infinity,
  };
  for (const t of collectClipSampleTimes(clip, 16)) {
    const posed = poseBonesAt(model.scene.nodes, chMap, t);
    const wpnPosed = posed.get('weapon_mount') ?? wpnRest;
    const magShift = vecDist(posInWeaponFrame(posed.get('mag'), wpnPosed), magRestInWpn);
    const boltShift = vecDist(posInWeaponFrame(posed.get('bolt'), wpnPosed), boltRestInWpn);
    m.maxMagShift = Math.max(m.maxMagShift, magShift);
    m.maxBoltShift = Math.max(m.maxBoltShift, boltShift);
    const hl = poseObbs(handLObbs, restWorld, posed);
    if (magShift >= 1.5) {
      m.minMagHandDist = Math.min(
        m.minMagHandDist,
        minSetDistance(hl, poseObbs(magObbs, restWorld, posed)),
      );
    }
    if (boltShift >= 0.8) {
      m.minBoltHandDist = Math.min(
        m.minBoltHandDist,
        minSetDistance(hl, poseObbs(boltObbs, restWorld, posed)),
      );
    }
  }
  return m;
};

const checkSingleReloadClip = (
  model: CompiledModel,
  clip: AnimationClip,
  handLObbs: readonly AuditObb[],
  magObbs: readonly AuditObb[],
  boltObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): readonly string[] => {
  const issues: string[] = [];
  const stepIssue = checkReloadMagStepFree(clip);
  if (stepIssue) issues.push(stepIssue);
  const m = sampleReloadMetrics(model, clip, handLObbs, magObbs, boltObbs, restWorld);
  if (m.maxMagShift < 3.0) {
    issues.push(
      `${clip.name}: mag displacement ${m.maxMagShift.toFixed(2)}u is too small (min 3.00u).`,
    );
  }
  if (m.maxBoltShift < 1.5) {
    issues.push(
      `${clip.name}: bolt displacement ${m.maxBoltShift.toFixed(2)}u is too small (min 1.50u).`,
    );
  }
  if (m.minMagHandDist > 1.8) {
    issues.push(
      `${clip.name}: hand_l never tracks lowered mag (${m.minMagHandDist.toFixed(2)}u > 1.80u).`,
    );
  }
  if (m.minBoltHandDist > 1.4) {
    issues.push(
      `${clip.name}: hand_l never reaches racked bolt (${m.minBoltHandDist.toFixed(2)}u > 1.40u).`,
    );
  }
  return issues;
};

const checkReloadChoreography = (
  model: CompiledModel,
  clips: readonly AnimationClip[],
  handLObbs: readonly AuditObb[],
  magObbs: readonly AuditObb[],
  boltObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): readonly string[] => {
  if (handLObbs.length === 0 || magObbs.length === 0 || boltObbs.length === 0) return [];
  return clips
    .filter((c) => RELOAD_MAG_CLIP_RE.test(c.name))
    .flatMap((clip) => checkSingleReloadClip(model, clip, handLObbs, magObbs, boltObbs, restWorld));
};

const checkCoupledForegripClips = (
  model: CompiledModel,
  clips: readonly AnimationClip[],
  handLObbs: readonly AuditObb[],
  foreObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): readonly string[] => {
  if (handLObbs.length === 0 || foreObbs.length === 0) return [];
  const issues: string[] = [];
  for (const clip of clips.filter((c) => COUPLED_FPS_CLIP_RE.test(c.name))) {
    const chMap = buildChannelLookup(clip);
    for (const t of collectClipSampleTimes(clip)) {
      const posed = poseBonesAt(model.scene.nodes, chMap, t);
      const dist = minSetDistance(
        poseObbs(handLObbs, restWorld, posed),
        poseObbs(foreObbs, restWorld, posed),
      );
      if (dist > 1.2) {
        issues.push(
          `${clip.name}@${t.toFixed(2)}s: hand_l floats ${dist.toFixed(2)}u from foregrip (max 1.20u).`,
        );
        break;
      }
    }
  }
  return issues;
};

const evaluateFpsRigGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  restWorld: ReadonlyMap<string, PosedTransform>,
): AuditGateResult => {
  const fix =
    'Attach modular mag/bolt components to FpsArmsRig sockets, couple hand_l to foregrip during ready/aim/recoil, and track mag/bolt smoothly in reload_mag.';
  const nodes = model.scene.nodes;
  if (!nodes['camera_root'] || !nodes['hand_l'] || !nodes['hand_r'] || !nodes['weapon_mount']) {
    return skipGate('fps_rig_choreography', 'Not a first-person FpsArmsRig model.', fix);
  }
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const magObbs = solids.filter((o) => boneIsOrDescendsFrom(o.parentId, 'mag', scene.boneParents));
  const boltObbs = solids.filter((o) =>
    boneIsOrDescendsFrom(o.parentId, 'bolt', scene.boneParents),
  );
  const handLObbs = solids.filter((o) =>
    boneIsOrDescendsFrom(o.parentId, 'hand_l', scene.boneParents),
  );
  const foreObbs = solids.filter((o) => FOREPART_RE.test(o.nodeId));
  const clips = Object.values(model.animations);
  const issues = [
    ...checkFpsSubparts(clips, magObbs, boltObbs),
    ...checkReloadChoreography(model, clips, handLObbs, magObbs, boltObbs, restWorld),
    ...checkCoupledForegripClips(model, clips, handLObbs, foreObbs, restWorld),
  ];
  return {
    id: 'fps_rig_choreography',
    passed: issues.length === 0,
    message:
      issues.length === 0
        ? 'FpsArmsRig modular mag/bolt sockets and two-handed choreography verified.'
        : issues[0]!,
    targets: issues.slice(0, 6),
    fix,
  };
};

/** Evaluate two-handed 3rd-person firearm grip reach and 1st-person FPS rig choreography gates. */
export const evaluateFpsRigGates = (
  model: CompiledModel | undefined,
  scene: AuditSceneGeometry,
): readonly [AuditGateResult, AuditGateResult] => {
  if (!model) {
    return [
      skipGate(
        'two_handed_firearm_grip',
        'Two-handed firearm check skipped (no compiled model).',
        '',
      ),
      skipGate(
        'fps_rig_choreography',
        'FPS rig choreography check skipped (no compiled model).',
        '',
      ),
    ];
  }
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  return [
    evaluateTwoHandedFirearmGate(model, scene, restWorld),
    evaluateFpsRigGate(model, scene, restWorld),
  ];
};
