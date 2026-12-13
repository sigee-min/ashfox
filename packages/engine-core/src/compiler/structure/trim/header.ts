import type { FacadeCraftSlots } from './trimSlotPresets';

export const headerSection = (o: FacadeCraftSlots['opening']) => {
  const depth = o.headerDepth;
  switch (o.headerStyle) {
    case 'timber_lintel':
      return {
        depth,
        split: 4.2,
        top: 6.2,
        cap: depth + 0.7,
        lower: o.headerTile,
        upper: o.keystoneTile,
      };
    case 'cornice_hood':
      return {
        depth,
        split: 1.2,
        top: 4.6,
        cap: depth + 1,
        lower: o.jambTile,
        upper: o.headerTile,
      };
    case 'keystone_arch':
      return {
        depth,
        split: 4,
        top: 6,
        cap: depth + 0.5,
        lower: o.headerTile,
        upper: o.headerTile,
      };
    case 'beveled_frame':
      return {
        depth,
        split: 4,
        top: 6,
        cap: Math.max(1.2, depth - 0.6),
        lower: o.headerTile,
        upper: o.keystoneTile,
      };
  }
};

export const bracketArmInterval = (canopy: FacadeCraftSlots['canopy'], cap: number) =>
  canopy.style === 'flat_cantilever'
    ? { start: 0, end: Math.min(9, canopy.projection - 2) }
    : { start: cap, end: Math.min(9.5, canopy.projection - 2) };
