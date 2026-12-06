import { compareText } from '@ashfox/internal-contracts';
import { parseSoundDocument } from './source';
import { SoundError, fail } from './validate';
import { checkMastered, renderValidatedRecipe, measure } from './render';
import { applyMasterBus, conditionMaster, masterVariants } from './master';
import { encodeWav } from './wav';
import { bakeLoop, releaseOneshot } from './loop';
import { frame } from './curve';
import { readRecipe, readRecipeWithBudget } from './read';
import type { SoundProduct, SoundRecipe, SoundVariant } from './contract';
export { applySoundDefaults, resolveParamValue } from './soundParams';
export {
  parseSoundSource,
  parseSoundUnit,
  type SoundImportDecl,
  type SoundNamedDecl,
  type SoundOutputRaw,
  type SoundPreviewRaw,
  type SoundSourceUnit,
} from './source';
export { resolveCrossModuleSoundDesigns } from './design';
export { readRecipe } from './read';
export { render, master, measure } from './render';
export { encodeWav, inspectWav, decodeCanonicalPcm16Wav, type WavChunkInfo } from './wav';
export { downmixWavToMono } from './downmix';
export { AUDIO_POLICY } from './random';
export {
  SOUND_PROFILES,
  MATERIAL_PRESETS,
  GRANULAR_TEXTURES,
  PARTICLE_TEXTURES,
  SPACE_PRESETS,
} from './contract';
export { evaluateSoundQuality, formatSoundGateFailure } from './audit';
export { SoundSyntaxError } from './validate';
export { renderSoundInspectSheet } from './sheet';
export type { SoundBudget } from './plan';
export const soundBudget = (recipe: SoundRecipe) => readRecipeWithBudget(recipe).budget;
export const soundRecipeBudget = (rawRecipe: unknown) => readRecipeWithBudget(rawRecipe).budget;
export type {
  SoundRecipe,
  SoundProduct,
  SoundVoice,
  Control,
  Curve,
  EnvelopeControl,
  GainControl,
  MaterialPreset,
  MaterialSource,
  GranularSource,
  ShockwaveSource,
  ParticlesSource,
} from './contract';

/** Final-frame ceiling for one-shots: anything louder is an audible end click. */
const ONESHOT_END_CEILING = 10 ** (-48 / 20);

const tagVariant = <T>(variant: SoundRecipe['variants'][number], run: () => T): T => {
  try {
    return run();
  } catch (error) {
    if (error instanceof SoundError)
      throw new SoundError(error.path, `${error.detail}; variant ${variant.id}`, error.hint);
    throw error;
  }
};

const productFromPcm = (
  recipe: SoundRecipe,
  variant: SoundRecipe['variants'][number],
  pcm: Float64Array,
): SoundProduct => {
  const channels = recipe.channels ?? 2;
  const wav = encodeWav(pcm, recipe.sample_rate, channels);
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(44 + i * 2, true) / 32767;
  const stats = measure(pcm, channels);
  if (stats.peak === 0) fail('recipe.output.gainDb', 'output quantizes to silence');
  if (stats.peak > 10 ** (recipe.output.peakDb / 20))
    fail(
      'recipe.output.gainDb',
      `decoded PCM16 peak ${stats.peak} exceeds ceiling; lower gainDb below ${(recipe.output.gainDb + 20 * Math.log10(10 ** (recipe.output.peakDb / 20) / stats.peak)).toFixed(3)}`,
    );
  const frames = pcm.length / channels;
  if (recipe.playback.kind === 'oneshot') {
    for (let ch = 0; ch < channels; ch++) {
      if (Math.abs(pcm[(frames - 1) * channels + ch]!) > ONESHOT_END_CEILING)
        fail('recipe.playback', 'one-shot final frame exceeds -48 dBFS (end click)');
    }
  }
  const playback =
    recipe.playback.kind === 'oneshot'
      ? ({ kind: 'oneshot' } as const)
      : ({ kind: 'loop', startFrame: 0, endFrame: frames } as const);
  return Object.freeze({
    id: recipe.id,
    profile: recipe.profile,
    variant: variant.id,
    wav,
    frames,
    rawFrames: frame(recipe.duration),
    sample_rate: 48000,
    channels,
    ...stats,
    playback: Object.freeze(playback),
  });
};

const renderSingleProduct = (
  recipe: SoundRecipe,
  variant: SoundVariant,
  channels: 1 | 2,
  rate: number,
  loop: boolean,
): SoundProduct =>
  tagVariant(variant, () => {
    const rendered = bakeLoop(renderValidatedRecipe(recipe, variant.id), recipe.playback, channels);
    const pcm = checkMastered(
      applyMasterBus(rendered, recipe.output, channels, rate, loop),
      recipe.output,
      channels,
    );
    return productFromPcm(recipe, variant, loop ? pcm : releaseOneshot(pcm, channels, rate));
  });

/**
 * Renders every variant, masters them with one shared loudness trim, and
 * releases one-shots with a bounded fade tail.
 */
const renderProducts = (recipe: SoundRecipe): readonly SoundProduct[] => {
  const channels = recipe.channels ?? 2;
  const rate = recipe.sample_rate;
  const loop = recipe.playback.kind === 'loop';
  const sorted = [...recipe.variants].sort((a, b) => compareText(a.id, b.id));
  if (recipe.output.targetLufs === undefined) {
    return Object.freeze(sorted.map((v) => renderSingleProduct(recipe, v, channels, rate, loop)));
  }
  const conditioned = sorted.map((variant) =>
    tagVariant(variant, () =>
      conditionMaster(
        bakeLoop(renderValidatedRecipe(recipe, variant.id), recipe.playback, channels),
        recipe.output,
        channels,
        rate,
        loop,
      ),
    ),
  );
  const mastered = masterVariants(conditioned, recipe.output, channels, rate);
  return Object.freeze(
    sorted.map((variant, i) =>
      tagVariant(variant, () => {
        const pcm = checkMastered(mastered[i]!, recipe.output, channels);
        return productFromPcm(recipe, variant, loop ? pcm : releaseOneshot(pcm, channels, rate));
      }),
    ),
  );
};

export const compileSoundRecipe = (
  rawRecipe: unknown,
  file = 'sound.ashfox',
): readonly SoundProduct[] => {
  const recipe = readRecipe(rawRecipe);
  try {
    return renderProducts(recipe);
  } catch (error) {
    if (error instanceof SoundError)
      throw new SoundError(error.path, `${file}: ${error.detail}`, error.hint);
    throw error;
  }
};

export const compileSoundSource = (source: string, file: string): readonly SoundProduct[] => {
  const { recipe, report } = parseSoundDocument(source, file);
  try {
    return renderProducts(recipe);
  } catch (error) {
    return report(error);
  }
};
