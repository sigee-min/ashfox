import * as THREE from 'three';
import type { LookRgb8, ResolvedLook } from '../../spec/look';

type WorldGrade = ResolvedLook['grade'];

const LUT_SIZE = 65;
const HDR_LIMIT = 128;
const SHADOW_OFFSET = 1 / 16;
const LOG_MIN = Math.log2(SHADOW_OFFSET);
const LOG_SPAN = Math.log2(HDR_LIMIT + SHADOW_OFFSET) - LOG_MIN;
const UV_SCALE = (LUT_SIZE - 1) / (LUT_SIZE * LOG_SPAN);
const LUT_AXIS = Float64Array.from(
  { length: LUT_SIZE },
  (_, index) => 2 ** (LOG_MIN + (LOG_SPAN * index) / (LUT_SIZE - 1)) - SHADOW_OFFSET,
);

export const WORLD_GRADE_LUT_DEFINES = {
  ASHFOX_GRADE_SHADOW_OFFSET: SHADOW_OFFSET,
  ASHFOX_GRADE_UV_SCALE: UV_SCALE,
  ASHFOX_GRADE_UV_OFFSET: 0.5 / LUT_SIZE - LOG_MIN * UV_SCALE,
  ASHFOX_GRADE_HDR_LIMIT: HDR_LIMIT.toFixed(1),
} as const;

const WHITE: LookRgb8 = [255, 255, 255];
const NEUTRAL_GRADE: WorldGrade = {
  coolRgb: WHITE,
  warmRgb: WHITE,
  saturation: 1,
  contrast: 1,
};

interface GradeFactors {
  readonly cool: THREE.Color;
  readonly warm: THREE.Color;
  readonly colorWeight: number;
  readonly lumaWeight: number;
  readonly pivot: number;
}

function luma(r: number, g: number, b: number): number {
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

function tint([r, g, b]: LookRgb8): THREE.Color {
  const color = new THREE.Color().setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
  return color
    .multiplyScalar(0.35 / Math.max(luma(color.r, color.g, color.b), 0.001))
    .addScalar(0.65);
}

function rrtAndOdtFit(color: number): number {
  const numerator = color * (color + 0.0245786) - 0.000090537;
  const denominator = color * (0.983729 * color + 0.432951) + 0.238081;
  return numerator / denominator;
}

function gradeTexel(
  r: number,
  g: number,
  b: number,
  factors: GradeFactors,
  out: Uint16Array,
  offset: number,
): void {
  // The ACES Filmic input matrix, RRT/ODT fit, then output matrix and display-range clamp.
  const x = rrtAndOdtFit(0.59719 * r + 0.35458 * g + 0.04823 * b);
  const y = rrtAndOdtFit(0.076 * r + 0.90834 * g + 0.01566 * b);
  const z = rrtAndOdtFit(0.0284 * r + 0.13383 * g + 0.83777 * b);
  const acesR = THREE.MathUtils.clamp(1.60475 * x - 0.53108 * y - 0.07367 * z, 0, 1);
  const acesG = THREE.MathUtils.clamp(-0.10208 * x + 1.10813 * y - 0.00605 * z, 0, 1);
  const acesB = THREE.MathUtils.clamp(-0.00327 * x - 0.07276 * y + 1.07602 * z, 0, 1);

  const { cool, warm, colorWeight, lumaWeight, pivot } = factors;
  const blend = luma(acesR, acesG, acesB);
  const tintedR = acesR * THREE.MathUtils.lerp(cool.r, warm.r, blend);
  const tintedG = acesG * THREE.MathUtils.lerp(cool.g, warm.g, blend);
  const tintedB = acesB * THREE.MathUtils.lerp(cool.b, warm.b, blend);
  const gray = luma(tintedR, tintedG, tintedB) * lumaWeight + pivot;
  out[offset] = THREE.DataUtils.toHalfFloat(tintedR * colorWeight + gray);
  out[offset + 1] = THREE.DataUtils.toHalfFloat(tintedG * colorWeight + gray);
  out[offset + 2] = THREE.DataUtils.toHalfFloat(tintedB * colorWeight + gray);
}

function fillLut(data: Uint16Array, grade: WorldGrade): void {
  const factors = {
    cool: tint(grade.coolRgb),
    warm: tint(grade.warmRgb),
    colorWeight: grade.saturation * grade.contrast,
    lumaWeight: (1 - grade.saturation) * grade.contrast,
    pivot: 0.18 * (1 - grade.contrast),
  };
  let offset = 0;
  for (const b of LUT_AXIS) {
    for (const g of LUT_AXIS) {
      for (const r of LUT_AXIS) {
        gradeTexel(r, g, b, factors, data, offset);
        offset += 4;
      }
    }
  }
}

/** Samples the filmic curve and authored grade on a logarithmic HDR grid. */
export class WorldGradeLut {
  private storage: { texture: THREE.Data3DTexture; data: Uint16Array } | undefined;
  private grade: WorldGrade | undefined;

  resolve(grade = NEUTRAL_GRADE): THREE.Data3DTexture {
    const { texture, data } = (this.storage ??= this.createTexture());
    if (this.grade !== grade) {
      fillLut(data, grade);
      this.grade = grade;
      texture.needsUpdate = true;
    }
    return texture;
  }

  dispose(): void {
    this.storage?.texture.dispose();
    this.storage = undefined;
    this.grade = undefined;
  }

  private createTexture() {
    const data = new Uint16Array(4 * LUT_SIZE ** 3);
    const texture = new THREE.Data3DTexture(data, LUT_SIZE, LUT_SIZE, LUT_SIZE);
    texture.name = 'AshfoxWorldGradeLut';
    texture.type = THREE.HalfFloatType;
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    return { texture, data };
  }
}
