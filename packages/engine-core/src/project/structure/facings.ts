export type BlockRotation = 0 | 90 | 180 | 270;
export type MirrorAxis = 'x' | 'z';
export const CARDINAL_FACINGS = ['north', 'south', 'east', 'west'] as const;
export type CardinalFacing = (typeof CARDINAL_FACINGS)[number];

export const CARDINAL_LABEL = CARDINAL_FACINGS.join('|');
// Declaration order is part of the schema. Turns follow compass order instead.
export const CLOCKWISE_FACING: readonly CardinalFacing[] = ['north', 'east', 'south', 'west'];
export const isCardinal = (dir: string | undefined): dir is CardinalFacing =>
  dir !== undefined && (CARDINAL_FACINGS as readonly string[]).includes(dir);
export const readFacing = ({ facing }: Readonly<Record<string, string>>): CardinalFacing =>
  isCardinal(facing) ? facing : 'north';
export const rotateCardinal = (dir: CardinalFacing, rotation: BlockRotation): CardinalFacing =>
  CLOCKWISE_FACING[(CLOCKWISE_FACING.indexOf(dir) + rotation / 90) % 4]!;
export const mirrorCardinal = (dir: CardinalFacing, axis: MirrorAxis): CardinalFacing => {
  const index = CLOCKWISE_FACING.indexOf(dir);
  // Reflection reverses the clockwise index. A Z reflection also sends north to south.
  const north = axis === 'x' ? 0 : 2;
  return CLOCKWISE_FACING[(north + 4 - index) % 4]!;
};
export const transformFacing = (
  facing: CardinalFacing,
  frame: { readonly rotate: BlockRotation; readonly mirrorX: boolean },
): CardinalFacing =>
  rotateCardinal(frame.mirrorX ? mirrorCardinal(facing, 'x') : facing, frame.rotate);
