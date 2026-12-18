'use strict';

const EXACT_INTEGER_BITS = 512;
const EXACT_INTEGER_LIMIT = 1n << BigInt(EXACT_INTEGER_BITS);
const EXACT_INTEGER_MINIMUM = -EXACT_INTEGER_LIMIT;

const NUMERIC_DESIGN_BUILTINS = Object.freeze(new Set(['abs', 'min', 'max', 'clamp']));

const ok = (value) => ({ ok: true, value });
const err = (error, message) => ({ ok: false, error, message });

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

const isExactWithinBudget = (numerator, denominator) =>
  typeof numerator === 'bigint' &&
  typeof denominator === 'bigint' &&
  numerator > EXACT_INTEGER_MINIMUM &&
  numerator < EXACT_INTEGER_LIMIT &&
  denominator > EXACT_INTEGER_MINIMUM &&
  denominator < EXACT_INTEGER_LIMIT;

const normalizeDesignUnit = (unit, rawUnit = '') => {
  if (unit === 'millisecond') return { unit: 'second', numFactor: 1n, denFactor: 1000n };
  if (unit === 'hertz' && rawUnit === 'khz')
    return { unit: 'hertz', numFactor: 1000n, denFactor: 1n };
  if (unit === 'cent') return { unit: 'semitone', numFactor: 1n, denFactor: 100n };
  if (unit === 'ratio' && rawUnit === '%') return { unit: 'ratio', numFactor: 1n, denFactor: 100n };
  return { unit, numFactor: 1n, denFactor: 1n };
};

const exactNumber = (numerator, denominator, unit, rawUnit = '') => {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint' || denominator === 0n) {
    return err('invalid-number', 'Exact number has an invalid numeric shape.');
  }
  const scale = normalizeDesignUnit(unit, rawUnit);
  let num = numerator;
  let den = denominator;
  if (scale.numFactor !== 1n || scale.denFactor !== 1n) {
    if (!isExactWithinBudget(num, den)) {
      return err('rational-limit', 'Exact arithmetic exceeds the numeric budget.');
    }
    const g1 = gcdBigInt(num, scale.denFactor);
    const g2 = gcdBigInt(scale.numFactor, den);
    num = (num / g1) * (scale.numFactor / g2);
    den = (den / g2) * (scale.denFactor / g1);
  }
  if (!isExactWithinBudget(num, den)) {
    return err('rational-limit', 'Exact arithmetic exceeds the numeric budget.');
  }
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  if (den === 1n) {
    return ok(Object.freeze({ kind: 'number', numerator: num, denominator: 1n, unit: scale.unit }));
  }
  const d = gcdBigInt(num, den);
  return ok(
    Object.freeze({ kind: 'number', numerator: num / d, denominator: den / d, unit: scale.unit }),
  );
};

const makeDesignNumber = (numerator, denominator, unit, rawUnit = '') => {
  const res = exactNumber(numerator, denominator, unit, rawUnit);
  return res.ok ? res.value : null;
};

const compareDesignNums = (a, b) => {
  const left = a.numerator * b.denominator;
  const right = b.numerator * a.denominator;
  return left < right ? -1 : left > right ? 1 : 0;
};

const exactProduct = (left, right, unit) => {
  const outer = gcdBigInt(left.numerator, right.denominator);
  const inner = gcdBigInt(right.numerator, left.denominator);
  return exactNumber(
    (left.numerator / outer) * (right.numerator / inner),
    (left.denominator / inner) * (right.denominator / outer),
    unit,
  );
};

const exactQuotient = (left, right, unit) => {
  if (right.numerator === 0n) return err('division-by-zero', 'Division by zero is not allowed.');
  return exactProduct(left, { numerator: right.denominator, denominator: right.numerator }, unit);
};

const exactSum = (left, right, unit) => {
  const common = gcdBigInt(left.denominator, right.denominator);
  const leftScale = right.denominator / common;
  const rightScale = left.denominator / common;
  const num = left.numerator * leftScale + right.numerator * rightScale;
  const den = left.denominator * leftScale;
  const d = gcdBigInt(num, den);
  return exactNumber(num / d, den / d, unit);
};

const isDimless = (u) => u === 'plain' || u === 'ratio';

const mulUnit = (l, r) => {
  if (!isDimless(l) && !isDimless(r)) return null;
  if (l === 'plain') return r;
  if (r === 'plain') return l;
  return l === 'ratio' ? r : l;
};

const divUnit = (l, r) => {
  if (!isDimless(r) && l !== r) return null;
  if (l === 'ratio' && isDimless(r)) return 'ratio';
  if (l === 'plain' && r === 'ratio') return 'ratio';
  return l === r ? 'plain' : l;
};

