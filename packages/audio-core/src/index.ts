import { compareText } from '@ashfox/internal-contracts';
import { parseSoundDocument, parseSoundUnit } from './source';
import { readBank, sharedBanks } from './banks';
import { SoundError, fail } from './validate';
export { SoundError };
export { effectSchemas } from './effectSchema';
export { isSoundDecimal } from './scalar';
import { checkMastered, renderValidatedRecipe, measure } from './render';
import { conditionMaster, masterVariants } from './master';
import { decodeCanonicalPcm16Samples, encodeWav, quantizePcm16 } from './wav';
import { bakeLoop, releaseOneshot } from './loop';
import { frame } from './curve';
import { readRecipeWithBudget } from './read';
import {
  readBakedPlayback,
  type SoundProduct,
  type SoundRecipe,
  type SoundVariant,
  type RoomResponse,
} from './contract';
import { renderSpaceImpulsePcm } from './space';
export { applySoundDefaults, resolveParamValue } from './soundParams';
export {
  checkSoundSequenceCount,
  parseSoundUnit,
  SOUND_UNIT_SOURCE,
  type SoundImportDecl,
  type SoundNamedDecl,
  type SoundOutputRaw,
  type SoundPreviewRaw,
  type SoundSourceUnit,
} from './source';
export { resolveCrossModuleSoundDesigns } from './design';
export { render, master, measure } from './render';
export {
  decodeCanonicalPcm16Samples,
  decodeCanonicalPcm16Wav,
  encodeWav,
  inspectWav,
  readCanonicalPcm16Header,
  soundWaveBins,
} from './wav';
export { downmixWavToMono } from './downmix';
export { AUDIO_POLICY } from './random';
export { SOUND_SOURCE_KINDS } from './readSource';
export { MIN_BAKED_LOOP_FRAMES, readBakedPlayback } from './contract';
export {
  bindRoomResponse,
  bindVoiceBank,
  voiceBankReferences,
  findBank,
  localBanks,
  readBank,
  sharedBanks,
  type BankLookup,
  type SoundBankDecl,
} from './banks';
export type { BankKind, ScoringData } from './contract';
export { evaluateSoundQuality, formatSoundGateFailure } from './audit';
export { SOUND_ID_MAX_LENGTH, SoundSyntaxError } from './validate';
export { renderSoundInspectSheet } from './sheet';
import type { SoundBudget } from './plan';
export type { SoundBudget };
export const soundRecipeBudget = (rawRecipe: unknown) => readRecipeWithBudget(rawRecipe).budget;
export type { SoundProduct } from './contract';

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
  impulses: SoundProduct['impulses'],
): SoundProduct => {
  const channels = recipe.channels ?? 2;
  const wav = encodeWav(pcm, recipe.sample_rate, channels);
  const { pcm: decoded, frames } = decodeCanonicalPcm16Samples(wav);
  const stats = measure(decoded, channels);
  if (stats.peak === 0) fail('recipe.output.gainDb', 'output quantizes to silence');
  if (stats.peak > 10 ** (recipe.output.peakDb / 20))
    fail(
      'recipe.output.gainDb',
      `decoded PCM16 peak ${stats.peak} exceeds ceiling; lower gainDb below ${(recipe.output.gainDb + 20 * Math.log10(10 ** (recipe.output.peakDb / 20) / stats.peak)).toFixed(3)}`,
    );
  if (recipe.playback.kind === 'oneshot' && decoded.subarray(-channels).some((v) => v !== 0))
    fail('recipe.playback', 'one-shot final frame must be zero');
  const playback =
    readBakedPlayback(
      recipe.playback.kind === 'oneshot'
        ? { kind: 'oneshot' }
        : { kind: 'loop', startFrame: 0, endFrame: frames },
      frames,
    ) ?? fail('recipe.playback', 'Invalid baked playback metadata');
  return Object.freeze({
    id: recipe.id,
    ...(recipe.sfx && {
      sfx: {
        ...recipe.sfx,
        seed: recipe.seed,
        layers: recipe.sequences.flatMap((s) => s.layer ?? []),
      },
    }),
    ...(impulses?.peak ? { impulses: Object.freeze(impulses) } : {}),
    profile: recipe.profile,
    ...(recipe.scoring
      ? { scoring: recipe.scoring }
      : { unscored: `no scoring bank "${recipe.profile}" was given to this compile` }),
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

/** Masters target variants together, or streams fixed-gain variants individually. */
const renderProducts = (
  recipe: SoundRecipe,
  preview?: Parameters<typeof renderValidatedRecipe>[3],
): readonly SoundProduct[] => {
  if (preview && recipe.sequences.some((s) => !s.layer))
    fail('recipe.sfx', 'sound preview requires sfx layers');
  const channels = recipe.channels ?? 2;
  const rate = recipe.sample_rate;
  const loop = recipe.playback.kind === 'loop';
  const hasTarget = recipe.output.targetLufs !== undefined;
  const sorted = [...recipe.variants].sort((a, b) => compareText(a.id, b.id));
  const selected = preview ? sorted.filter((v) => v.id === preview.variant) : sorted;
  if (!selected.length) fail('recipe.variants', 'renderer variant must be declared');
  const stats = new Map(sorted.map((v) => [v, { peak: 0, overflow: 0 }]));
  const condition = (variant: SoundVariant) =>
    tagVariant(variant, () =>
      conditionMaster(
        bakeLoop(
          renderValidatedRecipe(
            recipe,
            variant.id,
            stats.get(variant),
            preview?.variant === variant.id ? preview : undefined,
          ),
          recipe.playback,
          channels,
        ),
        recipe.output,
        channels,
        rate,
        loop,
      ),
    );
  const finalize = (pcm: Float64Array): void => {
    if (!loop) releaseOneshot(pcm, channels, rate);
    if (hasTarget) quantizePcm16(pcm);
  };
  const master = (variants: readonly SoundVariant[]) =>
    masterVariants(variants.map(condition), recipe.output, channels, rate, { finalize });
  const toProduct = (variant: SoundVariant, pcm: Float64Array): SoundProduct =>
    tagVariant(variant, () =>
      productFromPcm(
        recipe,
        variant,
        checkMastered(pcm, recipe.output, channels),
        stats.get(variant),
      ),
    );
  if (!hasTarget)
    return Object.freeze(selected.map((variant) => toProduct(variant, master([variant])[0]!)));
  const mastered = master(sorted);
  return Object.freeze(
    selected.map((variant) => toProduct(variant, mastered[sorted.indexOf(variant)]!)),
  );
};

class PreparedSoundRecipe {
  readonly #recipe: SoundRecipe;
  readonly budget: SoundBudget;

  constructor(rawRecipe: unknown) {
    const { recipe, budget } = readRecipeWithBudget(rawRecipe);
    this.#recipe = recipe;
    this.budget = budget;
    Object.freeze(this);
  }

  compile(
    file: string,
    preview?: Parameters<typeof renderValidatedRecipe>[3],
  ): readonly SoundProduct[] {
    try {
      return renderProducts(this.#recipe, preview);
    } catch (error) {
      if (error instanceof SoundError)
        throw new SoundError(error.path, `${file}: ${error.detail}`, error.hint);
      throw error;
    }
  }
}

export type { PreparedSoundRecipe };
export const prepareSoundRecipe = (rawRecipe: unknown): PreparedSoundRecipe =>
  new PreparedSoundRecipe(rawRecipe);

export const compileSoundRecipe = (
  rawRecipe: unknown,
  file = 'sound.ashfox',
): readonly SoundProduct[] => prepareSoundRecipe(rawRecipe).compile(file);

/** Compiles one file without a directory; `modules` offers the banks it may name. */
export const compileSoundSource = (
  source: string,
  file: string,
  modules: readonly { readonly file: string; readonly source: string }[] = [],
): readonly SoundProduct[] => {
  const shared = sharedBanks(
    modules.map((m) => ({ file: m.file, banks: parseSoundUnit(m.source, m.file).banks })),
  );
  const { recipe, report } = parseSoundDocument(source, file, shared);
  try {
    return renderProducts(recipe);
  } catch (error) {
    return report(error);
  }
};

/** Renders a canonical deterministic stereo reverb IR WAV from `audio-core/src/space.ts`. */
export const renderSpaceImpulseResponse = (id: string, response: RoomResponse): SoundProduct => {
  const sampleRate = 48000;
  const channels = 2 as const;
  const pcm = renderSpaceImpulsePcm(readBank('room_ir', response, id), sampleRate);
  const wav = encodeWav(pcm, sampleRate, channels);
  const { pcm: decoded, frames } = decodeCanonicalPcm16Samples(wav);
  const stats = measure(decoded, channels);
  const playback = readBakedPlayback({ kind: 'oneshot' }, frames);
  if (!playback || frames > sampleRate * 3 || !Number.isFinite(stats.rms))
    return fail(id, 'Invalid impulse response playback metadata');
  return Object.freeze({
    id,
    profile: 'reverb',
    unscored: 'a reverb impulse response is not scored',
    variant: 'base',
    wav,
    frames,
    rawFrames: frames,
    sample_rate: sampleRate,
    channels,
    ...stats,
    playback: Object.freeze(playback),
  });
};
