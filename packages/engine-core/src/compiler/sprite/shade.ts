import { clamp, clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import {
  LIGHTS,
  type LitSpriteShade,
  type SpriteGrain,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import { modelSurfaceField, surfaceKernels } from '../../textures/surface/surfaceField';

type ShadeModel = NonNullable<LitSpriteShade['model']>;
type ModelKind = 'dome' | 'metal' | 'gem' | 'emboss' | 'frame';
type Vec3 = readonly [number, number, number];

interface ShadeResult {
  readonly tone: number;
  readonly specEnergy: number;
  readonly metallic: number;
}

export interface PartShadeSpace {
  readonly at: readonly [number, number];
  readonly scale: number;
}

export interface PreparedShadeLight {
  readonly partSpace: PartShadeSpace | undefined;
  readonly lightVec: Vec3;
  readonly halfVec: Vec3;
}

interface MaterialShadeInput {
  readonly shade: SpriteShade;
  readonly x: number;
  readonly y: number;
  readonly sdfDist: number;
  readonly gradX: number;
  readonly gradY: number;
  readonly halfThickness?: number;
  readonly spinePerp: number;
  readonly hasSpine: boolean;
  readonly preparedLight?: PreparedShadeLight | null;
}

// [kind, specPower, specStrength, metallic, fresnel]
const MODEL_PROPS: Readonly<
  Record<ShadeModel, readonly [ModelKind, number, number, number, number]>
> = {
  standard: ['dome', 20, 0.14, 0, 0],
  metal: ['metal', 28, 0.34, 0.85, 0],
  blade: ['metal', 32, 0.36, 0.9, 0],
  glass: ['dome', 40, 0.28, 0, 0.34],
  gem: ['gem', 48, 0.32, 0, 0.24],
  crystal: ['gem', 48, 0.32, 0, 0.24],
  emboss: ['emboss', 22, 0.2, 0.25, 0],
  gold: ['emboss', 26, 0.34, 0.88, 0],
  ui_9slice: ['frame', 20, 0.16, 0, 0],
};

const norm3 = (x: number, y: number, z: number): Vec3 => {
  const len = Math.max(1e-6, Math.hypot(x, y, z));
  return [x / len, y / len, z / len];
};

const domeNormal = (gx: number, gy: number, r: number): Vec3 =>
  norm3(gx * r, gy * r, Math.sqrt(Math.max(0.08, 1 - r * r)));

/** Estimates medial-axis half-thickness from a rasterized SDF region, invariant to scale. */
export const regionHalfThickness = (
  sdf: Float32Array,
  w: number,
  h: number,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
): number => {
  let peak = 0;
  let bx = x0;
  let by = y0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const d = -sdf[y * w + x]!;
      if (d > peak) [peak, bx, by] = [d, x, y];
    }
  }
  if (peak <= 0) return 1;
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? -sdf[y * w + x]! : 0);
  const best = Math.max(at(bx - 1, by), at(bx + 1, by), at(bx, by - 1), at(bx, by + 1));
  return Math.max(1, (peak + best + 1) * 0.5);
};

const bladeRidge = (
  input: MaterialShadeInput,
  shade: LitSpriteShade,
  partSpace: PartShadeSpace | undefined,
  bevelW: number,
): readonly [Vec3, number] => {
  const { axis } = shade;
  const [ax, ay] = axis ? [axis[1][0] - axis[0][0], axis[1][1] - axis[0][1]] : [1, -1];
  const len = Math.max(1e-5, Math.hypot(ax, ay));
  const [px, py] = [-ay / len, ax / len];
  const x = partSpace ? (input.x + 0.5 - partSpace.at[0]) / partSpace.scale - 0.5 : input.x;
  const y = partSpace ? (input.y + 0.5 - partSpace.at[1]) / partSpace.scale - 0.5 : input.y;
  const perp = input.hasSpine
    ? input.spinePerp
    : (x + 0.5 - axis![0][0]) * px + (y + 0.5 - axis![0][1]) * py;
  const ridgeW = Math.max(0.5, bevelW * 0.3);
  const side = clamp(perp / ridgeW, -1, 1);
  return [
    norm3(px * side * 0.76, py * side * 0.76, 0.65),
    Math.exp(-((perp / ridgeW) ** 2)) * 0.48,
  ];
};

