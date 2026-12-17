import { clamp, clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import { hash2d } from '../../math/noise';
import {
  LIGHTS,
  type LitSpriteShade,
  type SpriteGrain,
  type SpritePatternSpec,
  type SpriteShade,
  type UnlitSpriteShade,
} from '../../project/sprite/contract';
import { modelSurfaceField, surfaceKernels } from '../../textures/surface/surfaceField';
import {
  Vec3,
  ModelKind,
  PatternSampleFn,
  GRADIENT_LIGHT_EDGE,
  GRADIENT_DARK_EDGE,
  PATTERN_LAYER,
  BAYER_4X4,
  MODEL_PROPS,
  BEVEL_SCALE,
  GRAIN_FIELDS,
  PatternSample,
  PreparedPattern,
  PartShadeSpace,
  PreparedShadeLight,
  MaterialShadeInput,
} from './pixel';

// --- Procedural 2D material patterns ---

const wrapCoord = (v: number, size: number, wrap: boolean): number =>
  wrap && (v < 0 || v >= size) ? ((v % size) + size) % size : v;

const gradientProgress = (
  axis: 'x' | 'y' | 'radial',
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  wrap: boolean,
): number => {
  if (wrap && axis !== 'radial') {
    const phase = axis === 'x' ? (lx + 0.5) / bw : (ly + 0.5) / bh;
    return 1 - Math.abs(2 * phase - 1);
  }
  if (axis === 'x') return lx / Math.max(1, bw - 1);
  if (axis === 'y') return ly / Math.max(1, bh - 1);
  return Math.min(
    1,
    Math.hypot(
      (lx - (bw - 1) / 2) / Math.max(1, bw / 2),
      (ly - (bh - 1) / 2) / Math.max(1, bh / 2),
    ),
  );
};

const ditheredGradientTone = (t: number, bayer: number): number => {
  if (t < GRADIENT_LIGHT_EDGE) return 1;
  if (t > GRADIENT_DARK_EDGE) return -1;
  const u = (t - GRADIENT_LIGHT_EDGE) / (GRADIENT_DARK_EDGE - GRADIENT_LIGHT_EDGE);
  return u < 0.5 ? (1 - 2 * u > bayer ? 1 : 0) : 2 * u - 1 > bayer ? -1 : 0;
};

const evalGradient = (
  p: Extract<SpritePatternSpec, { kind: 'gradient' }>,
  x: number,
  y: number,
  t: number,
  baseMaterial: string,
): PatternSample => {
  const bayer = (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16;
  if (p.to_material) {
    if (p.dither) {
      const pick = t > bayer;
      return {
        active: pick,
        material: pick ? p.to_material : baseMaterial,
        toneDelta: 0,
      };
    }
    const blend = clamp01(t);
    return blend <= 0
      ? { active: false, material: baseMaterial, toneDelta: 0 }
      : { active: true, material: p.to_material, toneDelta: 0, blend };
  }
  const toneDelta = p.dither ? ditheredGradientTone(t, bayer) : (0.5 - t) * 1.4;
  return {
    active: Math.abs(toneDelta) > 1e-4,
    material: baseMaterial,
    toneDelta,
  };
};

const stripeField = (p: Extract<SpritePatternSpec, { kind: 'stripe' }>): PatternSampleFn => {
  const field = surfaceKernels.stripes(
    {
      ...PATTERN_LAYER,
      scale: 1,
      phase: (p.offset - p.width / 2) / p.period - 0.5,
    },
    0,
    p.width / p.period,
  );
  return (x, y, base) => {
    const c = p.axis === 'x' ? x : p.axis === 'y' ? y : p.axis === 'diag_pos' ? x + y : x - y;
    const active = field((c + 0.5) / p.period, 0) > 0.5;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active && !p.to_material ? 0.8 : 0,
    };
  };
};

const blotchField = (
  p: Extract<SpritePatternSpec, { kind: 'blotch' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const field = surfaceKernels.fbm(
    { ...PATTERN_LAYER, scale: Math.max(1, Math.round(w / p.scale)) },
    p.seed,
    0,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const active = value < p.density;
    return {
      active,
      material: active ? (p.to_material ?? base) : base,
      toneDelta: active ? (value - 0.5) * 1.4 : 0,
    };
  };
};

const cellField = (
  p: Extract<SpritePatternSpec, { kind: 'voronoi' | 'crack' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const scale = p.kind === 'voronoi' ? p.cells : Math.max(2, Math.round(Math.sqrt(p.count)));
  const width = p.kind === 'voronoi' ? p.edge_width : 1;
  const material = p.kind === 'voronoi' ? p.edge_material : p.crack_material;
  const field = surfaceKernels.cracks(
    { ...PATTERN_LAYER, scale, jitter: p.kind === 'voronoi' ? p.jitter : 0.85 },
    p.seed,
    (width * scale) / w,
  );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const edge = value < 0.5;
    return {
      active: edge || p.kind === 'voronoi',
      material: edge ? (material ?? base) : base,
      isMortar: edge,
      toneDelta: (value - 0.5) * 3,
    };
  };
};

const jointField = (
  p: Extract<SpritePatternSpec, { kind: 'plank' | 'brick' }>,
  w: number,
  h: number,
): PatternSampleFn => {
  const rows = h / p.height;
  const field =
    p.kind === 'plank'
      ? surfaceKernels.planks({ ...PATTERN_LAYER, scale: rows }, p.seed, p.joint / p.height)
      : surfaceKernels.bricks(
          {
            ...PATTERN_LAYER,
            scale: w / p.width,
            rows,
            stagger: p.stagger / p.width,
          },
          p.seed,
          p.mortar / p.height,
        );
  return (x, y, base) => {
    const value = field((x + 0.5) / w, (y + 0.5) / h);
    const isMortar = value < 0.34;
    return {
      active: true,
      material: isMortar ? (p.mortar_material ?? base) : base,
      isMortar,
      toneDelta: (value - 0.5) * 3,
    };
  };
};

const prepareField = (p: SpritePatternSpec, w: number, h: number): PatternSampleFn | undefined => {
  if (p.kind === 'stripe') return stripeField(p);
  if (p.kind === 'blotch') return blotchField(p, w, h);
  if (p.kind === 'voronoi' || p.kind === 'crack') return cellField(p, w, h);
  if (p.kind === 'plank' || p.kind === 'brick') return jointField(p, w, h);
  return undefined;
};

export const preparePattern = (
  spec: SpritePatternSpec,
  w: number,
  h: number,
  wrap: boolean,
): PreparedPattern => ({ spec, w, h, wrap, sample: prepareField(spec, w, h) });

export const evaluatePattern = (
  prepared: PreparedPattern,
  canvasX: number,
  canvasY: number,
  baseMaterial: string,
  lx: number,
  ly: number,
  bw: number,
  bh: number,
): PatternSample => {
  const { spec: pattern, w, h, wrap } = prepared;
  if (pattern.kind === 'solid') return { active: true, material: baseMaterial, toneDelta: 0 };
  const x = wrapCoord(canvasX, w, wrap);
  const y = wrapCoord(canvasY, h, wrap);
  if (pattern.kind === 'gradient') {
    const t = wrap
      ? gradientProgress(pattern.axis, x, y, w, h, true)
      : gradientProgress(pattern.axis, lx, ly, bw, bh, false);
    return evalGradient(pattern, x, y, t, baseMaterial);
  }
  if (pattern.kind !== 'dither') return prepared.sample!(x, y, baseMaterial);
  const hit =
    pattern.mode === 'bayer'
      ? (BAYER_4X4[y & 3]![x & 3]! + 0.5) / 16 < pattern.density
      : hash2d(Math.floor(x / 2), Math.floor(y / 2), pattern.seed) < pattern.density;
  if (!hit) return { active: false, material: baseMaterial, toneDelta: 0 };
  return pattern.to_material
    ? { active: true, material: pattern.to_material, toneDelta: 0 }
    : { active: true, material: baseMaterial, toneDelta: -0.8 };
};

// --- Scale-aware SDF shading and microtexture grain ---

const norm3 = (x: number, y: number, z: number): Vec3 => {
  const len = Math.max(1e-6, Math.hypot(x, y, z));
  return [x / len, y / len, z / len];
};

const domeNormal = (gx: number, gy: number, r: number): Vec3 =>
  norm3(gx * r, gy * r, Math.sqrt(Math.max(0.08, 1 - r * r)));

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

const bevelSlope = (
  depth: number,
  bevelW: number,
  gx: number,
  gy: number,
  axis: LitSpriteShade['axis'],
  cosine: boolean,
): number => {
  const t = clamp01(depth / bevelW);
  let slope = cosine ? Math.cos(t * Math.PI * 0.5) : 1 - t;
  if (axis) {
    const [u, v] = norm3(axis[1][0] - axis[0][0], axis[1][1] - axis[0][1], 0);
    slope *= 1 - 0.4 * Math.abs(u * gx + v * gy);
  }
  return slope;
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
    if (r <= (kind === 'gem' ? 0.32 : 0.28)) return [0, 0, 1];
    const angle = (Math.round((Math.atan2(gy, gx) * 4) / Math.PI) * Math.PI) / 4;
    return norm3(Math.cos(angle), Math.sin(angle), 0.72);
  }
  if (shade.form === 'bevel' || kind === 'emboss' || kind === 'frame') {
    const axis = shade.form === 'bevel' ? shade.axis : undefined;
    return domeNormal(
      gx,
      gy,
      bevelSlope(depth, bevelW, gx, gy, axis, kind === 'emboss') * (BEVEL_SCALE[kind] ?? 1),
    );
  }
  const slope =
    kind === 'metal' && shade.form === 'flat'
      ? (1 - smoothstep01(clamp01(depth / bevelW))) * 0.82
      : r;
  return domeNormal(gx, gy, slope);
};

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

export const prepareShadeLight = (
  shade: SpriteShade,
  partSpace?: PartShadeSpace,
): PreparedShadeLight | null => {
  if (isUnlitFlatShade(shade)) return null;
  const [ldx, ldy] = LIGHTS[shade.light];
  const lightVec = norm3(ldx * 0.85, ldy * 0.85, 0.72);
  return {
    lightVec,
    halfVec: norm3(lightVec[0], lightVec[1], lightVec[2] + 1),
    partSpace,
  };
};

export const evaluateMaterialShade = (input: MaterialShadeInput) => {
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
  return {
    tone,
    specEnergy: clamp01(specRaw * specStrength * shade.specular * 0.5),
    metallic,
  };
};

const resolveGrainField = (grain: SpriteGrain): ((u: number, v: number) => number) => {
  const cached = GRAIN_FIELDS.get(grain);
  if (cached) return cached;
  const field =
    grain.mode === 'directional' && grain.axis === 'diagonal'
      ? (() => {
          const fibers = surfaceKernels.fibers({ ...PATTERN_LAYER, scale: 2 }, grain.seed, 0);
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

export const grainDelta = (grain: SpriteGrain, x: number, y: number): number =>
  grain.mode === 'none' || grain.amount === 0
    ? 0
    : (resolveGrainField(grain)((x + 0.5) / 64, (y + 0.5) / 64) - 0.5) * grain.amount * 0.28;

export const finalTone = (base: number, delta: number): number => clamp(base + delta, 0, 4);
