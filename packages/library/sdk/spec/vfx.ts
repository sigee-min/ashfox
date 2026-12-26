import { AMBIENT_SPRITE_SHAPES, type AmbientSpriteShape } from './ambient';
/** VFX blend modes every engine runtime resolves. */
export type VfxRuntimeBlendMode = 'additive' | 'blend';

/**
 * Runtime blend state per VFX blend mode: the single table the render-core preview and generated
 * SDK runtimes read. Texels are straight alpha (`encodeVfxCoverageAlpha`), so each runtime
 * multiplies by alpha exactly once.
 */
export interface VfxRuntimeBlend {
  readonly three: 'AdditiveBlending' | 'NormalBlending';
}

export const VFX_RUNTIME_BLEND: Readonly<Record<VfxRuntimeBlendMode, VfxRuntimeBlend>> =
  Object.freeze({
    additive: Object.freeze({
      three: 'AdditiveBlending',
    } as const),
    blend: Object.freeze({
      three: 'NormalBlending',
    } as const),
  });

export const SPRITE_SIZE = 16;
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
export const particleSprite = (shape: AmbientSpriteShape): Uint8Array => {
  const rgba = new Uint8Array(SPRITE_SIZE * SPRITE_SIZE * 4);
  for (let y = 0; y < SPRITE_SIZE; y += 1) {
    for (let x = 0; x < SPRITE_SIZE; x += 1) {
      const u = ((x + 0.5) / SPRITE_SIZE) * 2 - 1;
      const v = ((y + 0.5) / SPRITE_SIZE) * 2 - 1;
      const [alpha, light] = spriteSample(shape, u, v);
      const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255);
      const l = a === 0 ? 0 : Math.round(light * 255);
      const o = (y * SPRITE_SIZE + x) * 4;
      rgba[o] = l;
      rgba[o + 1] = l;
      rgba[o + 2] = l;
      rgba[o + 3] = a;
    }
  }
  return rgba;
};

export function particleAtlas() {
  const bytes = SPRITE_SIZE * SPRITE_SIZE * 4;
  const rgba = new Uint8Array(bytes * AMBIENT_SPRITE_SHAPES.length);
  AMBIENT_SPRITE_SHAPES.forEach((shape, i) => rgba.set(particleSprite(shape), bytes * i));
  return rgba;
}

/** RGBA32F texels. The header stores clip timing and the erosion mode, flash flag and edge width.
 * Alpha or linear palette rows precede the gain curve (header row 1.w), then two erosion rows or particle ranges. */
export interface EffectLayer {
  readonly count: number;
  readonly width: number;
  readonly pixels: readonly number[];
  readonly min?: readonly number[];
  readonly max?: readonly number[];
}

export function validateEffectLayer({ pixels: p, width, count }: EffectLayer) {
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
    (count > 0 && (p[4] !== 0 || p[5] !== 0)) ||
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
    if (!(Math.fround(p[4 * i + 3]!) < Math.fround(p[4 * i + 4]!)))
      throw new Error('Invalid effect lifetime');
  }
}
