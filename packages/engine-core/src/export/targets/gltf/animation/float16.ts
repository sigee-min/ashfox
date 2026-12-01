const f32Buf = new ArrayBuffer(4);
const f32View = new Float32Array(f32Buf);
const u32View = new Uint32Array(f32Buf);

const encodeSubnormalFloat16 = (sign: number, mant: number, hExp: number): number => {
  if (hExp < -10) return sign;
  const fullMant = mant | 0x800000;
  const shift = 14 - hExp;
  let halfMant = fullMant >>> shift;
  const remainder = fullMant & ((1 << shift) - 1);
  const halfway = 1 << (shift - 1);
  if (remainder > halfway || (remainder === halfway && (halfMant & 1) !== 0)) {
    halfMant += 1;
  }
  return sign | halfMant;
};

const roundNormalFloat16 = (sign: number, hExp: number, mant: number): number => {
  let exp = hExp;
  let halfMant = mant >>> 13;
  const remainder = mant & 0x1fff;
  if (remainder > 0x1000 || (remainder === 0x1000 && (halfMant & 1) !== 0)) {
    halfMant += 1;
    if (halfMant === 0x400) {
      halfMant = 0;
      exp += 1;
      if (exp >= 31) return sign | 0x7c00;
    }
  }
  return sign | (exp << 10) | halfMant;
};

/** Encodes a numeric scalar as an IEEE 754 binary16 unsigned 16-bit integer. */
export const float32ToFloat16 = (value: number): number => {
  f32View[0] = value === 0 ? 0 : value;
  const bits = u32View[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exp = (bits >>> 23) & 0xff;
  const mant = bits & 0x7fffff;
  if (exp === 0xff) return mant !== 0 ? sign | 0x7e00 : sign | 0x7c00;
  const hExp = exp - 127 + 15;
  if (hExp >= 31) return sign | 0x7c00;
  if (hExp <= 0) return encodeSubnormalFloat16(sign, mant, hExp);
  return roundNormalFloat16(sign, hExp, mant);
};

/** Decodes an IEEE 754 binary16 unsigned 16-bit integer to a JavaScript number. */
export const float16ToFloat32 = (half: number): number => {
  const sign = (half & 0x8000) << 16;
  const exp = (half >>> 10) & 0x1f;
  const mant = half & 0x03ff;
  if (exp === 0) {
    if (mant === 0) {
      u32View[0] = sign;
      return f32View[0]!;
    }
    const val = (mant / 1024) * 2 ** -14;
    return sign !== 0 ? -val : val;
  }
  if (exp === 31) {
    u32View[0] = sign | 0x7f800000 | (mant << 13);
    return f32View[0]!;
  }
  u32View[0] = sign | ((exp - 15 + 127) << 23) | (mant << 13);
  return f32View[0]!;
};
