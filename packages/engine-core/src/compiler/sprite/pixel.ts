import { clamp01 } from '@ashfox/internal-contracts';
import type { SpriteGrain, SpriteShade } from '../../project/sprite/contract';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../textures/colorSpace';
import { evaluatePattern, type PatternSample, type PreparedPattern } from './materialField';
import { sampleRampLut } from './ramp';
import { type RampLut } from './rampLut';
import { evaluateMaterialShade, finalTone, grainDelta, type PreparedShadeLight } from './shade';

export interface PixelPaintContext {
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: readonly [number, number, number] | null;
  readonly ramps: ReadonlyMap<string, RampLut>;
}

interface CellSampleInput {
  readonly x: number;
  readonly y: number;
  readonly lx: number;
  readonly ly: number;
  readonly bw: number;
  readonly bh: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly halfThickness: number;
  readonly spinePerp: number;
  readonly hasSpine: boolean;
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly preparedLight: PreparedShadeLight | null;
  readonly grain: SpriteGrain;
  readonly pattern: PreparedPattern | undefined;
  readonly overlayOnly: boolean;
  readonly needsShade: boolean;
  readonly needsGrain: boolean;
}

export interface SharedCellSample {
  readonly pat: PatternSample;
  readonly baseLut: RampLut;
  readonly patLut: RampLut;
  readonly baseTone: number;
  readonly specEnergy: number;
  readonly metallic: number;
  readonly rawGrainDelta: number;
  readonly grainTone: number;
  readonly usedPattern: boolean;
}

const SPECULAR_LINEAR_CAP = 0.94;
const toLin = (c: number) => srgbChannelToLinear(clamp01(c / 255));

/** Resolve OKLab-interpolated RGB in linear light with one energy-conserving specular term. */
export const resolvePixelRgb = (
  baseLut: RampLut,
  patLut: RampLut,
  tone: number,
  blend: number | undefined,
  specEnergy: number,
  metallic = 0,
): readonly [number, number, number] => {
  const pat = sampleRampLut(patLut, tone);
  const hasBlend = blend !== undefined && blend > 0 && blend < 1;
  if (!hasBlend && specEnergy <= 0) return pat;
  const base = hasBlend ? sampleRampLut(baseLut, tone) : pat;
  const lin = [0, 1, 2].map((i) => {
    const p = toLin(pat[i]!);
    return hasBlend ? toLin(base[i]!) + (p - toLin(base[i]!)) * blend : p;
  });
  if (specEnergy > 0) {
    const peak = Math.max(lin[0]!, lin[1]!, lin[2]!, 1e-4);
    for (let i = 0; i < 3; i += 1) {
      const tint = 1 - metallic + metallic * (lin[i]! / peak);
      lin[i] = lin[i]! + Math.max(0, SPECULAR_LINEAR_CAP - lin[i]!) * specEnergy * tint;
    }
  }
  return [
    linearChannelToSrgb(lin[0]!) * 255,
    linearChannelToSrgb(lin[1]!) * 255,
    linearChannelToSrgb(lin[2]!) * 255,
  ];
};

/** Evaluate pattern, base shade, and optional grain once per covered cell across all stages. */
export const evaluateCellSample = (
  ramps: ReadonlyMap<string, RampLut>,
  input: CellSampleInput,
): SharedCellSample | null => {
  const pat = input.pattern
    ? evaluatePattern(
        input.pattern,
        input.x,
        input.y,
        input.materialId,
        input.lx,
        input.ly,
        input.bw,
        input.bh,
      )
    : { active: true, material: input.materialId, toneDelta: 0 };
  if (input.overlayOnly && !pat.active) return null;
  const baseLut = ramps.get(input.materialId)!;
  const patLut = ramps.get(pat.material) ?? baseLut;
  const shaded =
    !input.overlayOnly && input.needsShade
      ? evaluateMaterialShade(input)
      : { tone: 2, specEnergy: 0, metallic: 0 };
  const baseTone = input.overlayOnly ? 2 : Math.max(0, Math.min(4, shaded.tone + pat.toneDelta));
  const hasGrain =
    input.needsGrain && !pat.isMortar && input.grain.mode !== 'none' && input.grain.amount !== 0;
  const rawGrainDelta = hasGrain ? grainDelta(input.grain, input.x, input.y) : 0;
  const grainTone = input.overlayOnly ? baseTone : finalTone(baseTone, rawGrainDelta);
  return {
    pat,
    baseLut,
    patLut,
    baseTone,
    specEnergy: shaded.specEnergy,
    metallic: shaded.metallic,
    rawGrainDelta,
    grainTone,
    usedPattern: pat.active && input.pattern !== undefined && input.pattern.spec.kind !== 'solid',
  };
};
