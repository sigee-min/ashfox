interface ReplayFramePlan {
  /** Frames to encode; frame `i` shows elapsed time `i * stepSeconds` (exclusive end). */
  readonly frames: number;
  readonly stepSeconds: number;
  /** GIF delay per frame, so `frames * delayMs` always spans the requested duration. */
  readonly delayMs: number;
}

/**
 * The one real-time replay grid for GIF captures. Frames are sampled every `1 / fps` seconds;
 * when `maxFrames` caps the count, the step (and with it the GIF delay) grows so the replay
 * still plays for `durationSeconds` instead of compressing time.
 */
export const planReplayFrames = (
  durationSeconds: number,
  fps: number,
  maxFrames = Number.POSITIVE_INFINITY,
): ReplayFramePlan => {
  const wanted = Math.max(1, Math.ceil(durationSeconds * fps - 1e-9));
  const frames = Math.min(wanted, maxFrames);
  const stepSeconds = frames < wanted ? durationSeconds / frames : 1 / fps;
  return Object.freeze({ frames, stepSeconds, delayMs: stepSeconds * 1000 });
};
