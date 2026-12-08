import type { SpriteGrain, SpritePatternSpec, SpriteShade } from '../../project/sprite/contract';
import type { SpritePixelEvidence } from './contract';
import { evaluatePattern, type PatternSample } from './patterns';
import { sampleRampLut, type RampLut } from './ramp';
import { evaluateMaterialShade, finalTone, grainDelta } from './shade';

export interface PixelPaintContext {
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: readonly [number, number, number] | null;
  readonly trackEvidence: boolean;
  readonly ramps: ReadonlyMap<string, RampLut>;
}

interface ShadedPixelInput {
  readonly x: number;
  readonly y: number;
  readonly shadeX?: number;
  readonly shadeY?: number;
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
  readonly grain: SpriteGrain;
  readonly pattern: SpritePatternSpec | undefined;
  readonly overlayOnly: boolean;
  readonly prevBaseTone: number | null;
  readonly owner: SpritePixelEvidence | null;
}

interface ShadedPixelResult {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly baseTone: number;
  readonly material: string;
  readonly usedPattern: boolean;
  readonly evidence: SpritePixelEvidence | null;
}

const evalPixelPattern = (ctx: PixelPaintContext, input: ShadedPixelInput): PatternSample =>
  input.pattern
    ? evaluatePattern(
        input.pattern,
        input.x,
        input.y,
        ctx.width,
        ctx.height,
        ctx.wrap,
        input.materialId,
        input.lx,
        input.ly,
        input.bw,
        input.bh,
      )
    : { active: true, material: input.materialId, toneDelta: 0 };

const resolvePixelRgb = (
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

const buildPixelEvidence = (
  ctx: PixelPaintContext,
  owner: SpritePixelEvidence | null,
  material: string,
  base: number,
  tone: number,
): SpritePixelEvidence | null =>
  ctx.trackEvidence && owner
    ? {
        ...owner,
        material,
        baseTone: base,
        grainDelta: tone - base,
        protected: false,
      }
    : null;

/** Resolve continuous OKLab-interpolated RGB color and evidence for one shaded SDF pixel. */
export const computeShadedPixel = (
  ctx: PixelPaintContext,
  input: ShadedPixelInput,
): ShadedPixelResult | null => {
  const pat = evalPixelPattern(ctx, input);
  if (input.overlayOnly && !pat.active) return null;
  if (input.overlayOnly && input.prevBaseTone === 0 && input.pattern?.kind !== 'crack') {
    return null;
  }
  const baseLut = ctx.ramps.get(input.materialId)!;
  const patLut = ctx.ramps.get(pat.material) ?? baseLut;
  const shaded = input.overlayOnly
    ? { tone: input.prevBaseTone ?? 2, specBoost: 0 }
    : evaluateMaterialShade({
        shade: input.shade,
        x: input.shadeX ?? input.x,
        y: input.shadeY ?? input.y,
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
  const base = Math.max(0, Math.min(4, shaded.tone + pat.toneDelta));
  const rawDelta = pat.isMortar ? 0 : grainDelta(input.grain, input.x, input.y);
  const tone = ctx.shadeOnly ? base : finalTone(base, rawDelta);
  const [r, g, b] = ctx.silhouetteRgb
    ? ctx.silhouetteRgb
    : resolvePixelRgb(baseLut, patLut, tone, pat.blend, ctx.shadeOnly ? 0 : shaded.specBoost);
  return {
    r,
    g,
    b,
    baseTone: base,
    material: pat.material,
    usedPattern: input.pattern !== undefined && input.pattern.kind !== 'solid',
    evidence: buildPixelEvidence(ctx, input.owner, pat.material, base, tone),
  };
};
