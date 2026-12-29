import { clamp01, ramp, round2 } from '@ashfox/internal-contracts';
import { isRestPurpose } from '../../../../library/sdk/language/motion';
import type { BakedChannel, BakedClip, Quat } from '../../animation/contract';
import { prepareBakedChannels, type PreparedBakedChannels } from '../../animation/numericChannel';
import {
  conjugateQuat,
  mulQuat,
  quatAngleDeg,
  quatFromEulerXyzDeg,
  quatToRotVec,
} from '../../animation/quat';
import type { WorldPose } from '../../animation/worldPose';
import { length3, scale3, sub3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { AnimationClip } from '../../model/motion';
import type { BoneNode } from '../../model/scene';
import type { AuditObb } from './geometry';
import { hasHardMotionGateFailure } from './motionGates';

const EPS = 1e-6;
const GATE_FAIL_CAP = 74;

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

const evaluateLoopContinuity = (
  clips: readonly BakedClip[],
  samplers: PreparedBakedChannels,
): number => {
  const loops = clips.filter((c) => c.loop === 'loop');
  if (loops.length === 0) return 1;
  let worstDiff = 0;
  for (const clip of loops) {
    const dt = Math.min(0.02, clip.duration * 0.05);
    for (const ch of clip.channels) {
      if (ch.property !== 'rotation' || ch.keys.length < 2) continue;
      const q0 = samplers.sampleQuat(ch, 0);
      const q1 = samplers.sampleQuat(ch, dt);
      const qPrev = samplers.sampleQuat(ch, clip.duration - dt);
      const qEnd = samplers.sampleQuat(ch, clip.duration);
      const poseGap = quatAngleDeg(q0, qEnd);
      const radToDegPerSec = 180 / Math.PI / Math.max(EPS, dt);
      const omegaStart = scale3(quatToRotVec(mulQuat(conjugateQuat(q0), q1)), radToDegPerSec);
      const omegaEnd = scale3(quatToRotVec(mulQuat(conjugateQuat(qPrev), qEnd)), radToDegPerSec);
      const velDiff = length3(sub3(omegaStart, omegaEnd)) + poseGap * 4;
      if (velDiff > worstDiff) worstDiff = velDiff;
    }
  }
  return worstDiff <= 8 ? 1 : Math.max(0, 1 - (worstDiff - 8) / 40);
};

const evaluateWeightAndRoot = (clips: readonly BakedClip[], bones: readonly BoneNode[]): number => {
  const roots = new Set(
    bones.filter((b) => b.role === 'root' || b.role === 'hips').map((b) => b.id),
  );
  let maxAmp = 0;
  for (const clip of clips) {
    for (const ch of clip.channels) {
      if (ch.property !== 'position' || !roots.has(ch.jointId)) continue;
      let minY = Infinity;
      let maxY = -Infinity;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const k of ch.keys) {
        const v = k.value as Vec3;
        minX = Math.min(minX, v[0]);
        maxX = Math.max(maxX, v[0]);
        minY = Math.min(minY, v[1]);
        maxY = Math.max(maxY, v[1]);
        minZ = Math.min(minZ, v[2]);
        maxZ = Math.max(maxZ, v[2]);
      }
      const amp = Math.max(maxY - minY, 0.5 * Math.hypot(maxX - minX, maxZ - minZ));
      if (amp > maxAmp) maxAmp = amp;
    }
  }
  return ramp(maxAmp, 0.05, 0.4);
};

