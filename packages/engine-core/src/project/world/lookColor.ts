import { isLookHex } from '../../../../../packages/library/sdk/spec/lookWire';
export const opaqueLookColor = 'opaque #RRGGBB or #RRGGBBFF color';
export const normalizeLookColor = (value: string) => {
  const hex = value.toLowerCase();
  const rgb = hex.length === 9 && hex.endsWith('ff') ? hex.slice(0, 7) : hex;
  return isLookHex(rgb) ? rgb : undefined;
};
