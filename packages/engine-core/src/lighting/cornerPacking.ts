import {
  WORLD_LIGHT_BAKE,
  type WorldLightBakeSpec,
} from '../../../../packages/library/sdk/spec/worldManifest';

// The cached sample reserves five bits each for the tint triple and block light.
const FIELD_BITS = 5;
const FIELD_SIZE = 1 << FIELD_BITS;

const positiveInteger = (value: number): boolean => Number.isInteger(value) && value > 0;

const packingBounds = (spec: WorldLightBakeSpec) => {
  const { tintLevels, tintStep, blockLightLevels, blockLightSubdivisions } = spec;
  const tintTop = tintLevels - 1;
  const blockTop = blockLightLevels * blockLightSubdivisions;
  if (
    ![tintLevels, blockLightLevels, blockLightSubdivisions].every(positiveInteger) ||
    !Number.isFinite(tintStep) ||
    tintStep <= 0
  ) {
    throw new RangeError(
      'WORLD_LIGHT_BAKE requires positive integer counts and a finite positive tint step',
    );
  }
  if (tintLevels ** 3 > FIELD_SIZE || blockTop >= FIELD_SIZE) {
    throw new RangeError('WORLD_LIGHT_BAKE exceeds corner sample capacity');
  }
  // Two biased slopes per channel. Reserve the sign bit for non-affine faces.
  const tintBits = Math.ceil(Math.log2(2 * tintTop + 1));
  const blockBits = Math.ceil(Math.log2(2 * blockTop + 1));
  if (2 * (3 * tintBits + blockBits) > 31) {
    throw new RangeError('WORLD_LIGHT_BAKE exceeds signed merge key capacity');
  }
  return { tintTop, blockTop, tintBits, blockBits };
};

const buildRgbaTable = (radix: number, blockTop: number): Uint32Array => {
  const rgba = new Uint32Array(FIELD_SIZE * FIELD_SIZE);
  for (let block = 0; block <= blockTop; block += 1) {
    for (let rgb = 0; rgb < radix ** 3; rgb += 1) {
      const r = Math.floor(rgb / (radix * radix));
      const g = Math.floor(rgb / radix) % radix;
      const b = rgb % radix;
      rgba[(block << FIELD_BITS) | rgb] = r | (g << 8) | (b << 16) | (block << 24);
    }
  }
  return rgba;
};

export const createCornerPacking = (spec: WorldLightBakeSpec) => {
  const { tintTop, blockTop, tintBits, blockBits } = packingBounds(spec);
  const radix = spec.tintLevels;
  const encode = (r: number, g: number, b: number, block: number): number =>
    ((r * radix + g) * radix + b) | (block << FIELD_BITS);

  const rgba = buildRgbaTable(radix, blockTop);
  const slopes = (w00: number, w10: number, w11: number, w01: number, slot: number): number => {
    let key = 0;
    for (let shift = 0; shift <= 24; shift += 8) {
      const a = (w00 >>> shift) & 255;
      const b = (w10 >>> shift) & 255;
      const c = (w11 >>> shift) & 255;
      const d = (w01 >>> shift) & 255;
      if (a + c !== b + d) return -(slot + 1);
      const bias = shift === 24 ? blockTop : tintTop;
      const bits = shift === 24 ? blockBits : tintBits;
      key = (key << (2 * bits)) | ((b - a + bias) << bits) | (d - a + bias);
    }
    return key;
  };
  const flat = slopes(0, 0, 0, 0, 0);
  const mergeKey = (a: number, b: number, c: number, d: number, slot: number): number =>
    a === b && a === c && a === d ? flat : slopes(a, b, c, d, slot);
  return {
    tintTop,
    encode,
    decode: (sample: number): number => rgba[sample]!,
    mergeKey,
  } as const;
};

export const cornerPacking = createCornerPacking(WORLD_LIGHT_BAKE);
