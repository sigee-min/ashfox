import type { VfxEmitterSpec, VfxParticleShape, VfxFlipbookManifest } from './contract';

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

export const isFragment = (shape: VfxParticleShape) => shape === 'voxel_cube' || shape === 'chip';

// The puff density falls to zero at unit radius. Leave room for the bilinear
// footprint of the smallest cell while clipping its four transparent corners.
const PUFF = [
  [-0.51, -1],
  [0.51, -1],
  [1, -0.51],
  [1, 0.51],
  [0.51, 1],
  [-0.51, 1],
  [-1, 0.51],
  [-1, -0.51],
] as const;
const QUAD = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
] as const;
export const cardOutline = (shape: VfxParticleShape) => (shape === 'puff' ? PUFF : QUAD);

export function burstLayout({ particle, frameSize = 64, texture }: VfxEmitterSpec) {
  if (!Number.isInteger(frameSize) || frameSize < 64 || frameSize > 128)
    throw new RangeError('Expected frame_size in 64..128');
  if (texture && !isFragment(particle))
    throw new RangeError('An emitter texture needs a voxel_cube or chip');
  const cells = particle === 'puff' ? 2 : 1;
  const stride = frameSize + (cells === 2 ? 2 : 0);
  return { frameSize, stride, side: stride * cells };
}
