'use strict';

const NUMERIC_DESIGN_BUILTINS = Object.freeze(new Set(['abs', 'min', 'max', 'clamp']));

const multiply = (a, b) => a * b;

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

const makeDesignNumber = (numerator, denominator, unit, rawUnit = '', product = multiply) => {
  if (denominator === 0n) return null;
  let num = numerator;
  let den = denominator;
  let normUnit = unit;
  if (unit === 'millisecond') {
    den = product(den, 1000n);
    normUnit = 'second';
  } else if (unit === 'hertz' && rawUnit === 'khz') {
    num = product(num, 1000n);
  } else if (unit === 'cent') {
    den = product(den, 100n);
    normUnit = 'semitone';
  } else if (unit === 'ratio' && rawUnit === '%') {
    den = product(den, 100n);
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

const compareDesignNums = (a, b, product = multiply) => {
  const left = product(a.numerator, b.denominator);
  const right = product(b.numerator, a.denominator);
  return left < right ? -1 : left > right ? 1 : 0;
};

const evalMinMax = (kind, nums, product) => {
  let picked = nums[0];
  for (let i = 1; i < nums.length; i += 1) {
    const cmp = compareDesignNums(nums[i], picked, product);
    if (kind === 'min' ? cmp < 0 : cmp > 0) picked = nums[i];
  }
  return picked;
};

const evalNumericBuiltin = (callee, args, product) => {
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
    return compareDesignNums(target, lo, product) < 0
      ? lo
      : compareDesignNums(target, hi, product) > 0
        ? hi
        : target;
  }
  return evalMinMax(callee, args, product);
};

const evalVecBuiltin = (arity, args) => {
  if (args.length !== arity || !args.every(isNumVal)) return null;
  const unit = args[0].unit;
  if (unit === 'plain' || args.some((item) => item.unit !== unit)) return null;
  return { kind: 'tuple', items: args };
};

const evalTexelsBuiltin = (args, product) => {
  const [point, ppu] = args;
  if (args.length !== 2 || !isNumVal(point) || !isNumVal(ppu)) return null;
  if (point.unit !== 'unit' || point.numerator < 0n) return null;
  if (ppu.unit !== 'plain' || ppu.denominator !== 1n || ppu.numerator <= 0n) return null;
  const res = makeDesignNumber(product(point.numerator, ppu.numerator), point.denominator, 'texel');
  return res && res.denominator === 1n ? res : null;
};

const evalMirrorBuiltin = (axis, args, product) => {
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
          product(product(2n, plane.numerator), p.denominator) -
            product(p.numerator, plane.denominator),
          product(plane.denominator, p.denominator),
          'unit',
        )
      : p,
  );
  return items.some((x) => x === null) ? null : { kind: 'tuple', items };
};

const evalBoxOriginBuiltin = (args, product) => {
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
      product(product(p.numerator, s.denominator), a.denominator) -
        product(product(s.numerator, a.numerator), p.denominator),
      product(product(p.denominator, s.denominator), a.denominator),
      'unit',
    );
    if (!coord) return null;
    items.push(coord);
  }
  return { kind: 'tuple', items };
};

const BUILTIN_HANDLERS = Object.freeze({
  abs: (args, product) => evalNumericBuiltin('abs', args, product),
  min: (args, product) => evalNumericBuiltin('min', args, product),
  max: (args, product) => evalNumericBuiltin('max', args, product),
  clamp: (args, product) => evalNumericBuiltin('clamp', args, product),
  vec2: (args) => evalVecBuiltin(2, args),
  vec3: (args) => evalVecBuiltin(3, args),
  texels: evalTexelsBuiltin,
  mirror_x: (args, product) => evalMirrorBuiltin(0, args, product),
  mirror_y: (args, product) => evalMirrorBuiltin(1, args, product),
  mirror_z: (args, product) => evalMirrorBuiltin(2, args, product),
  box_origin: evalBoxOriginBuiltin,
});

/** Evaluates supported Ashfox built-in calls inside design fields and check expressions. */
const evalDesignBuiltinCall = (callee, args, product = multiply) => {
  const handler = Object.prototype.hasOwnProperty.call(BUILTIN_HANDLERS, callee)
    ? BUILTIN_HANDLERS[callee]
    : undefined;
  return handler ? handler(args, product) : null;
};

/** Evaluates vector axis member access (.x, .y, .z) inside design expressions. */
const evalDesignMember = (obj, member) => {
  if (!obj || obj.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < obj.items.length ? (obj.items[idx] ?? null) : null;
};

module.exports = {
  multiply,
  NUMERIC_DESIGN_BUILTINS,
  evalDesignBuiltinCall,
  evalDesignMember,
  makeDesignNumber,
  compareDesignNums,
};
