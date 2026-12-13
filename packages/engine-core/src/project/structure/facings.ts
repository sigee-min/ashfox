export const CARDINAL_FACINGS = ['north', 'south', 'east', 'west'] as const;
export type CardinalFacing = (typeof CARDINAL_FACINGS)[number];
