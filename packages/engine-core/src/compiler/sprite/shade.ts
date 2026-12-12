import { clamp } from '@ashfox/internal-contracts';
import { normalize3 } from '../../math/vec3';
import {
  LIGHTS,
  type LitSpriteShade,
  type SpriteGrain,
  type SpriteMask,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import {
  shadeEmboss,
  shadeGem,
  shadeGlass,
  shadeMetalOrBlade,
  shadeUiFrame,
  type ShadeResult,
  type ShadeSampleInput,
} from './shaderModels';

const normalize = (x: number, y: number, z: number): readonly [number, number, number] =>
  normalize3([x, y, z], 1e-6, [x / 1e-6, y / 1e-6, z / 1e-6]);

const roundNormal = (
  x: number,
  y: number,
  w: number,
  h: number,
): readonly [number, number, number] => {
  let u = (2 * x + 1 - w) / Math.max(1, w);
  let v = (2 * y + 1 - h) / Math.max(1, h);
  const r2 = u * u + v * v;
  if (r2 > 0.96) {
    const scale = Math.sqrt(0.96 / r2);
    u *= scale;
    v *= scale;
  }
  const nz = Math.sqrt(Math.max(0.04, 1 - u * u - v * v));
  return normalize(u, v, nz);
};

const bevelNormal = (
  shade: LitSpriteShade,
  cx: number,
  cy: number,
): readonly [number, number, number] => {
  const [a, b] = shade.axis!;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.max(1, Math.hypot(dx, dy));
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;
  const d = (cx + 0.5 - a[0]) * px + (cy + 0.5 - a[1]) * py;
  const t = clamp(((cx + 0.5 - a[0]) * ux + (cy + 0.5 - a[1]) * uy) / len, 0, 1);
  if (Math.abs(d) < 0.7) {
    return normalize((t - 0.5) * ux * 0.25, (t - 0.5) * uy * 0.25, 0.96);
  }
  const side = Math.sign(d);
  return normalize(
    px * side * 0.8 + ux * (t - 0.5) * 0.22,
    py * side * 0.8 + uy * (t - 0.5) * 0.22,
    0.56,
  );
};

const cylinderNormal = (
  shade: LitSpriteShade,
  cx: number,
  cy: number,
  w: number,
  h: number,
): readonly [number, number, number] => {
  const [a, b] = shade.axis!;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.max(1, Math.hypot(dx, dy));
  const px = -dy / len;
  const py = dx / len;
  const radius = Math.max(1.4, Math.min(w, h) * 0.45);
  const signed = clamp(((cx + 0.5 - a[0]) * px + (cy + 0.5 - a[1]) * py) / radius, -0.95, 0.95);
  const nz = Math.sqrt(Math.max(0.05, 1 - signed * signed));
  return normalize(signed * px, signed * py, nz);
};

const facetNormal = (
  x: number,
  y: number,
  w: number,
  h: number,
): readonly [number, number, number] => {
  const u = (2 * x + 1 - w) / Math.max(1, w);
  const v = (2 * y + 1 - h) / Math.max(1, h);
  if (v < -0.35 + Math.abs(u) * 0.55) return normalize(u * 0.4, -0.78, 0.56);
  if (u - 0.22 * v < -0.18) return normalize(-0.78, -0.18, 0.6);
  if (u + 0.22 * v > 0.18) return normalize(0.78, 0.24, 0.58);
  if (v > 0.42) return normalize(0.15, 0.78, 0.55);
  return normalize(-0.12, -0.1, 0.98);
};

const normalFor = (
  shade: LitSpriteShade,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  cx: number,
  cy: number,
): readonly [number, number, number] => {
  if (shade.form === 'round') return roundNormal(lx, ly, bw, bh);
  if (shade.form === 'bevel') return bevelNormal(shade, cx, cy);
  if (shade.form === 'cylinder') return cylinderNormal(shade, cx, cy, bw, bh);
  return facetNormal(lx, ly, bw, bh);
};

const shadeStandardContinuous = (inp: ShadeSampleInput): ShadeResult => {
  if (inp.shade.contrast === 0) return { tone: 2, specBoost: 0 };
  const [L0, L1, L2] = inp.lightVec;
  const [nx, ny, nz] = normalFor(inp.shade, inp.lx, inp.ly, inp.bw, inp.bh, inp.x, inp.y);
  const ndotl = nx * L0 + ny * L1 + nz * L2;
  const [hx, hy, hz] = inp.halfVec;
  const ndoth = Math.max(0, nx * hx + ny * hy + nz * hz);
  const spec = inp.shade.specular > 0 ? Math.pow(ndoth, 16) * inp.shade.specular * 0.45 : 0;
  const lit = (ndotl - 0.5) * (0.48 + 0.32 * inp.shade.contrast) + spec;
  const tone = clamp(2.0 + lit * 2.5, 0, 4);
  return { tone, specBoost: clamp(spec * 0.75, 0, 1) };
};

const MATERIAL_SHADERS = {
  metal: { evaluate: shadeMetalOrBlade, needsGradient: true },
  blade: { evaluate: shadeMetalOrBlade, needsGradient: true },
  glass: { evaluate: shadeGlass, needsGradient: true },
  gem: { evaluate: shadeGem, needsGradient: false },
  crystal: { evaluate: shadeGem, needsGradient: false },
  emboss: { evaluate: shadeEmboss, needsGradient: true },
  gold: { evaluate: shadeEmboss, needsGradient: true },
  ui_9slice: { evaluate: shadeUiFrame, needsGradient: false },
};

export const shadeNeedsSdfGradient = ({ model = 'standard' }: SpriteShade): boolean =>
  model !== 'standard' && MATERIAL_SHADERS[model].needsGradient;

/** Apply form relief to the material's own tone with the same light and surface normals as standard shading. */
const formRelief = (inp: ShadeSampleInput): number => {
  if (inp.shade.form === 'flat') return 0;
  if ((inp.shade.form === 'bevel' || inp.shade.form === 'cylinder') && !inp.shade.axis) return 0;
  const [lx, ly, lz] = inp.lightVec;
  const [nx, ny, nz] = normalFor(inp.shade, inp.lx, inp.ly, inp.bw, inp.bh, inp.x, inp.y);
  return (lx * nx + ly * ny + lz * (nz - 1)) * 0.3;
};

const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

export interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
  readonly size: Pick<SpriteMask, 'width' | 'height'>;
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
  const lightVec = normalize(ldx * 0.85, ldy * 0.85, 0.72);
  const halfVec = normalize(lightVec[0], lightVec[1], lightVec[2] + 1);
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
  const { at, scale, size } = partSpace;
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
    // Spine coordinates already come from the local SDF. Match direct shape
    // relief and bevel widths against painted bounds, independent of mask padding.
    lx: input.hasSpine ? (input.lx + 0.5) / scale - 0.5 : x,
    ly: input.hasSpine ? (input.ly + 0.5) / scale - 0.5 : y,
    bw: input.hasSpine ? input.bw / scale : size.width,
    bh: input.hasSpine ? input.bh / scale : size.height,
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
  return MATERIAL_SHADERS[model].evaluate(full, formRelief(full));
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
