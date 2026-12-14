import { type AssetExactFrame, invertAssetFrame, composeAssetFrames } from './frame';

/** Transform placing a required local endpoint onto a provider world frame. */
export const connectAssetFrames = (
  providerWorld: AssetExactFrame,
  requiredLocal: AssetExactFrame,
): AssetExactFrame | null => {
  const inverse = invertAssetFrame(requiredLocal);
  return inverse === null ? null : composeAssetFrames(providerWorld, inverse);
};