const sampleAngleSeries = (
  samplers: PreparedBakedChannels,
  ch: BakedChannel,
  duration: number,
  count: number,
): number[] => {
  const qBase = samplers.sampleQuat(ch, 0);
  const invBase = conjugateQuat(qBase);
  const vecs: Vec3[] = [];
  let maxVec: Vec3 = [1, 0, 0];
  let maxLen = 0;
  for (let i = 0; i < count; i += 1) {
    const t = (i / Math.max(1, count - 1)) * duration;
    const rv = quatToRotVec(mulQuat(invBase, samplers.sampleQuat(ch, t)));
    vecs.push(rv);
    const l = length3(rv);
    if (l > maxLen) {
      maxLen = l;
      maxVec = rv;
    }
  }
  const norm = maxLen > 1e-6 ? maxLen : 1;
  return vecs.map((v) => (v[0] * maxVec[0] + v[1] * maxVec[1] + v[2] * maxVec[2]) / norm);
};

const bestCrossCorrelationLagMs = (
  a: readonly number[],
  b: readonly number[],
  dtMs: number,
): number => {
  const n = a.length;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  const da = a.map((v) => v - meanA);
  const db = b.map((v) => v - meanB);
  const normA = Math.sqrt(da.reduce((s, v) => s + v * v, 0));
  const normB = Math.sqrt(db.reduce((s, v) => s + v * v, 0));
  if (normA <= 1e-4 || normB <= 1e-4) return 0;

  let bestLag = 0;
  let bestCorr = -Infinity;
  const maxSteps = Math.min(Math.floor(n / 3), Math.round(260 / dtMs));
  for (let lag = 0; lag <= maxSteps; lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i += 1) sum += da[i]! * db[i + lag]!;
    const corr = sum / (normA * normB);
    if (corr > bestCorr + 1e-5) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return bestLag * dtMs;
};

const evaluatePairLagMs = (
  clip: BakedClip,
  pId: string,
  cId: string,
  samplers: PreparedBakedChannels,
): number | null => {
  const pCh = clip.channels.find((c) => c.jointId === pId && c.property === 'rotation');
  const cCh = clip.channels.find((c) => c.jointId === cId && c.property === 'rotation');
  if (!pCh || !cCh) return null;
  const dtMs = (clip.duration * 1000) / 59;
  return bestCrossCorrelationLagMs(
    sampleAngleSeries(samplers, pCh, clip.duration, 60),
    sampleAngleSeries(samplers, cCh, clip.duration, 60),
    dtMs,
  );
};

const evaluateSecondaryOverlap = (
  clips: readonly BakedClip[],
  bones: readonly BoneNode[],
  samplers: PreparedBakedChannels,
): number => {
  const pairs: [string, string][] = [];
  for (const b of bones) {
    if (b.parentId) pairs.push([b.parentId, b.id]);
  }
  if (pairs.length === 0) return 0.6;
  const lags: number[] = [];
  for (const clip of clips) {
    for (const [pId, cId] of pairs) {
      const lag = evaluatePairLagMs(clip, pId, cId, samplers);
      if (lag !== null) lags.push(lag);
    }
  }
  if (lags.length === 0) return 0.4;
  if (lags.some((lag) => lag >= 30 && lag <= 180)) return 1;
  const bestLag = Math.max(...lags);
  return bestLag > 0 ? Math.min(1, bestLag / 30) * 0.8 : 0.15;
};

const collectChannelSpeeds = (
  ch: BakedChannel,
  duration: number,
  out: number[],
  samplers: PreparedBakedChannels,
): boolean => {
  if (ch.property !== 'rotation' || ch.keys.length < 2) return false;
  const hasStep = ch.keys.some((k) => k.interpolation === 'step');
  const dt = duration / 24;
  for (let i = 0; i < 24; i += 1) {
    out.push(
      quatAngleDeg(samplers.sampleQuat(ch, i * dt), samplers.sampleQuat(ch, (i + 1) * dt)) /
        Math.max(EPS, dt),
    );
  }
  return hasStep;
};

