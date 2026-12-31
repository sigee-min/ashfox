import { clamp } from '@ashfox/internal-contracts';
import type { MaterialSource } from './contract';
import { TAU } from './dsp';

const buildBounces = (
  source: MaterialSource,
  rate: number,
  totalFrames: number,
  random: () => number,
) => {
  const count =
    (source.strike ?? 'mallet') === 'bounce'
      ? Math.max(1, Math.min(6, Math.round(source.bounces ?? 3)))
      : 1;
  const times = new Float64Array(count);
  const vels = new Float64Array(count);
  vels[0] = 1;
  if (count === 1) return { times, vels, count };
  const span = Math.min(totalFrames * 0.68, (0.12 + 0.085 * count) * rate);
  const weights = new Float64Array(count - 1);
  let weightSum = 0;
  for (let k = 0; k < count - 1; k++) {
    const w = Math.pow(0.62, k) * (0.94 + random() * 0.12);
    weights[k] = w;
    weightSum += w;
  }
  let acc = 0;
  for (let k = 1; k < count; k++) {
    acc += (weights[k - 1]! / weightSum) * span;
    times[k] = Math.round(acc);
    vels[k] = Math.pow(0.62, k) * (0.92 + random() * 0.16);
  }
  return { times, vels, count };
};

export const createDryContact = (
  source: MaterialSource,
  rate: number,
  totalFrames: number,
  hardness: number,
  brightness: number,
  splashAmt: number,
  avgR: number,
  random: () => number,
) => {
  const { strikeNoise, scrapeNoise } = source.material;

  const { times, vels, count: bounceCount } = buildBounces(source, rate, totalFrames, random);
  const isScrape = source.strike === 'scrape';
  const pulseFrames = Math.max(4, Math.round((0.001 + (1 - hardness) * 0.013) * rate));
  const scrapeScale = Math.sqrt(Math.max(0.001, 1 - avgR * avgR)) * 1.45;
  const slapFrames = Math.max(12, Math.round(0.0018 * rate));
  const shockFrames = Math.round(0.025 * rate);
  let bounceIdx = 0,
    slapEnv = 1,
    shockEnv = 1,
    splashEnv = splashAmt,
    slipPhase = 0,
    noiseLp = 0,
    modPhase = random();
  const contact = { body: 0, upper: 0, lastImpactFrame: 0, impactVel: 1 };
  return (i: number, lastHz: number) => {
    if (isScrape) {
      const u = i / Math.max(1, totalFrames - 1);
      const env = Math.min(1, u / 0.08) * Math.min(1, (1 - u) / 0.08 + 0.15);
      modPhase = (modPhase + 4.2 / rate) % 1;
      const mod = 0.65 + 0.35 * Math.sin(TAU * modPhase);
      slipPhase +=
        (clamp(lastHz * (0.25 + 0.45 * hardness) * mod, 45, 480) * (0.85 + random() * 0.3)) / rate;
      let slip = 0;
      if (slipPhase >= 1) {
        slipPhase -= 1;
        slip = (0.5 + 0.5 * hardness) * (0.6 + 0.8 * random());
      }
      const rawNoise = random() * 2 - 1;
      noiseLp += (0.15 + 0.65 * brightness) * (rawNoise - noiseLp);
      const friction = (rawNoise - noiseLp * (1 - brightness * 0.5)) * scrapeNoise;
      contact.body = (slip + friction * mod * (0.35 + 0.65 * hardness)) * env * scrapeScale;
      return contact;
    }
    while (bounceIdx + 1 < bounceCount && i >= times[bounceIdx + 1]!) {
      bounceIdx++;
      contact.lastImpactFrame = i;
      contact.impactVel = vels[bounceIdx]!;
      slapEnv = shockEnv = 1;
      splashEnv = splashAmt * contact.impactVel;
    }
    const local = i - contact.lastImpactFrame;
    let airSlap = 0;
    if (local < slapFrames) {
      const snapDecay = Math.exp(-local / (0.00042 * rate));
      const impactSign = local === 0 ? 1 : random() * 2 - 1;
      airSlap =
        (snapDecay * (0.45 + 0.4 * hardness) + impactSign * 0.55 * hardness * snapDecay) *
        slapEnv *
        strikeNoise;
      slapEnv *= 0.94;
    }
    let shock = 0;
    if (local < pulseFrames)
      shock =
        (0.5 * (1 - Math.cos((TAU * (local + 0.5)) / pulseFrames))) / Math.sqrt(pulseFrames * 0.4);
    if (local < shockFrames && shockEnv > 0.002) {
      shock +=
        (random() * 2 - 1) *
        strikeNoise *
        (0.25 + 0.75 * hardness) *
        shockEnv *
        (0.45 + 0.55 * brightness);
      shockEnv *= 0.992 - 0.008 * hardness;
    }
    contact.upper = 0;
    if (splashEnv > 0.003) {
      contact.upper = (random() * 2 - 1) * splashEnv * (0.7 + 0.6 * brightness);
      splashEnv *= 0.995;
    }
    contact.body = (airSlap + shock) * contact.impactVel;
    return contact;
  };
};
