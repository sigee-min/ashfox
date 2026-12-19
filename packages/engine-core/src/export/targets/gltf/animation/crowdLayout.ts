import { GAME_WIRE_LIMITS } from '../../../../../../library/sdk/spec/gameNested';
import type { AnimationClip } from '../../../../model';
import { ProjectExportError } from '../../../contract';

export const TEXELS_PER_BONE = GAME_WIRE_LIMITS.crowdBatTexelsPerBone;
export const BYTES_PER_RGBA16F = GAME_WIRE_LIMITS.crowdBatBytesPerTexel;
export const TIME_EPSILON = 1e-6;

// SDKs upload the BAT as one 2D texture (joints across, frames down), so neither axis may exceed
// the common GPU texture limit. The byte budget bounds the sidecar independently of its shape.
export const MAX_CROWD_BAT_AXIS_TEXELS = GAME_WIRE_LIMITS.crowdBatMaxAxis;
export const MAX_CROWD_BAT_BYTES = GAME_WIRE_LIMITS.crowdBatMaxBytes;

interface CrowdBatClipRows {
  readonly clip: AnimationClip;
  readonly id: number;
  readonly startRow: number;
  readonly frameCount: number;
}

/** Budgeted BAT extent; the only source of dimensions for allocating and describing the binary. */
export interface CrowdBatLayout {
  readonly boneCount: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly affineRows: number;
  readonly byteLength: number;
  readonly clips: readonly CrowdBatClipRows[];
}

const computeClipFrameCount = (durationSeconds: number, fps: number): number => {
  if (durationSeconds <= TIME_EPSILON) return 1;
  return Math.max(1, Math.ceil(durationSeconds * fps - TIME_EPSILON) + 1);
};

const rejectLayout = (
  finding: Readonly<{
    message: string;
    path: string;
    fix: string;
    clipIds?: readonly string[];
  }>,
): never => {
  throw new ProjectExportError('Crowd BAT export exceeds its output budget.', [
    { code: 'format.unsupported_data', severity: 'error', ...finding },
  ]);
};

/**
 * Assigns every clip its BAT rows and rejects the export at the first clip that leaves the budget.
 * Accepted axes are bounded before they are multiplied, so all totals stay exact safe integers.
 */
export const planCrowdBatLayout = (
  clips: readonly AnimationClip[],
  fps: number,
  boneCount: number,
  panelCount = 0,
): CrowdBatLayout => {
  const width = boneCount * TEXELS_PER_BONE;
  if (width > MAX_CROWD_BAT_AXIS_TEXELS) {
    rejectLayout({
      message: `Crowd BAT width for ${boneCount} skin joints exceeds ${MAX_CROWD_BAT_AXIS_TEXELS} texels.`,
      path: 'scene.nodes',
      fix: 'Reduce animated skin joints or disable crowd.',
    });
  }
  const rowBytes = width * BYTES_PER_RGBA16F;
  // Each panel needs one lookup texel per frame plus a shared directory row.
  const capacity = Math.min(MAX_CROWD_BAT_AXIS_TEXELS, Math.floor(MAX_CROWD_BAT_BYTES / rowBytes));
  const maxRows = Math.floor(((capacity - Number(panelCount > 0)) * width) / (width + panelCount));
  const rows: CrowdBatClipRows[] = [];
  let height = 0;
  for (const [id, clip] of clips.entries()) {
    const frameCount = computeClipFrameCount(clip.durationSeconds, fps);
    // Negated so a non-finite frame count is rejected too.
    if (!(frameCount <= maxRows - height)) {
      rejectLayout({
        message:
          `Crowd BAT exceeds ${maxRows} total frame rows for ${boneCount} skin joints at ${fps} FPS ` +
          `(limits: ${MAX_CROWD_BAT_AXIS_TEXELS} rows, ${MAX_CROWD_BAT_BYTES} bytes).`,
        path: `animations.${clip.id}.durationSeconds`,
        clipIds: [clip.id],
        fix: 'Reduce crowd_fps, clip durations, clip count, or animated skin joints.',
      });
    }
    rows.push({ clip, id, startRow: height, frameCount });
    height += frameCount;
  }
  const affineRows = height;
  if (panelCount) height += Math.ceil((height * panelCount) / width) + 1;
  return {
    boneCount,
    fps,
    width,
    height,
    affineRows,
    byteLength: height * rowBytes,
    clips: rows,
  };
};
