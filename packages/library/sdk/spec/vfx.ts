import type { LookQualitySpec } from './look';
import { AMBIENT_SPRITE_SHAPES, type AmbientSpriteShape } from './ambient';
/** VFX blend modes every engine runtime resolves. */
export type VfxRuntimeBlendMode = 'additive' | 'blend';

/**
 * Runtime blend state per VFX blend mode: the single table the render-core preview and generated
 * SDK runtimes read. Texels are straight alpha (`encodeVfxCoverageAlpha`), so each runtime
 * multiplies by alpha exactly once.
 */
export interface VfxRuntimeBlend {
  /** Linear HDR units per unit of authored RGB, before gain, activation intensity and fade. */
  readonly threeRadiance: number;
  readonly three: 'CustomBlending' | 'NormalBlending';
}

export const VFX_RUNTIME_BLEND: Readonly<Record<VfxRuntimeBlendMode, VfxRuntimeBlend>> =
  Object.freeze({
    additive: Object.freeze({
      three: 'CustomBlending',
      threeRadiance: 4,
    } as const),
    blend: Object.freeze({
      three: 'NormalBlending',
      threeRadiance: 1,
    } as const),
  });

/** The same allocation as the world emitter table (eight RGBA32F texels per row). */
export const effectAtlasBytes = (tier: LookQualitySpec) => tier.ambientParticlesMax * 8 * 16;

export const AMBIENT_CELL_SIZE = 16;
const feather = (edge: number) => Math.min(1, Math.max(0, (1 - edge) * 5));
/** Sprite coverage/brightness for a particle shape at pixel centre (u, v) in [-1, 1]. */
const spriteSample = (
  shape: AmbientSpriteShape,
  u: number,
  v: number,
): readonly [number, number] => {
  const r = Math.hypot(u, v);
  if (shape === 'puff') {
    const a = Math.max(0, 1 - r * r);
    return [a, 1];
  }
  if (shape === 'shard') {
    const edge = Math.abs(u) * 1.8 + Math.abs(v);
    return [feather(edge), 0.75 + 0.25 * Math.max(0, -v)];
  }
  if (shape === 'cross_card') {
    return [
      feather(Math.max(Math.min(Math.abs(u), Math.abs(v)) * 3.5, Math.abs(u), Math.abs(v))),
      1,
    ];
  }
  const edge = Math.max(Math.abs(u), Math.abs(v)) / 0.85;
  const lit = u - v < -0.9 ? 1 : u - v > 0.9 ? 0.7 : 0.88;
  return [feather(edge), lit];
};

/** Straight-alpha sprite shared by the exported and world effect atlases. */
export const particleSprite = (shape: AmbientSpriteShape, size: number): Uint8Array => {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = ((x + 0.5) / size) * 2 - 1;
      const v = ((y + 0.5) / size) * 2 - 1;
      const [alpha, light] = spriteSample(shape, u, v);
      const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
      const l = a === 0 ? 0 : Math.round(light * 255);
      const o = (y * size + x) * 4;
      rgba[o] = l;
      rgba[o + 1] = l;
      rgba[o + 2] = l;
      rgba[o + 3] = a;
    }
  }
  return rgba;
};

export function particleAtlas() {
  const bytes = AMBIENT_CELL_SIZE * AMBIENT_CELL_SIZE * 4;
  const rgba = new Uint8Array(bytes * AMBIENT_SPRITE_SHAPES.length);
  AMBIENT_SPRITE_SHAPES.forEach((shape, i) =>
    rgba.set(particleSprite(shape, AMBIENT_CELL_SIZE), bytes * i),
  );
  return rgba;
}

/** RGBA32F texels. The header stores clip timing and the erosion mode, flash flag and edge width.
 * Alpha or linear palette rows precede the gain curve (header row 1.w), then two erosion rows or particle ranges. */
export interface EffectLayer {
  /** Unscaled outer radius in metres and maximum screen displacement in pixels. */
  readonly wave?: readonly [number, number];
  readonly count: number;
  readonly width: number;
  readonly pixels: readonly number[];
  readonly min?: readonly number[];
  readonly max?: readonly number[];
}

function validateWave(wave: EffectLayer['wave'], count: number) {
  if (
    wave !== undefined &&
    (!Array.isArray(wave) ||
      wave.length !== 2 ||
      count !== 0 ||
      !wave.every(
        (n) => Number.isFinite(n) && Number.isFinite(Math.fround(n)) && Math.fround(n) > 0,
      ) ||
      wave[1] > 8)
  )
    throw new Error('Invalid shock wave');
}
export function validateEffectLayer({ pixels: p, width, count, wave }: EffectLayer) {
  validateWave(wave, count);
  const first = 2 + p[2]!;
  const end = first + p[7]!;
  if (
    !Number.isInteger(width) ||
    width < 1 ||
    p.length % (4 * width) !== 0 ||
    !Number.isInteger(count) ||
    count < 0 ||
    !Number.isInteger(first) ||
    first < 2 ||
    !Number.isInteger(end) ||
    end <= first ||
    !Number.isInteger(p[4]) ||
    p[4]! < 0 ||
    p[4]! > 4 ||
    (p[5] !== 0 && p[5] !== 1) ||
    (count > 0 && (p[4] !== 0 || !(p[6] === 0 || (p[6] === -1 && p[5] === 0)))) ||
    (p[4] !== 0 && (p[6]! < 0.02 || p[6]! > 0.4)) ||
    end + (p[4] ? 2 : 2 * count) > p.length / 4 ||
    p.some((x) => !Number.isFinite(x) || !Number.isFinite(Math.fround(x)))
  )
    throw new Error('Invalid effect packet');
  if (count === 0 ? !(p[0]! >= 0 && p[0]! < p[1]! && p[3] === 0) : first === 2 || p[3]! <= 0)
    throw new Error('Invalid effect lifetime or capacity');
  let last = -1;
  for (let i = first; i < end; i++) {
    const t = Math.fround(p[i * 4]!);
    if (t < 0 || t > 1 || t <= last || p[i * 4 + 1]! < 0)
      throw new Error('Invalid effect emission');
    last = t;
  }
  for (let i = end; i < end + 2 * count; i += 2) {
    validateRun(p, i, end + 2 * count);
    if (!(Math.fround(p[4 * i + 3]!) < Math.fround(p[4 * i + 4]!)))
      throw new Error('Invalid effect lifetime');
  }
}

function validateRun(p: readonly number[], row: number, base: number) {
  const offset = row * 4;
  const start = p[offset]!,
    scale = p[offset + 1]!,
    stop = p[offset + 2]!,
    end = p[offset + 6]!;
  if (
    ![start, scale, stop, end].every(Number.isInteger) ||
    start < base ||
    scale <= start ||
    stop <= scale ||
    stop > p.length / 4
  )
    throw new Error('Invalid effect tracks');
  if (p[6] !== -1) return;
  if (end <= stop || end > p.length / 4 || (end - stop) % 2 !== 0)
    throw new Error('Invalid fragment track');
  let last = -Infinity;
  for (let i = stop * 4; i < end * 4; i += 8) {
    const time = Math.fround(p[i + 4]!);
    if (time <= last || Math.abs(Math.hypot(p[i]!, p[i + 1]!, p[i + 2]!, p[i + 3]!) - 1) > 1e-4)
      throw new Error('Invalid fragment rotation');
    last = time;
  }
}
