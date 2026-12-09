/**
 * Single authority for the normalized UNSIGNED_BYTE encoding of unit scalars (`_SKY_ACCESS`,
 * `_SKY_EXPOSURE`): the weld key and the glTF accessor both see the same `0..255` level, so
 * vertices that encode identically always weld.
 */
export const quantizeUnitByte = (value: number): number =>
  Math.round(Math.max(0, Math.min(1, value)) * 255);
