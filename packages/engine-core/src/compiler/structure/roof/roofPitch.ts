import type { RoofPitch } from '../../../project/structure/contract';

export const pitchStepY = (pitch: RoofPitch, level: number): number => {
  switch (pitch) {
    case 'shallow':
      return Math.floor(level / 2);
    case 'standard':
      return level;
    case 'steep':
      return level * 2;
  }
};