const evaluateTimingContrast = (
  clips: readonly BakedClip[],
  samplers: PreparedBakedChannels,
): number => {
  const speeds: number[] = [];
  let hasStep = false;
  for (const clip of clips) {
    for (const ch of clip.channels) {
      if (collectChannelSpeeds(ch, clip.duration, speeds, samplers)) hasStep = true;
    }
  }
  if (speeds.length === 0) return 0;
  const mean = speeds.reduce((s, v) => s + v, 0) / speeds.length;
  if (mean <= 1e-3) return 0;
  const variance = speeds.reduce((s, v) => s + (v - mean) * (v - mean), 0) / speeds.length;
  const base = ramp(Math.sqrt(variance) / mean, 0.12, 0.45);
  return hasStep ? Math.min(1, base + 0.1) : base;
};

const channelRotSpan = (ch: BakedChannel): number => {
  const q0 = ch.keys[0]!.value as Quat;
  let chMax = 0;
  for (const k of ch.keys) chMax = Math.max(chMax, quatAngleDeg(q0, k.value as Quat));
  return chMax;
};

const channelPosSpan = (ch: BakedChannel, samplers: PreparedBakedChannels): number => {
  const p0 = samplers.sampleVec3(ch, 0, [0, 0, 0]);
  let chMax = 0;
  for (const k of ch.keys) chMax = Math.max(chMax, length3(sub3(k.value as Vec3, p0)));
  return chMax;
};

const evaluateSilhouetteDelta = (
  clips: readonly BakedClip[],
  samplers: PreparedBakedChannels,
): number => {
  let maxDeg = 0;
  let maxPosSpan = 0;
  const activeJoints = new Set<string>();
  for (const ch of clips.flatMap((c) => c.channels)) {
    if (ch.keys.length < 2) continue;
    if (ch.property === 'rotation') {
      const span = channelRotSpan(ch);
      if (span >= 8) activeJoints.add(ch.jointId);
      maxDeg = Math.max(maxDeg, span);
    } else if (ch.property === 'position') {
      maxPosSpan = Math.max(maxPosSpan, channelPosSpan(ch, samplers));
    }
  }
  return (
    0.5 * ramp(maxDeg, 6, 28) +
    0.35 * ramp(activeJoints.size, 1, 4) +
    0.15 * ramp(maxPosSpan, 0.2, 2.0)
  );
};

const evaluateCueSync = (clips: readonly BakedClip[]): number => {
  const totalCues = clips.reduce((s, c) => s + c.cues.length, 0);
  const hasIdle = clips.some((c) => isRestPurpose(c.purpose));
  const hasAction = clips.some((c) => c.purpose && !isRestPurpose(c.purpose));
  const coverage = (hasIdle ? 0.25 : 0) + (hasAction ? 0.25 : 0);
  const validCues = clips.every((c) =>
    c.cues.every((cue) => cue.time >= 0 && cue.time <= c.duration + EPS),
  );
  return (coverage + 0.5 * ramp(totalCues, 0, 2)) * (validCues ? 1 : 0.5);
};

const subScore = (ratio: number, maxScore: number): number => round2(clamp01(ratio) * maxScore);

/** Score animation craft metrics (0-100) and cap below threshold on hard gate failure. */
export const evaluateMotionScore = (
  model: CompiledModel,
  obbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, WorldPose>,
): number => {
  const clips = toBakedClips(model.animations);
  const bones = Object.values(model.scene.nodes).filter((node) => node.kind === 'bone');
  const samplers = prepareBakedChannels(clips.flatMap((clip) => clip.channels));
  const rawScore = round2(
    subScore(evaluateLoopContinuity(clips, samplers), 15) +
      subScore(evaluateWeightAndRoot(clips, bones), 15) +
      subScore(evaluateSecondaryOverlap(clips, bones, samplers), 15) +
      subScore(evaluateTimingContrast(clips, samplers), 15) +
      15 +
      subScore(evaluateSilhouetteDelta(clips, samplers), 15) +
      subScore(evaluateCueSync(clips), 10),
  );
  return hasHardMotionGateFailure(model, clips, bones, obbs, restWorld)
    ? Math.min(rawScore, GATE_FAIL_CAP)
    : rawScore;
};
