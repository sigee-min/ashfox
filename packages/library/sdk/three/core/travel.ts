import type { LocalTravel, TravelCurve } from '../../language/motion';
const composeTravel = (a: LocalTravel, b: LocalTravel): LocalTravel => {
  const [x, y, z] = a.translation,
    [u, v, w] = b.translation,
    c = Math.cos(a.radians),
    s = Math.sin(a.radians);
  return {
    translation: [x + c * u + s * w, y + v, z + c * w - s * u],
    radians: a.radians + b.radians,
  };
};
const sampleTravel = ({ keys }: TravelCurve, phase: number): LocalTravel => {
  let lo = 0,
    hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (hi + lo) >>> 1;
    if (keys[mid]!.phase <= phase) lo = mid;
    else hi = mid;
  }
  const a = keys[lo]!,
    b = keys[hi]!,
    t = (phase - a.phase) / (b.phase - a.phase);
  const at = (i: number) => a.translation[i]! + (b.translation[i]! - a.translation[i]!) * t;
  return { translation: [at(0), at(1), at(2)], radians: a.radians + (b.radians - a.radians) * t };
};

/** Cancel the common cycle prefix before composing inverse(previous) * current. */
export function localDelta(
  curve: TravelCurve,
  from: number,
  wraps: number,
  to: number,
): LocalTravel {
  const prior = sampleTravel(curve, from);
  let result = sampleTravel(curve, to),
    power = curve.cycle;
  for (let n = wraps; n > 0; n = Math.floor(n / 2)) {
    if (n % 2) result = composeTravel(power, result);
    power = composeTravel(power, power);
  }
  const [x, y, z] = prior.translation;
  return composeTravel(
    { translation: [0, 0, 0], radians: -prior.radians },
    {
      translation: [
        result.translation[0] - x,
        result.translation[1] - y,
        result.translation[2] - z,
      ],
      radians: result.radians,
    },
  );
}
