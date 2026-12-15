import type { FacadeCraftSlots } from './trimSlotPresets';

export const headerSection = (o: FacadeCraftSlots['opening']) => {
  const [a, b] = o.section;
  if (!a || !b || o.section.length !== 2 || a[1] <= 0 || a[1] >= b[1])
    throw new RangeError('Expected two rising header section points');
  const depth = o.headerDepth + a[0],
    cap = o.headerDepth + b[0];
  if (!(depth > 0 && depth <= 8 && cap <= 9)) throw new RangeError('Invalid headerDepth section');
  return {
    depth,
    split: a[1],
    top: b[1],
    cap: o.headerStyle === 'beveled_frame' ? Math.max(1.2, cap) : cap,
    lower: o.headerStyle === 'cornice_hood' ? o.jambTile : o.headerTile,
    upper:
      o.headerStyle === 'cornice_hood' || o.headerStyle === 'keystone_arch'
        ? o.headerTile
        : o.keystoneTile,
  };
};
export const bracketArmInterval = (canopy: FacadeCraftSlots['canopy'], cap: number) =>
  canopy.style === 'flat_cantilever'
    ? { start: 0, end: Math.min(9, canopy.projection - 2) }
    : { start: cap, end: Math.min(9.5, canopy.projection - 2) };

export const positiveWallCoordinate = (depth: number): number => 16 + depth;