const RELATION_OPS = Object.freeze({
  '==': (c) => c === 0,
  '!=': (c) => c !== 0,
  '<': (c) => c < 0,
  '<=': (c) => c <= 0,
  '>': (c) => c > 0,
  '>=': (c) => c >= 0,
});

const exactScalarBinary = (op, left, right) => {
  if (Object.hasOwn(RELATION_OPS, op)) {
    if (left.unit !== right.unit) {
      return err('unit-mismatch', 'Comparison operands must use compatible units.');
    }
    return ok({ kind: 'bool', value: RELATION_OPS[op](compareDesignNums(left, right)) });
  }
  if (op === '+' || op === '-') {
    if (left.unit !== right.unit) {
      return err('unit-mismatch', 'Arithmetic operands must use compatible units.');
    }
    const term =
      op === '+' ? right : { numerator: -right.numerator, denominator: right.denominator };
    return exactSum(left, term, left.unit);
  }
  if (op === '*') {
    const unit = mulUnit(left.unit, right.unit);
    return unit
      ? exactProduct(left, right, unit)
      : err('invalid-operator', 'Multiplication may have at most one dimensional operand.');
  }
  if (op === '/') {
    if (right.numerator === 0n) return err('division-by-zero', 'Division by zero is not allowed.');
    const unit = divUnit(left.unit, right.unit);
    return unit
      ? exactQuotient(left, right, unit)
      : err('unit-mismatch', 'Division requires a plain divisor or matching units.');
  }
  if (op !== '%') {
    return err('invalid-operator', 'Operator is not valid for exact scalar operands.');
  }
  if (right.numerator === 0n) return err('division-by-zero', 'Remainder by zero is not allowed.');
  if (
    left.unit !== 'plain' ||
    right.unit !== 'plain' ||
    left.denominator !== 1n ||
    right.denominator !== 1n
  ) {
    return err('invalid-operator', 'Remainder requires exact integer plain operands.');
  }
  return exactNumber(left.numerator % right.numerator, 1n, 'plain');
};

const isNumVal = (val) => val !== undefined && val.kind === 'number';

const isVec3OfUnit = (val, unit) =>
  val !== undefined &&
  val.kind === 'tuple' &&
  val.items.length === 3 &&
  val.items.every((item) => item.kind === 'number' && item.unit === unit);

const evalMinMax = (kind, nums) => {
  let picked = nums[0];
  for (let i = 1; i < nums.length; i += 1) {
    const cmp = compareDesignNums(nums[i], picked);
    if (kind === 'min' ? cmp < 0 : cmp > 0) picked = nums[i];
  }
  return ok(picked);
};

const evalNumericBuiltin = (callee, args) => {
  const validCount =
    callee === 'abs'
      ? args.length === 1
      : callee === 'clamp'
        ? args.length === 3
        : args.length >= 1;
  if (!validCount) return err('invalid-call', 'Function received an invalid argument count.');
  if (!args.every(isNumVal)) return err('invalid-type', `${callee} requires numeric arguments.`);
  const unit = args[0].unit;
  if (args.some((item) => item.unit !== unit)) {
    return err('unit-mismatch', 'Function arguments must use one shared unit.');
  }
  if (callee === 'abs') {
    const first = args[0];
    return exactNumber(
      first.numerator < 0n ? -first.numerator : first.numerator,
      first.denominator,
      unit,
    );
  }
  if (callee === 'clamp') {
    const [target, lo, hi] = args;
    return ok(
      compareDesignNums(target, lo) < 0 ? lo : compareDesignNums(target, hi) > 0 ? hi : target,
    );
  }
  return evalMinMax(callee, args);
};

const evalVecBuiltin = (arity, args) => {
  if (args.length !== arity || !args.every(isNumVal)) {
    return err('invalid-call', `vec${arity} requires exactly ${arity} numeric arguments.`);
  }
  const unit = args[0].unit;
  if (unit === 'plain' || args.some((item) => item.unit !== unit)) {
    return err('invalid-vector', 'Vector arguments must use one supported shared unit.');
  }
  return ok({ kind: 'tuple', items: args });
};

const evalTexelsBuiltin = (args) => {
  const [point, ppu] = args;
  if (
    args.length !== 2 ||
    !isNumVal(point) ||
    !isNumVal(ppu) ||
    point.unit !== 'unit' ||
    point.numerator < 0n ||
    ppu.unit !== 'plain' ||
    ppu.denominator !== 1n ||
    ppu.numerator <= 0n
  ) {
    return err(
      'invalid-call',
      'texels requires a nonnegative length and positive integral pixels per unit.',
    );
  }
  const res = exactProduct(point, ppu, 'texel');
  if (!res.ok) return res;
  return res.value.denominator === 1n
    ? res
    : err('invalid-call', 'texels conversion must land exactly on the pixel grid.');
};

