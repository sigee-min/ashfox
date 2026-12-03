import type { VfxLoopMode, VfxParticleTrack } from './contract';

/** The clip a baked particle plays in: its length and whether the seam wraps. */
export interface VfxParticleClip {
  readonly durationSeconds: number;
  readonly loop: VfxLoopMode;
}

const ALIVE_EPS = 1e-5;

/**
 * Clip-time spans covered by the absolute life interval `[start, end]`. A `once` clip cuts the
 * interval at `durationSeconds`; a `loop` clip wraps the part past the seam back to t = 0, so the
 * wrapped span comes first. The single authority for where a particle life lands on the clip.
 */
export const vfxClipSpans = (
  start: number,
  end: number,
  clip: VfxParticleClip,
): readonly (readonly [number, number])[] => {
  const spans: (readonly [number, number])[] = [];
  const duration = clip.durationSeconds;
  if (clip.loop === 'loop' && end > duration) {
    // A sub-interval that starts past the seam (a late colour stage) wraps whole.
    spans.push([Math.max(0, start - duration), Math.min(start, end - duration)]);
  }
  if (start < duration) spans.push([start, Math.min(end, duration)]);
  return spans;
};

/**
 * Life fraction (0..1 of the authored life) of a particle at clip time `t`, or undefined while it
 * is not alive. `deathTime` is the authored death (`birthTime + life`) and may pass the clip end.
 */
export const vfxParticleLifeAt = (
  track: Pick<VfxParticleTrack, 'birthTime' | 'deathTime'>,
  t: number,
  clip: VfxParticleClip,
): number | undefined => {
  const life = track.deathTime - track.birthTime;
  if (life <= 0) return undefined;
  for (const [start, end] of vfxClipSpans(track.birthTime, track.deathTime, clip)) {
    if (t < start - ALIVE_EPS || t > end + ALIVE_EPS) continue;
    const lifeTime = start < track.birthTime ? t + clip.durationSeconds : t;
    return Math.max(0, Math.min(1, (lifeTime - track.birthTime) / life));
  }
  return undefined;
};
