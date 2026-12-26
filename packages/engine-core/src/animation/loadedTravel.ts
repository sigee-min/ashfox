import { MODEL_UNIT_METERS } from '../model/collider';
import { add3, length3, scale3, sub3 } from '../math/vec3';
import type { Vec3 } from '../model/identity';
import type { MotionSource, FootLockWindow } from './contract';
import type { EvaluatedJointTransform } from './layers';
import { mulQuat, quatFromAxisAngle } from './quat';
import { computeWorldTransforms, type RigJointIndex } from './rigIndex';
import { worldPointOf, type WorldPose } from './worldPose';
import type { TravelKey } from '../../../library/sdk/language/motion';
import { bakeTravel } from './contactTravel';

type Frame = { time: number; pose: Record<string, EvaluatedJointTransform> };
type Support = Exclude<MotionSource, { kind: 'flight' }>;
type Pair = { from: Vec3; to: Vec3; weight: number };
const zero: Vec3 = [0, 0, 0];
const turn = ([x, y, z]: Vec3, yaw: number): Vec3 => [
  Math.cos(yaw) * x + Math.sin(yaw) * z,
  y,
  Math.cos(yaw) * z - Math.sin(yaw) * x,
];

export function bendChain(
  source: Extract<MotionSource, { kind: 'chain' }>,
  frames: readonly Frame[],
  rig: RigJointIndex,
  duration: number,
) {
  const { joints, wavelength, amplitude, direction } = source;
  const lengths = joints.slice(1).map((id, i) => {
    const joint = rig.byId.get(id)!;
    if (joint.parentId !== joints[i])
      throw new RangeError('A loaded chain must follow its parent links.');
    return length3(joint.restPosition);
  });
  const length = lengths.reduce((a, b) => a + b, 0);
  if (!lengths.every((x) => x > 0)) throw new RangeError('Chain needs nonzero rest lengths.');
  let arc = 0;
  for (const [i, span] of lengths.entries()) {
    const joint = joints[i]!;
    const midpoint = (arc + span / 2) / length;
    for (const frame of frames) {
      const theta =
        amplitude *
        (span / length) *
        Math.sin(2 * Math.PI * (midpoint / wavelength - (direction * frame.time) / duration));
      const pose = frame.pose[joint]!;
      frame.pose[joint] = {
        ...pose,
        rotation: mulQuat(pose.rotation, quatFromAxisAngle([0, 1, 0], theta)),
      };
    }
    arc += span;
  }
}

// Weighted planar Procrustes fit. One unoriented point cannot determine yaw.
function fit(pairs: readonly Pair[]) {
  let weight = 0,
    from = zero,
    to = zero;
  for (const p of pairs) {
    weight += p.weight;
    from = add3(from, scale3(p.from, p.weight));
    to = add3(to, scale3(p.to, p.weight));
  }
  from = scale3(from, 1 / weight);
  to = scale3(to, 1 / weight);
  let dot = 0,
    cross = 0;
  for (const p of pairs) {
    const [x, , z] = sub3(p.from, from),
      [u, , w] = sub3(p.to, to);
    dot += p.weight * (x * u + z * w);
    cross += p.weight * (z * u - x * w);
  }
  if (!(Math.hypot(dot, cross) > 1e-12))
    throw new RangeError('Loaded contacts do not determine yaw.');
  const radians = Math.atan2(cross, dot);
  const [x, , z] = sub3(to, turn(from, radians));
  return { translation: [x, 0, z] as Vec3, radians };
}

function contactPairs(
  source: Support,
  previous: Map<string, WorldPose>,
  current: Map<string, WorldPose>,
  start: number,
  end: number,
) {
  const pairs: Pair[] = [];
  for (const load of source.loads) {
    const mid = (start + end) / 2;
    if (mid < load.start || mid >= load.end) continue;
    const a = previous.get(load.joint)!,
      b = current.get(load.joint)!;
    if (source.kind === 'chain') {
      pairs.push({ from: b.pos, to: a.pos, weight: load.weight });
      continue;
    }
    const tangent = turn(
      scale3(load.slip, (end - start) / (load.end - load.start)),
      source.heading,
    );
    const slip = sub3(worldPointOf(a, tangent), a.pos);
    for (const x of [-source.width / 2, source.width / 2])
      for (const z of [-source.depth / 2, source.depth / 2]) {
        const corner = turn([x, 0, z], source.heading);
        pairs.push({
          from: worldPointOf(b, corner),
          to: add3(worldPointOf(a, corner), slip),
          weight: load.weight,
        });
      }
  }
  return pairs;
}

export function loadedTravel(
  source: Support,
  frames: readonly Frame[],
  rig: RigJointIndex,
  duration: number,
) {
  const contacts: Record<string, FootLockWindow[]> = Object.create(null);
  for (const { joint, start, end } of source.loads) (contacts[joint] ??= []).push({ start, end });
  const keys: TravelKey[] = [{ phase: 0, translation: zero, radians: 0 }];
  let previous = computeWorldTransforms(rig, frames[0]!.pose);
  let residual = 0;
  for (let i = 1; i < frames.length; i++) {
    const frame = frames[i]!,
      phase = frame.time / duration,
      last = keys[i - 1]!;
    const current = computeWorldTransforms(rig, frame.pose);
    const pairs = contactPairs(source, previous, current, last.phase, phase);
    const motion =
      source.kind === 'chain' && source.anchored
        ? { translation: zero, radians: 0 }
        : pairs.length
          ? fit(pairs)
          : undefined;
    if (!motion && source.kind === 'chain')
      throw new RangeError('Mobile chain has an unloaded interval.');
    const { translation, radians } = motion ?? { translation: zero, radians: 0 };
    for (const p of pairs) {
      const [x, , z] = sub3(add3(turn(p.from, radians), translation), p.to);
      residual = Math.max(residual, Math.hypot(x, z));
    }
    keys.push({
      phase,
      translation: add3(last.translation, turn(translation, last.radians)),
      radians: last.radians + radians,
    });
    previous = current;
  }
  return { ...bakeTravel(keys, duration, contacts), residualMeters: residual * MODEL_UNIT_METERS };
}
