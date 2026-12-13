import type { OklchColor } from '../../textures/oklch';
import { indexRanges } from './eyeBounds';

const lightness = 0.1;
const chroma = 0.04;
const hue = 25;
const distance = (value: number, lo: number, hi: number) => Math.max(lo - value, value - hi, 0);

const nearTone = (sample: OklchColor, lo: readonly number[], hi: readonly number[]) => {
  if (distance(sample.l, lo[0]!, hi[0]!) > lightness || distance(sample.c, lo[1]!, hi[1]!) > chroma)
    return false;
  return (
    distance(sample.h, lo[2]!, hi[2]!) <= hue ||
    360 - (hi[2]! - sample.h) <= hue ||
    360 - (sample.h - lo[2]!) <= hue
  );
};

const sameTone = (a: OklchColor, b: OklchColor) => {
  const dh = Math.abs(a.h - b.h);
  return (
    Math.abs(a.l - b.l) <= lightness &&
    Math.abs(a.c - b.c) <= chroma &&
    Math.min(dh, 360 - dh) <= hue
  );
};

export const indexBodyTones = (tones: readonly OklchColor[]) => {
  const visit = indexRanges<OklchColor, OklchColor>(
    tones,
    [
      [(t) => t.l, (t) => t.l, lightness],
      [(t) => t.c, (t) => t.c, chroma],
      [(t) => t.h, (t) => t.h, hue],
    ],
    nearTone,
  );
  const cache = new Map<string, boolean>();
  return (sample: OklchColor) => {
    if (!tones.length) return false;
    const key = [sample.l, sample.c, sample.h].join(',');
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const result = visit(sample, (tone) => sameTone(sample, tone));
    cache.set(key, result);
    return result;
  };
};
