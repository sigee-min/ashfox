import { clipPlaybackTime, type ProjectDocument } from '@ashfox/engine-core';

export interface ReplayFramePlan {
  readonly frames: number;
  /** Elapsed replay time shown by frame `i`: the start of its display interval. */
  readonly frameSeconds: readonly number[];
  /** GIF delay of frame `i` in whole centiseconds (as ms), so the encoded total is the duration. */
  readonly delaysMs: readonly number[];
}

/** GIF stores frame delays in centiseconds; any other delay is rounded by the encoder. */
const GIF_TICK_MS = 10;
/** Browsers replace 0-1 cs delays with 10 cs, so no frame is planned shorter than 2 cs. */
const MIN_TICKS_PER_FRAME = 2;

/** A single still frame (PNG captures and sheet tiles). */
export const STILL_FRAME_PLAN: ReplayFramePlan = Object.freeze({
  frames: 1,
  frameSeconds: Object.freeze([0]),
  delaysMs: Object.freeze([0]),
});

/** Requested frame count before any capture-specific budget is applied. */
export const requestedReplayFrameCount = (durationSeconds: number, fps: number): number =>
  Math.max(1, Math.ceil(durationSeconds * fps - 1e-9));

/**
 * The one real-time replay grid for GIF captures. It asks for `ceil(duration * fps)` frames
 * (capped by `maxFrames`) and lays them on the GIF centisecond grid: frame `i` starts at tick
 * `floor(i * ticks / frames)`, its delay is the gap to the next start, and its pose is sampled at
 * that start. The encoded delays therefore sum to the duration instead of drifting with rounding.
 */
export const planReplayFrames = (
  durationSeconds: number,
  fps: number,
  maxFrames = Number.POSITIVE_INFINITY,
): ReplayFramePlan => {
  const frames = Math.min(requestedReplayFrameCount(durationSeconds, fps), maxFrames);
  const ticks = Math.max(
    frames * MIN_TICKS_PER_FRAME,
    Math.round((durationSeconds * 1000) / GIF_TICK_MS),
  );
  const startTick = (i: number): number => Math.floor((i * ticks) / frames);
  const frameSeconds: number[] = [];
  const delaysMs: number[] = [];
  for (let i = 0; i < frames; i += 1) {
    frameSeconds.push((startTick(i) * GIF_TICK_MS) / 1000);
    delaysMs.push((startTick(i + 1) - startTick(i)) * GIF_TICK_MS);
  }
  return Object.freeze({
    frames,
    frameSeconds: Object.freeze(frameSeconds),
    delaysMs: Object.freeze(delaysMs),
  });
};

/** Clip time shown by replay frame `i` when playback starts at `startSeconds`. */
export const replayClipTime = (
  clip: Pick<ProjectDocument['animations'][string], 'loop' | 'durationSeconds'>,
  plan: ReplayFramePlan,
  index: number,
  startSeconds = 0,
): number =>
  clipPlaybackTime(clip.loop, clip.durationSeconds, startSeconds + plan.frameSeconds[index]!);
