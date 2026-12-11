import {
  evaluateSoundQuality,
  formatSoundGateFailure,
  type SoundProduct,
} from '@ashfox/audio-core';
import type { HooksDocument } from '@ashfox/engine-core/exports/nonWorld';
import { BuildFailure, type Artifact, type MetadataByKind } from '../contract';
import {
  appendHooksArtifact,
  type NonWorldProductByKind,
  type ProductDeliveryStrategy,
} from './contract';

export const assertSoundGate = (targetName: string, sounds: readonly SoundProduct[]): void => {
  const audit = evaluateSoundQuality(sounds);
  if (!audit.passed) {
    throw new BuildFailure('quality.gate', formatSoundGateFailure(targetName, audit), 3);
  }
};

export const buildSoundMetadata = (sounds: readonly SoundProduct[]): MetadataByKind['sound'] => ({
  variants: sounds.map((sound) => ({
    id: sound.variant,
    frames: sound.frames,
    sampleRate: sound.sample_rate,
    channels: sound.channels,
    playback: sound.playback,
    peak: sound.peak,
    rms: sound.rms,
    dc: sound.dc,
    seamDelta: sound.seamDelta,
    maxAdjacentDelta: sound.maxAdjacentDelta,
  })),
});

export const compileSoundArtifacts = (
  targetName: string,
  sounds: readonly SoundProduct[],
  hooks?: HooksDocument | string,
): readonly Artifact[] =>
  appendHooksArtifact(
    sounds.map((s) => ({ path: `${targetName}/${s.variant}.wav`, bytes: s.wav })),
    targetName,
    hooks,
  );

export const soundDeliveryStrategy: ProductDeliveryStrategy<NonWorldProductByKind['sound']> = {
  kind: 'sound',
  assertGate: (targetName, product) => assertSoundGate(targetName, product.sounds),
  compileArtifacts: (target, product) => ({
    files: compileSoundArtifacts(target.name, product.sounds, product.hooks),
  }),
  buildMetadata: (product) => buildSoundMetadata(product.sounds),
};
