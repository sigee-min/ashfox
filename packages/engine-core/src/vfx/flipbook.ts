import type { VfxFlipbookManifest } from './contract';

const MIN_FLIPBOOK_FRAMES = 4;
const MAX_FLIPBOOK_FRAMES = 36;

/**
 * The one flipbook time base. The sheet holds `frameCount` cells covering the clip, so its
 * playback rate is `frameCount / durationSeconds` (not the recipe's bake fps once the cell
 * count is clamped), and cell `i` shows the middle of its interval `[i, i + 1) * duration / n`.
 */
export const planVfxFlipbook = (durationSeconds: number, fps: number): VfxFlipbookManifest => {
  const frameCount = Math.max(
    MIN_FLIPBOOK_FRAMES,
    Math.min(MAX_FLIPBOOK_FRAMES, Math.round(durationSeconds * fps)),
  );
  const columns = Math.ceil(Math.sqrt(frameCount));
  return Object.freeze({
    columns,
    rows: Math.ceil(frameCount / columns),
    frameCount,
    fps: frameCount / durationSeconds,
    durationSeconds,
  });
};

/** Clip time shown by flipbook cell `index`, on the time grid `planVfxFlipbook` declares. */
export const vfxFlipbookFrameTime = (manifest: VfxFlipbookManifest, index: number): number =>
  ((index + 0.5) * manifest.durationSeconds) / manifest.frameCount;
