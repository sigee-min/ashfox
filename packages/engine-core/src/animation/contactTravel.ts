import type { TravelCurve, TravelKey } from '../../../library/sdk/language/motion';
import { scale3, sub3 } from '../math/vec3';
import { MODEL_UNIT_METERS } from '../model/collider';
import type { Vec3 } from '../model/identity';
import type { FootLockWindow } from './contract';
import { travelPoint } from './footLock';
import type { compileGait, FootTrajectory } from './gait';

type Contacts = Pick<ReturnType<typeof compileGait>, 'trajectory' | 'footContacts'>;
const origin: Vec3 = [0, 0, 0];

/**
 * #3818 generates constant local velocity through stance and flight. The planted
 * paw rotates opposite the body. Its chord over a stance, divided by the
 * integrated rotation scale, gives body velocity plus the mid-stance lever arm.
 * Bilateral presets translate only and express offsets relative to a fixed hip.
 */
const stanceMotion = (
  trajectory: FootTrajectory,
  limb: string,
  rest: Vec3,
  { start, end }: FootLockWindow,
) => {
  const span = end - start;
  if (!(start >= 0 && end <= 1 && span > 0)) throw new RangeError('Invalid stance');
  const a = trajectory(limb, start, rest);
  const b = trajectory(limb, end, rest);
  const mid = trajectory(limb, (start + end) / 2, rest);
  const yaw = ((a.yaw ?? 0) - (b.yaw ?? 0)) / span;
  const half = (yaw * span) / 2;
  const sinc = half === 0 ? 1 : Math.sin(half) / half;
  if (Math.abs(sinc) < Number.EPSILON) throw new RangeError('Indeterminate stance chord');
  const [dx, , dz] = sub3(a.offset, b.offset);
  const [x, , z] = mid.offset;
  return { span, yaw, vx: dx / (sinc * span) - yaw * z, vz: dz / (sinc * span) + yaw * x };
};

/** Integrate the duration-weighted contact fit in model space, converting only at the boundary. */
export const deriveContactTravel = (
  { trajectory, footContacts }: Contacts,
  restFeet: ReadonlyMap<string, Vec3>,
  durationSeconds: number,
  contacts: TravelCurve['contacts'],
) => {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
    throw new RangeError('Invalid duration');
  let weight = 0;
  let x = 0;
  let z = 0;
  let angle = 0;
  for (const [limb, windows] of Object.entries(footContacts)) {
    for (const window of windows) {
      const rest = restFeet.get(limb);
      if (!rest) throw new RangeError('Missing bind position for ' + limb);
      const { span, yaw, vx, vz } = stanceMotion(trajectory, limb, rest, window);
      weight += span;
      x += vx * span;
      z += vz * span;
      angle += yaw * span;
    }
  }
  if (weight === 0) return null;
  const yaw = angle / weight;
  const velocity: Vec3 = [x / weight, 0, z / weight];
  if (Math.hypot(...velocity, yaw) < 1e-9) return;
  const steps = Math.max(1, Math.ceil(Math.abs(yaw) * 90));
  if (!Number.isSafeInteger(steps) || steps > 4096) throw new RangeError('Invalid contact turn');
  return bakeTravel(
    Array.from({ length: steps + 1 }, (_, i) => {
      const phase = i / steps;
      return {
        phase,
        translation: travelPoint(origin, velocity, yaw, phase),
        radians: yaw * phase,
      };
    }),
    durationSeconds,
    contacts,
    Math.hypot(...velocity),
  );
};

export function bakeFlight(
  keys: readonly TravelKey[],
  duration: number,
  contacts: TravelCurve['contacts'],
) {
  const curve = bakeTravel(keys, duration, contacts);
  for (const w of Object.values(contacts).flat()) {
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1]!,
        b = keys[i]!;
      if (
        a.phase < w.end &&
        b.phase > w.start &&
        (a.radians !== b.radians || a.translation.some((x, k) => x !== b.translation[k]))
      )
        throw new RangeError('Flight travel overlaps stance.');
    }
  }
  return curve;
}

export function bakeTravel(
  samples: readonly TravelKey[],
  durationSeconds: number,
  contacts: TravelCurve['contacts'],
  length?: number,
): TravelCurve {
  let distance = 0;
  let axis: Vec3 = origin;
  const keys = samples.map(({ phase, translation, radians }, i) => {
    const prev = samples[i - 1];
    if (
      ![phase, ...translation, radians].every(Number.isFinite) ||
      (prev
        ? phase <= prev.phase
        : phase !== 0 || radians !== 0 || Math.hypot(...translation) !== 0)
    )
      throw new RangeError('Travel requires an identity start and strictly increasing finite keys');
    if (prev) {
      const delta = sub3(translation, prev.translation);
      const step = Math.hypot(...delta);
      if (!distance && step) axis = scale3(delta, 1 / step);
      distance += step;
    }
    return { phase, translation: scale3(translation, MODEL_UNIT_METERS), radians };
  });
  const end = keys.at(-1);
  if (end?.phase !== 1) throw new RangeError('Travel must span the clip');
  const { translation, radians } = end;
  return {
    keys,
    contacts,
    durationSeconds,
    axis,
    cycle: { translation, radians },
    speed: ((length ?? distance) * MODEL_UNIT_METERS) / durationSeconds,
  };
}
