/** Delivered PCM playback is shared by the audio producer and every game SDK. */
import { isWireRecord, isWireWhole, wireRecordError, wireRequired } from './wire.ts';

export type SoundPlayback =
  | { readonly kind: 'oneshot' }
  | {
      readonly kind: 'loop';
      readonly startFrame: 0;
      readonly endFrame: number;
    };

/** Minimum delivered loop length, in frames after the crossfade is baked. */
export const MIN_BAKED_LOOP_FRAMES = 2400;

export const isBakedLoopFrameCount = (frames: number): boolean =>
  isWireWhole(frames, MIN_BAKED_LOOP_FRAMES);

export const BAKED_PLAYBACK_WIRES = {
  GamePlaybackOneshot: {
    kind: wireRequired('const', 'oneshot'),
  },
  GamePlaybackLoop: {
    kind: wireRequired('const', 'loop'),
    startFrame: wireRequired('const', 0),
    endFrame: wireRequired('count'),
  },
} as const;

/** Validate the closed playback record against the delivered frame count. */
export const bakedPlaybackError = (raw: unknown, frames: number, label: string): string | null => {
  if (!isWireRecord(raw)) return `${label} must be an object`;
  if (!isWireWhole(frames, 1)) return `${label} requires a positive frame count`;
  if (raw.kind === 'oneshot') {
    return wireRecordError(raw, BAKED_PLAYBACK_WIRES.GamePlaybackOneshot, label, true);
  }
  if (raw.kind === 'loop') {
    const err = wireRecordError(raw, BAKED_PLAYBACK_WIRES.GamePlaybackLoop, label, true);
    if (err !== null) return err;
    if (raw.endFrame !== frames) return `${label}.endFrame must equal variant frames`;
    if (!isBakedLoopFrameCount(frames))
      return `${label} loop requires at least ${MIN_BAKED_LOOP_FRAMES} delivered frames`;
    return null;
  }
  return `${label}.kind must be 'oneshot' or 'loop'`;
};

/** Read playback in delivered PCM coordinates, independent of channel count or host. */
export const readBakedPlayback = (value: unknown, frames: number): SoundPlayback | null => {
  if (!isWireRecord(value) || bakedPlaybackError(value, frames, 'playback') !== null) return null;
  return value.kind === 'oneshot'
    ? { kind: 'oneshot' }
    : { kind: 'loop', startFrame: 0, endFrame: frames };
};
