import { decodeCanonicalPcm16Samples, measure, type SoundProduct } from '@ashfox/audio-core';
import { BuildFailure } from './contract';

/** Playback describes the baked PCM, never raw authoring coordinates. */
export const readPlayback = (value: unknown, frames: number): SoundProduct['playback'] => {
  const fail = (): never => {
    throw new BuildFailure('output.integrity', 'Invalid sound playback metadata', 3);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const r = value as Record<string, unknown>;
  if (r.kind === 'oneshot' && Object.keys(r).length === 1) return { kind: 'oneshot' };
  if (
    r.kind !== 'loop' ||
    Object.keys(r).length !== 3 ||
    r.startFrame !== 0 ||
    r.endFrame !== frames ||
    !Number.isSafeInteger(frames) ||
    frames < 2400
  )
    return fail();
  return { kind: 'loop', startFrame: 0, endFrame: frames };
};

const decodeCheckedPcm16 = (bytes: Uint8Array, frames: number, channels: 1 | 2) => {
  const fail = (): never => {
    throw new BuildFailure(
      'output.integrity',
      `Sound metadata does not match ${channels === 2 ? 'stereo' : 'mono'} 48 kHz PCM16 WAV`,
      3,
    );
  };
  let decoded: ReturnType<typeof decodeCanonicalPcm16Samples>;
  try {
    decoded = decodeCanonicalPcm16Samples(bytes);
  } catch {
    return fail();
  }
  if (decoded.channels !== channels || decoded.frames !== frames) return fail();
  return decoded;
};

export const verifyPcm = (bytes: Uint8Array, frames: number, channels: 1 | 2 = 1): void => {
  decodeCheckedPcm16(bytes, frames, channels);
};

/** Validate the WAV and its declared dimensions before measuring the decoded samples. */
export const measureVerifiedPcm = (bytes: Uint8Array, frames: number, channels: 1 | 2) => {
  const decoded = decodeCheckedPcm16(bytes, frames, channels);
  return measure(decoded.pcm, decoded.channels);
};
