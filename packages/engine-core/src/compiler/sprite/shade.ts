import { clamp } from '@ashfox/internal-contracts';
import {
  LIGHTS,
  type LitSpriteShade,
  type SpriteGrain,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import {
  blinnSpec,
  norm3,
  shadeEmboss,
  shadeGem,
  shadeGlass,
  shadeMetalOrBlade,
  shadeUiFrame,
  type ShadeResult,
  type ShadeSampleInput,
} from './shaderModels';

const normalFor = ({ shade, gradX, gradY, sdfDist }: ShadeSampleInput) => {
  const depth = Math.max(0, -sdfDist);
  const width = shade.bevel_width ?? (shade.form === 'bevel' ? 3 : 9);
  let slope = shade.form === 'round' ? Math.exp(-depth / width) : Math.max(0, 1 - depth / width);
  if (shade.form === 'bevel' && shade.axis) {
    const [a, b] = shade.axis;
    const [u, v] = norm3(b[0] - a[0], b[1] - a[1], 0);
    slope *= 1 - 0.45 * Math.abs(u * gradX + v * gradY);
  }
  if (shade.form === 'cylinder' && shade.axis) {
    const [a, b] = shade.axis;
    const [u, v] = norm3(a[1] - b[1], b[0] - a[0], 0);
    const radial = (u * gradX + v * gradY) * slope;
    return norm3(u * radial, v * radial, Math.sqrt(1 - radial * radial + 0.04));
  }
  if (shade.form === 'facet') {
    const angle = (Math.round((Math.atan2(gradY, gradX) * 4) / Math.PI) * Math.PI) / 4;
    return slope > 0.25 ? norm3(Math.cos(angle), Math.sin(angle), 0.7) : norm3(0, 0, 1);
  }
  return norm3(gradX * slope, gradY * slope, Math.sqrt(1 - slope * slope + 0.04));
};

const shadeStandardContinuous = (inp: ShadeSampleInput): ShadeResult => {
  if (inp.shade.contrast === 0) return { tone: 2, specBoost: 0 };
  const [L0, L1, L2] = inp.lightVec;
  const [nx, ny, nz] = normalFor(inp);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const spec =
    inp.shade.specular > 0 ? blinnSpec(nx, ny, nz, inp.halfVec, 16) * inp.shade.specular * 0.45 : 0;
  const lit = (ndotl - 0.5) * (0.48 + 0.32 * inp.shade.contrast) + spec;
  const tone = clamp(2.0 + lit * 2.5, 0, 4);
  return { tone, specBoost: clamp(spec * 0.75, 0, 1) };
};

const MATERIAL_SHADERS = {
  metal: shadeMetalOrBlade,
  blade: shadeMetalOrBlade,
  glass: shadeGlass,
  gem: shadeGem,
  crystal: shadeGem,
  emboss: shadeEmboss,
  gold: shadeEmboss,
  ui_9slice: shadeUiFrame,
};

export const shadeNeedsSdfGradient = (shade: SpriteShade): boolean => !isUnlitFlatShade(shade);

/** Apply form relief to the material's own tone with the same light and surface normals as standard shading. */
const formRelief = (inp: ShadeSampleInput): number => {
  if (inp.shade.form === 'flat') return 0;
  const [lx, ly, lz] = inp.lightVec;
  const [nx, ny, nz] = normalFor(inp);
  return (lx * nx + ly * ny + lz * (nz - 1)) * 0.3;
};

const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

export interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
}

export interface PreparedShadeLight {
  readonly partSpace: PartShadeSpace | undefined;
  readonly lightVec: readonly [number, number, number];
  readonly halfVec: readonly [number, number, number];
}

/** Prepare the layer's normalized light vectors and optional mask-local shading frame. */
export const prepareShadeLight = (
  shade: SpriteShade,
  partSpace?: PartShadeSpace,
): PreparedShadeLight | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lightVec = norm3(ldx * 0.85, ldy * 0.85, 0.72);
  const halfVec = norm3(lightVec[0], lightVec[1], lightVec[2] + 1);
  return { lightVec, halfVec, partSpace };
};

type MaterialShadeInput = Omit<ShadeSampleInput, 'lightVec' | 'halfVec' | 'shade'> & {
  readonly shade: SpriteShade;
  readonly preparedLight?: PreparedShadeLight | null;
};

const prepareShadeSample = (
  input: MaterialShadeInput,
  shade: LitSpriteShade,
  light: PreparedShadeLight,
): ShadeSampleInput => {
  const { lightVec, halfVec, partSpace } = light;
  if (!partSpace) return { ...input, shade, lightVec, halfVec };
  const { at, scale } = partSpace;
  const cx = (input.x + 0.5 - at[0]) / scale;
  const cy = (input.y + 0.5 - at[1]) / scale;
  // Axis coordinates start at the mask origin.
  const x = cx - 0.5;
  const y = cy - 0.5;
  return {
    ...input,
    shade,
    lightVec,
    halfVec,
    x,
    y,
    lx: input.hasSpine ? (input.lx + 0.5) / scale - 0.5 : x,
    ly: input.hasSpine ? (input.ly + 0.5) / scale - 0.5 : y,
    sdfDist: input.sdfDist / scale,
  };
};

export const evaluateMaterialShade = (input: MaterialShadeInput): ShadeResult => {
  const { shade } = input;
  if (isUnlitFlatShade(shade)) return { tone: 2, specBoost: 0 };
  const light = input.preparedLight ?? prepareShadeLight(shade)!;
  const full = prepareShadeSample(input, shade, light);
  const model = shade.model ?? 'standard';
  if (model === 'standard') return shadeStandardContinuous(full);
  return MATERIAL_SHADERS[model](full, formRelief(full));
};

const hashCell = (cx: number, cy: number, seed: number): number => {
  let v = (seed ^ Math.imul(cx + 1, 0x9e3779b1) ^ Math.imul(cy + 1, 0x85ebca6b)) >>> 0;
  v = Math.imul(v ^ (v >>> 16), 0x7feb352d) >>> 0;
  v = Math.imul(v ^ (v >>> 15), 0x846ca68b) >>> 0;
  return (v ^ (v >>> 16)) >>> 0;
};

/** Deterministic sprite grain delta in [-amount, +amount]. */
export const grainDelta = (grain: SpriteGrain, x: number, y: number): number => {
  if (grain.mode === 'none' || grain.amount === 0) return 0;
  let cx = x;
  let cy = y;
  if (grain.mode === 'clustered') {
    cx = Math.floor(x / 2);
    cy = Math.floor(y / 2);
  } else if (grain.mode === 'directional') {
    if (grain.axis === 'horizontal') cx = Math.floor(x / 3);
    else if (grain.axis === 'vertical') cy = Math.floor(y / 3);
    else {
      cx = Math.floor((x + y) / 3);
      cy = Math.floor((x - y) / 2);
    }
  }
  const v = hashCell(cx, cy, grain.seed) / 0xffffffff;
  const threshold = grain.mode === 'soft' ? 0.12 : 0.17;
  if (v < threshold) return -grain.amount * 0.28;
  if (v > 1 - threshold) return grain.amount * 0.28;
  return 0;
};

export const finalTone = (base: number, delta: number): number => clamp(base + delta, 0, 4);
