import type { SpriteGrain, SpriteShade } from '../../project/sprite/contract';
import { evaluatePattern, type PatternSample, type PreparedPattern } from './patterns';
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
  readonly shadeX: number;
  readonly shadeY: number;
  readonly lx: number;
  readonly ly: number;
  readonly bw: number;
  readonly bh: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly spineT: number;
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
  readonly specBoost: number;
  readonly rawGrainDelta: number;
  readonly grainTone: number;
  readonly usedPattern: boolean;
}

const evalPixelPattern = (input: CellSampleInput): PatternSample =>
  input.pattern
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

/** Resolve continuous OKLab-interpolated RGB color for one shaded SDF tone sample. */
export const resolvePixelRgb = (
  baseLut: RampLut,
  patLut: RampLut,
  tone: number,
  blend: number | undefined,
  specBoost: number,
): readonly [number, number, number] => {
  const [pr, pg, pb] = sampleRampLut(patLut, tone);
  let r = pr;
  let g = pg;
  let b = pb;
  if (blend !== undefined && blend > 0 && blend < 1) {
    const [br, bg, bb] = sampleRampLut(baseLut, tone);
    r = br + (pr - br) * blend;
    g = bg + (pg - bg) * blend;
    b = bb + (pb - bb) * blend;
  }
  if (specBoost > 0) {
    const [hr, hg, hb] = sampleRampLut(patLut, 4);
    const wr = Math.min(255, hr * 0.45 + 255 * 0.55);
    const wg = Math.min(255, hg * 0.45 + 255 * 0.55);
    const wb = Math.min(255, hb * 0.45 + 255 * 0.55);
    r += (wr - r) * specBoost;
    g += (wg - g) * specBoost;
    b += (wb - b) * specBoost;
  }
  return [r, g, b];
};

/**
 * Evaluate deterministic pattern, base shade, and optional grain once per covered cell
 * so all stage canvases share the invariant material computation.
 */
export const evaluateCellSample = (
  ramps: ReadonlyMap<string, RampLut>,
  input: CellSampleInput,
): SharedCellSample | null => {
  const pat = evalPixelPattern(input);
  if (input.overlayOnly && !pat.active) return null;
  const baseLut = ramps.get(input.materialId)!;
  const patLut = ramps.get(pat.material) ?? baseLut;
  let baseTone = 2;
  let specBoost = 0;
  if (!input.overlayOnly && input.needsShade) {
    const shaded = evaluateMaterialShade({
      shade: input.shade,
      preparedLight: input.preparedLight,
      x: input.shadeX,
      y: input.shadeY,
      lx: input.lx,
      ly: input.ly,
      bw: input.bw,
      bh: input.bh,
      sdfDist: input.sdfDist,
      gradX: input.gradX,
      gradY: input.gradY,
      spineT: input.spineT,
      spinePerp: input.spinePerp,
      hasSpine: input.hasSpine,
    });
    baseTone = Math.max(0, Math.min(4, shaded.tone + pat.toneDelta));
    specBoost = shaded.specBoost;
  }
  const hasGrain =
    input.needsGrain && !pat.isMortar && input.grain.mode !== 'none' && input.grain.amount !== 0;
  const rawGrainDelta = hasGrain ? grainDelta(input.grain, input.x, input.y) : 0;
  const grainTone = input.overlayOnly ? baseTone : finalTone(baseTone, rawGrainDelta);
  return {
    pat,
    baseLut,
    patLut,
    baseTone,
    specBoost,
    rawGrainDelta,
    grainTone,
    usedPattern: pat.active && input.pattern !== undefined && input.pattern.spec.kind !== 'solid',
  };
};
