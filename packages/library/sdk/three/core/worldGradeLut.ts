import { neutralGrade, gradeTint } from '../../spec/grade';
import * as THREE from 'three';
import type { LookRgb8, ResolvedLook } from '../../spec/look';

type WorldGrade = ResolvedLook['grade'];

const LUT_SIZE = 65;
const HDR_LIMIT = 128;
const SHADOW_OFFSET = 1 / 512;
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

function tint([r, g, b]: LookRgb8): THREE.Color {
  const result = new THREE.Color();
  gradeTint({ r, g, b }, result);
  return result;
}
function fillLut(data: Uint16Array, grade: WorldGrade): void {
  const cool = tint(grade.coolRgb),
    warm = tint(grade.warmRgb);
  const inputColor = new THREE.Color(),
    result = new THREE.Color();
  let offset = 0;
  for (const b of LUT_AXIS) {
    for (const g of LUT_AXIS) {
      for (const r of LUT_AXIS) {
        inputColor.setRGB(r, g, b);
        neutralGrade(inputColor, cool, warm, grade.saturation, grade.contrast, result);
        data[offset] = THREE.DataUtils.toHalfFloat(result.r);
        data[offset + 1] = THREE.DataUtils.toHalfFloat(result.g);
        data[offset + 2] = THREE.DataUtils.toHalfFloat(result.b);
        offset += 4;
      }
    }
  }
}

/** Samples the PBR Neutral curve and authored grade on a logarithmic HDR grid. */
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
