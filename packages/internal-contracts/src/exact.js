'use strict';

const exactDecimalParts = (numText, maxExponent = 100) => {
  const match = /^(?:([0-9]+)(?:\.([0-9]+))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?$/.exec(numText);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? match[3] ?? '';
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > maxExponent) return null;
  const digits = BigInt(whole + frac);
  const scale = exp - frac.length;
  return scale >= 0
    ? { numerator: digits * 10n ** BigInt(scale), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-scale) };
};

/** Round a positive fraction to the nearest integer, breaking ties toward even. */
const roundQuotient = (numerator, denominator) => {
  const quotient = numerator / denominator;
  const twiceRemainder = (numerator % denominator) * 2n;
  const roundUp =
    twiceRemainder > denominator || (twiceRemainder === denominator && quotient % 2n === 1n);
  return roundUp ? quotient + 1n : quotient;
};

/** Convert an exact rational to binary64 without narrowing either operand first. */
const ashfoxNumberRatio = ({ numerator, denominator }) => {
  if (denominator === 0n) return Number.NaN;
  if (numerator === 0n) return 0;
  const sign = numerator < 0n === denominator < 0n ? 1 : -1;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;

  // The bit-length difference is either the binary exponent or one too high.
  const bits = n.toString(2).length - d.toString(2).length;
  const exponent = n >> BigInt(bits) < d ? bits - 1 : bits;
  if (exponent > 1023) return sign * Infinity;

  // Keep 53 significant bits. Subnormals share a fixed spacing of 2^-1074.
  const spacingExponent = Math.max(exponent - 52, -1074);
  const scaledNumerator = n << BigInt(Math.max(0, -spacingExponent));
  const scaledDenominator = d << BigInt(Math.max(0, spacingExponent));
  const significand = roundQuotient(scaledNumerator, scaledDenominator);
  return sign * Number(significand) * 2 ** spacingExponent;
};

module.exports = { exactDecimalParts, ashfoxNumberRatio };
