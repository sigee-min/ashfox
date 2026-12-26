import type { LocalTravel, TravelCurve } from '../../language/motion';

type TravelBuffer = { translation: [number, number, number]; radians: number };
const travelBuffer = (): TravelBuffer => ({
  translation: [0, 0, 0],
  radians: 0,
});

const composeTravel = (a: LocalTravel, b: LocalTravel, out: TravelBuffer) => {
  const [x, y, z] = a.translation,
    [u, v, w] = b.translation,
    c = Math.cos(a.radians),
    s = Math.sin(a.radians);
  out.translation[0] = x + c * u + s * w;
  out.translation[1] = y + v;
  out.translation[2] = z + c * w - s * u;
  out.radians = a.radians + b.radians;
};
const sampleTravel = ({ keys }: TravelCurve, phase: number, out: TravelBuffer) => {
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
  for (let i = 0; i < 3; i++)
    out.translation[i] = a.translation[i]! + (b.translation[i]! - a.translation[i]!) * t;
  out.radians = a.radians + (b.radians - a.radians) * t;
};

export const createTravelScratch = () => ({
  prior: travelBuffer(),
  result: travelBuffer(),
  square: travelBuffer(),
});

/** Cancel the common cycle prefix before composing inverse(previous) * current. */
export function localDelta(
  curve: TravelCurve,
  from: number,
  wraps: number,
  to: number,
  { prior, result, square } = createTravelScratch(),
): LocalTravel {
  sampleTravel(curve, from, prior);
  sampleTravel(curve, to, result);
  let power = curve.cycle;
  for (let n = wraps; n > 0; n = Math.floor(n / 2)) {
    if (n % 2) composeTravel(power, result, result);
    composeTravel(power, power, square);
    power = square;
  }
  for (let i = 0; i < 3; i++) {
    result.translation[i] = result.translation[i]! - prior.translation[i]!;
    prior.translation[i] = 0;
  }
  prior.radians = -prior.radians;
  composeTravel(prior, result, result);
  return result;
}
