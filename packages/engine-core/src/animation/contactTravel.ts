import type { TravelCurve, TravelKey } from '../../../library/sdk/language/motion';
import { scale3, sub3 } from '../math/vec3';
import { MODEL_UNIT_METERS } from '../model/collider';
import type { Vec3 } from '../model/identity';
import { travelPoint } from './footLock';
import type { compileGait } from './gait';

const origin: Vec3 = [0, 0, 0];

/** Integrate the same body-frame twist used to plant every supporting foot. */
export const deriveContactTravel = (
  { groundVelocity, yawRate }: ReturnType<typeof compileGait>,
  durationSeconds: number,
  contacts: TravelCurve['contacts'],
) => {
  if (!Object.values(contacts).some((windows) => windows.length)) return;
  const velocity = scale3(groundVelocity, durationSeconds);
  const yaw = yawRate * durationSeconds;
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
