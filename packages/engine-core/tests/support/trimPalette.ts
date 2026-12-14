import { testStructureCatalog } from '../support/look';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
export const ALL_ARCHES: readonly string[] = [
  'medieval',
  'fantasy',
  'rustic',
  'japanese',
  'nordic',
  'desert',
  'scifi',
  'modern',
  'dungeon',
  'gothic',
  'industrial',
  'postapoc',
];

export const collectSlotTiles = (arch: string): readonly string[] => {
  const s = resolveTrimProfile(testStructureCatalog.trim, arch).slots;
  return [
    s.plinth.tile,
    s.plinth.capTile,
    ...(s.plinth.revealTile ? [s.plinth.revealTile] : []),
    s.frame.primaryTile,
    s.frame.shoeTile,
    s.frame.capitalTile,
    s.frame.beltTile,
    ...(s.frame.accentTile ? [s.frame.accentTile] : []),
    s.opening.paneTile,
    s.opening.jambTile,
    s.opening.headerTile,
    s.opening.keystoneTile,
    s.opening.sillTile,
    s.opening.mullionTile,
    s.opening.archTile,
    s.canopy.roofTile,
    s.canopy.trimTile,
    s.canopy.bracketTile,
    ...(s.canopy.accentTile ? [s.canopy.accentTile] : []),
    s.crown.ridgeBeamTile,
    s.crown.finialTile,
    s.crown.eaveTile,
    s.crown.bracketTile,
    s.crown.copingTile,
    s.crown.copingAccentTile,
    s.details.pipeTile,
    s.details.pipeBracketTile,
    s.details.sconceFrameTile,
    s.details.sconceGlowTile,
    s.details.ventFrameTile,
    s.details.ventGrilleTile,
  ];
};
