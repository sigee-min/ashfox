import type { AssetExactNumber } from './contract';

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** Safe operands and a positive divisor guarantee a finite result, exact for integers. */
export const safeExactQuotient = ({ numerator, denominator }: AssetExactNumber): number | null => {
  if (denominator <= 0n || denominator > MAX_SAFE || numerator < -MAX_SAFE || numerator > MAX_SAFE)
    return null;
  return Number(numerator) / Number(denominator);
};