const bevelNormal = (
  depth: number,
  bevelW: number,
  gx: number,
  gy: number,
  axis: LitSpriteShade['axis'],
  cosine: boolean,
  scale: number,
): Vec3 => {
  const t = clamp01(depth / bevelW);
  let slope = cosine ? Math.cos(t * Math.PI * 0.5) : 1 - t;
  if (axis) {
    const [u, v] = norm3(axis[1][0] - axis[0][0], axis[1][1] - axis[0][1], 0);
    slope *= 1 - 0.4 * Math.abs(u * gx + v * gy);
  }
  return domeNormal(gx, gy, slope * scale);
};

const BEVEL_SCALE: Partial<Record<ModelKind, number>> = { emboss: 0.85, frame: 0.82 };

const facetNormal = (gx: number, gy: number, r: number, cutoff: number): Vec3 => {
  if (r <= cutoff) return [0, 0, 1];
  const angle = (Math.round((Math.atan2(gy, gx) * 4) / Math.PI) * Math.PI) / 4;
  return norm3(Math.cos(angle), Math.sin(angle), 0.72);
};

const profileNormal = (
  shade: LitSpriteShade,
  kind: ModelKind,
  depth: number,
  bevelW: number,
  r: number,
  gx: number,
  gy: number,
): Vec3 => {
  if (shade.form === 'facet' || (kind === 'gem' && shade.form !== 'bevel')) {
    return facetNormal(gx, gy, r, kind === 'gem' ? 0.32 : 0.28);
  }
  if (shade.form === 'bevel' || kind === 'emboss' || kind === 'frame') {
    const axis = shade.form === 'bevel' ? shade.axis : undefined;
    return bevelNormal(depth, bevelW, gx, gy, axis, kind === 'emboss', BEVEL_SCALE[kind] ?? 1);
  }
  const slope =
    kind === 'metal' && shade.form === 'flat'
      ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82
      : r;
  return domeNormal(gx, gy, slope);
};

// Single scale-aware shape normal evaluation for all forms and models.
const evaluateShape = (
  input: MaterialShadeInput,
  shade: LitSpriteShade,
  kind: ModelKind,
  partSpace: PartShadeSpace | undefined,
): readonly [Vec3, number, number] | null => {
  const scale = partSpace?.scale ?? 1;
  const depth = Math.max(0, -input.sdfDist / scale);
  const bevelW = shade.bevel_width ?? (shade.form === 'bevel' && shade.model === undefined ? 3 : 4);
  if (kind === 'frame' && depth >= bevelW) return null;
  const groove = kind === 'frame' ? -Math.exp(-(((depth / bevelW - 0.82) / 0.14) ** 2)) * 0.5 : 0;
  const halfT = (input.halfThickness ?? Math.max(4, -input.sdfDist)) / scale;
  const r = kind === 'frame' ? 1 - depth / bevelW : clamp01(1 - depth / Math.max(1, halfT));
  const { gradX: gx, gradY: gy } = input;
  if (shade.form === 'cylinder' && shade.axis) {
    const [a, b] = shade.axis;
    const [u, v] = norm3(a[1] - b[1], b[0] - a[0], 0);
    const rad = (u * gx + v * gy) * r;
    return [norm3(u * rad, v * rad, Math.sqrt(Math.max(0.08, 1 - rad * rad))), groove, 0];
  }
  if (kind === 'metal' && (input.hasSpine || shade.axis)) {
    const [n, ridge] = bladeRidge(input, shade, partSpace, bevelW);
    return [n, 0, ridge];
  }
  return [profileNormal(shade, kind, depth, bevelW, r, gx, gy), groove, 0];
};