const evalMirrorBuiltin = (name, axis, args) => {
  const [point, plane] = args;
  if (!isVec3OfUnit(point, 'unit')) return err('invalid-call', `${name} requires a unit point.`);
  if (args.length !== 2 || !isNumVal(plane) || plane.unit !== 'unit') {
    return err('invalid-call', `${name} requires a unit point and explicit unit plane coordinate.`);
  }
  const items = [];
  for (let i = 0; i < 3; i += 1) {
    if (i !== axis) {
      items.push(point.items[i]);
      continue;
    }
    const p = point.items[i];
    const reflected = exactSum(
      { numerator: 2n * plane.numerator, denominator: plane.denominator },
      { numerator: -p.numerator, denominator: p.denominator },
      'unit',
    );
    if (!reflected.ok) return reflected;
    items.push(reflected.value);
  }
  return ok({ kind: 'tuple', items });
};

const evalBoxOriginBuiltin = (args) => {
  const [point, size, align] = args;
  if (!isVec3OfUnit(point, 'unit')) return err('invalid-call', 'box_origin requires a unit point.');
  if (args.length !== 3 || !isVec3OfUnit(size, 'unit') || !isVec3OfUnit(align, 'ratio')) {
    return err(
      'invalid-call',
      'box_origin requires a point, positive size, and alignment ratios in [0, 1].',
    );
  }
  const items = [];
  for (let i = 0; i < 3; i += 1) {
    const p = point.items[i];
    const s = size.items[i];
    const a = align.items[i];
    if (s.numerator <= 0n || a.numerator < 0n || a.numerator > a.denominator) {
      return err(
        'invalid-call',
        'box_origin requires positive dimensions and alignment ratios in [0, 1].',
      );
    }
    const outer = gcdBigInt(s.numerator, a.denominator);
    const inner = gcdBigInt(a.numerator, s.denominator);
    const coord = exactSum(
      p,
      {
        numerator: -(s.numerator / outer) * (a.numerator / inner),
        denominator: (s.denominator / inner) * (a.denominator / outer),
      },
      'unit',
    );
    if (!coord.ok) return coord;
    items.push(coord.value);
  }
  return ok({ kind: 'tuple', items });
};

const BUILTIN_HANDLERS = Object.freeze({
  abs: (args) => evalNumericBuiltin('abs', args),
  min: (args) => evalNumericBuiltin('min', args),
  max: (args) => evalNumericBuiltin('max', args),
  clamp: (args) => evalNumericBuiltin('clamp', args),
  vec2: (args) => evalVecBuiltin(2, args),
  vec3: (args) => evalVecBuiltin(3, args),
  texels: evalTexelsBuiltin,
  mirror_x: (args) => evalMirrorBuiltin('mirror_x', 0, args),
  mirror_y: (args) => evalMirrorBuiltin('mirror_y', 1, args),
  mirror_z: (args) => evalMirrorBuiltin('mirror_z', 2, args),
  box_origin: evalBoxOriginBuiltin,
});

/** Evaluates supported Ashfox built-in calls with structured error codes. */
const evalDesignBuiltin = (callee, args) =>
  Object.hasOwn(BUILTIN_HANDLERS, callee)
    ? BUILTIN_HANDLERS[callee](args)
    : err('unknown-call', `Unknown expression function "${callee}".`);

/** Evaluates supported Ashfox built-in calls inside design fields and check expressions. */
const evalDesignBuiltinCall = (callee, args) => {
  const res = evalDesignBuiltin(callee, args);
  return res.ok ? res.value : null;
};

/** Evaluates vector axis member access (.x, .y, .z) inside design expressions. */
const evalDesignMember = (obj, member) => {
  if (!obj || obj.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < obj.items.length ? (obj.items[idx] ?? null) : null;
};

module.exports = {
  EXACT_INTEGER_BITS,
  EXACT_INTEGER_LIMIT,
  NUMERIC_DESIGN_BUILTINS,
  gcdBigInt,
  isExactWithinBudget,
  normalizeDesignUnit,
  exactNumber,
  exactProduct,
  exactQuotient,
  exactSum,
  mulUnit,
  exactScalarBinary,
  evalDesignBuiltin,
  evalDesignBuiltinCall,
  evalDesignMember,
  makeDesignNumber,
  compareDesignNums,
};
