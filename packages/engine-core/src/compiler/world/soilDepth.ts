/**
 * Physical soil mantle depth model replacing discrete voxel step cutoffs.
 * Positive depth holds vegetation/snow/sand; zero depth exposes bare stratified rock.
 */
export const computeSoilDepth = (
  slope: number,
  erosion: number,
  sediment: number,
  altAboveSea = 0,
): number => {
  const erosionBase = 0.62 + erosion * 0.28;
  const sedContrib = Math.max(-0.35, Math.min(0.65, sediment * 0.25));
  const slopeLoss = Math.max(0, slope - 0.52) * 0.78;
  const altLoss = Math.max(0, altAboveSea - 48) * 0.0065;
  const depth = erosionBase + sedContrib - slopeLoss - altLoss;
  return depth > 0 ? depth : 0;
};
