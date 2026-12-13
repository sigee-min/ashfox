'use strict';

const NUMERIC_DESIGN_BUILTINS = Object.freeze(new Set(['abs', 'min', 'max', 'clamp']));

const gcdBigInt = (a, b) => {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
};

const makeDesignNumber = (numerator, denominator, unit, rawUnit = '') => {
  if (denominator === 0n) return null;
  let num = numerator;
  let den = denominator;
  let normUnit = unit;
  if (unit === 'millisecond') {
    den *= 1000n;
    normUnit = 'second';
  } else if (unit === 'hertz' && rawUnit === 'khz') {
    num *= 1000n;
  } else if (unit === 'cent') {
    den *= 100n;
    normUnit = 'semitone';
  } else if (unit === 'ratio' && rawUnit === '%') {
    den *= 100n;
  }
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const d = gcdBigInt(num, den);
  return { kind: 'number', numerator: num / d, denominator: den / d, unit: normUnit };
};

const isNumVal = (val) => val !== undefined && val.kind === 'number';

const isVec3OfUnit = (val, unit) =>
  val !== undefined &&
  val.kind === 'tuple' &&
  val.items.length === 3 &&
  val.items.every((item) => item.kind === 'number' && item.unit === unit);

const compareDesignNums = (a, b) => {
  const diff = a.numerator * b.denominator - b.numerator * a.denominator;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
};

const evalMinMax = (kind, nums) => {
  let picked = nums[0];
  for (let i = 1; i < nums.length; i += 1) {
    const cmp = compareDesignNums(nums[i], picked);
    if (kind === 'min' ? cmp < 0 : cmp > 0) picked = nums[i];
  }
  return picked;
};

const evalNumericBuiltin = (callee, args) => {
  const validCount =
    callee === 'abs'
      ? args.length === 1
      : callee === 'clamp'
        ? args.length === 3
        : args.length >= 1;
  if (!validCount || !args.every(isNumVal)) return null;
  const unit = args[0].unit;
  if (args.some((item) => item.unit !== unit)) return null;
  if (callee === 'abs') {
    const first = args[0];
    return makeDesignNumber(
      first.numerator < 0n ? -first.numerator : first.numerator,
      first.denominator,
      unit,
    );
  }
  if (callee === 'clamp') {
    const [target, lo, hi] = args;
    return compareDesignNums(target, lo) < 0 ? lo : compareDesignNums(target, hi) > 0 ? hi : target;
  }
  return evalMinMax(callee, args);
};

const evalVecBuiltin = (arity, args) => {
  if (args.length !== arity || !args.every(isNumVal)) return null;
  const unit = args[0].unit;
  if (unit === 'plain' || args.some((item) => item.unit !== unit)) return null;
  return { kind: 'tuple', items: args };
};

const evalTexelsBuiltin = (args) => {
  const [point, ppu] = args;
  if (args.length !== 2 || !isNumVal(point) || !isNumVal(ppu)) return null;
  if (point.unit !== 'unit' || point.numerator < 0n) return null;
  if (ppu.unit !== 'plain' || ppu.denominator !== 1n || ppu.numerator <= 0n) return null;
  const res = makeDesignNumber(point.numerator * ppu.numerator, point.denominator, 'texel');
  return res && res.denominator === 1n ? res : null;
};

const evalMirrorBuiltin = (axis, args) => {
  const [point, plane] = args;
  if (
    args.length !== 2 ||
    !isVec3OfUnit(point, 'unit') ||
    !isNumVal(plane) ||
    plane.unit !== 'unit'
  ) {
    return null;
  }
  const items = point.items.map((p, i) =>
    i === axis
      ? makeDesignNumber(
          2n * plane.numerator * p.denominator - p.numerator * plane.denominator,
          plane.denominator * p.denominator,
          'unit',
        )
      : p,
  );
  return items.some((x) => x === null) ? null : { kind: 'tuple', items };
};

const evalBoxOriginBuiltin = (args) => {
  const [point, size, align] = args;
  if (
    args.length !== 3 ||
    !isVec3OfUnit(point, 'unit') ||
    !isVec3OfUnit(size, 'unit') ||
    !isVec3OfUnit(align, 'ratio')
  ) {
    return null;
  }
  const items = [];
  for (let i = 0; i < 3; i += 1) {
    const p = point.items[i];
    const s = size.items[i];
    const a = align.items[i];
    if (s.numerator <= 0n || a.numerator < 0n || a.numerator > a.denominator) return null;
    const coord = makeDesignNumber(
      p.numerator * s.denominator * a.denominator - s.numerator * a.numerator * p.denominator,
      p.denominator * s.denominator * a.denominator,
      'unit',
    );
    if (!coord) return null;
    items.push(coord);
  }
  return { kind: 'tuple', items };
};

const BUILTIN_HANDLERS = Object.freeze({
  abs: (args) => evalNumericBuiltin('abs', args),
  min: (args) => evalNumericBuiltin('min', args),
  max: (args) => evalNumericBuiltin('max', args),
  clamp: (args) => evalNumericBuiltin('clamp', args),
  vec2: (args) => evalVecBuiltin(2, args),
  vec3: (args) => evalVecBuiltin(3, args),
  texels: evalTexelsBuiltin,
  mirror_x: (args) => evalMirrorBuiltin(0, args),
  mirror_y: (args) => evalMirrorBuiltin(1, args),
  mirror_z: (args) => evalMirrorBuiltin(2, args),
  box_origin: evalBoxOriginBuiltin,
});

/** Evaluates supported Ashfox built-in calls inside design fields and check expressions. */
const evalDesignBuiltinCall = (callee, args) => {
  const handler = Object.prototype.hasOwnProperty.call(BUILTIN_HANDLERS, callee)
    ? BUILTIN_HANDLERS[callee]
    : undefined;
  return handler ? handler(args) : null;
};

/** Evaluates vector axis member access (.x, .y, .z) inside design expressions. */
const evalDesignMember = (obj, member) => {
  if (!obj || obj.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < obj.items.length ? (obj.items[idx] ?? null) : null;
};

module.exports = {
  NUMERIC_DESIGN_BUILTINS,
  evalDesignBuiltinCall,
  evalDesignMember,
  makeDesignNumber,
  compareDesignNums,
};