const isUnlitFlatShade = (shade: SpriteShade): shade is UnlitSpriteShade =>
  shade.form === 'flat' && (shade.model === undefined || shade.model === 'standard');

export const shadeNeedsSdfGradient = (shade: SpriteShade): boolean => !isUnlitFlatShade(shade);

/** Prepare the layer's normalized light vectors and optional mask-local shading frame. */
export const prepareShadeLight = (
  shade: SpriteShade,
  partSpace?: PartShadeSpace,
): PreparedShadeLight | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lightVec = norm3(ldx * 0.85, ldy * 0.85, 0.72);
  return { lightVec, halfVec: norm3(lightVec[0], lightVec[1], lightVec[2] + 1), partSpace };
};

/** Single scale-aware shape evaluation and single lighting evaluation for any sprite shade. */
export const evaluateMaterialShade = (input: MaterialShadeInput): ShadeResult => {
  const { shade } = input;
  if (isUnlitFlatShade(shade)) return { tone: 2, specEnergy: 0, metallic: 0 };
  const { lightVec, halfVec, partSpace } = input.preparedLight ?? prepareShadeLight(shade)!;
  const [kind, specPower, specStrength, metallic, fresnelWeight] =
    MODEL_PROPS[shade.model ?? 'standard'];
  const shape = evaluateShape(input, shade, kind, partSpace);
  if (!shape) return { tone: 2, specEnergy: 0, metallic: 0 };
  const [[nx, ny, nz], extraTone, ridgeCatch] = shape;
  const ndotl = nx * lightVec[0] + ny * lightVec[1] + nz * lightVec[2];
  const fresnel = fresnelWeight > 0 ? Math.pow(1 - nz, 1.8) * fresnelWeight : 0;
  const tone =
    shade.contrast === 0
      ? 2
      : clamp(
          2 +
            (ndotl - lightVec[2]) * shade.contrast * 1.4 +
            (extraTone * 0.45 + fresnel * 0.4) * shade.contrast,
          0,
          4,
        );
  if (shade.specular <= 0 || ndotl <= 0) return { tone, specEnergy: 0, metallic };
  const ndoth = Math.max(0, nx * halfVec[0] + ny * halfVec[1] + nz * halfVec[2]);
  const specRaw = Math.max(Math.pow(ndoth, specPower), ridgeCatch * ndotl) + fresnel * ndotl * 0.35;
  return { tone, specEnergy: clamp01(specRaw * specStrength * shade.specular * 0.5), metallic };
};

const GRAIN_LAYER = { octaves: 3, phase: 0, pattern: 'vertical', joint_depth: 0.5 } as const;
const GRAIN_FIELDS = new WeakMap<SpriteGrain, (u: number, v: number) => number>();

const resolveGrainField = (grain: SpriteGrain): ((u: number, v: number) => number) => {
  const cached = GRAIN_FIELDS.get(grain);
  if (cached) return cached;
  const field =
    grain.mode === 'directional' && grain.axis === 'diagonal'
      ? (() => {
          const fibers = surfaceKernels.fibers({ ...GRAIN_LAYER, scale: 2 }, grain.seed, 0);
          return (u: number, v: number) => fibers((u + v) * 0.5, (u - v) * 0.5);
        })()
      : modelSurfaceField(
          grain.mode === 'soft'
            ? 'soft'
            : grain.mode === 'directional'
              ? grain.axis === 'horizontal'
                ? 'brushed'
                : 'fur'
              : 'clustered',
          grain.seed,
        );
  GRAIN_FIELDS.set(grain, field);
  return field;
};

/** Continuous, subtle, periodic seeded microtexture reusing the shared surfaceField kernels. */
export const grainDelta = (grain: SpriteGrain, x: number, y: number): number =>
  grain.mode === 'none' || grain.amount === 0
    ? 0
    : (resolveGrainField(grain)((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * grain.amount * 0.28;

export const finalTone = (base: number, delta: number): number => clamp(base + delta, 0, 4);
