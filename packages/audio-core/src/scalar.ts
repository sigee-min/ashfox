import {
  ashfoxNumberRatio,
  compareDesignNums,
  exactDecimalParts,
  makeDesignNumber,
  SHORT_TO_DESIGN_UNIT,
  literalExpression,
  type DeclarationExpression,
} from '@ashfox/internal-contracts';

type Numeric = Extract<DeclarationExpression, { kind: 'number' }>;

/** Keep a source-only token when a binary64's decimal form would change a schema comparison. */
export class SoundDecimal {
  constructor(
    readonly expression: Numeric,
    readonly rounded: number,
  ) {}
  toString() {
    return this.expression.text;
  }
}
export const isSoundDecimal = (value: unknown): value is SoundDecimal =>
  value instanceof SoundDecimal;

export type SoundScalar = number | SoundDecimal;

const ratio = (value: SoundScalar) => {
  if (isSoundDecimal(value)) return value.expression;
  const parts = exactDecimalParts(String(Math.abs(value)), 324)!;
  return value < 0 ? { ...parts, numerator: -parts.numerator } : parts;
};

export const exceeds = (left: SoundScalar, right: SoundScalar) =>
  typeof left === 'number' && typeof right === 'number'
    ? left > right
    : compareDesignNums(ratio(left), ratio(right)) > 0;

export function roundedScalar(value: SoundScalar): number;
export function roundedScalar(value: unknown): unknown;
export function roundedScalar(value: unknown) {
  return isSoundDecimal(value) ? value.rounded : value;
}

const MAX_DECIMAL_DIGITS = 1024;
export const decimalTooLong = (text: string) =>
  text.length > MAX_DECIMAL_DIGITS && text.replace(/[^0-9]/g, '').length > MAX_DECIMAL_DIGITS;
export const decimalLimitMessage = `expected a decimal with at most ${MAX_DECIMAL_DIGITS} digits`;

export const scaleDecimal = (
  text: string,
  unit: string,
  target: string,
  fail: (message: string) => never,
): number | SoundDecimal => {
  if (decimalTooLong(text)) return fail(decimalLimitMessage);
  const parts = exactDecimalParts(text.replace(/^[+-]/, ''), 324);
  if (!parts) return fail('expected a decimal with exponent within ±324');
  const signed = text.startsWith('-') ? -parts.numerator : parts.numerator;
  const base = makeDesignNumber(signed, parts.denominator, SHORT_TO_DESIGN_UNIT[unit]!, unit)!;
  const scale = makeDesignNumber(1n, 1n, SHORT_TO_DESIGN_UNIT[target]!, target)!;
  const numerator = base.numerator * scale.denominator;
  const denominator = base.denominator * scale.numerator;
  const rounded = ashfoxNumberRatio({ numerator, denominator });
  const decimal = exactDecimalParts(String(Math.abs(rounded)), 324);
  if (
    decimal &&
    decimal.numerator * denominator ===
      (numerator < 0n ? -numerator : numerator) * decimal.denominator
  )
    return rounded;
  return new SoundDecimal(
    {
      kind: 'number',
      text: text + unit,
      unit: 'plain',
      rawUnit: '',
      numerator,
      denominator,
      span: literalExpression(rounded).span,
    },
    rounded,
  );
};
