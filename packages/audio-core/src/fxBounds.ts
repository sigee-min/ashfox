export const FX_BOUNDS = {
  mix: [0, 1],
  modulationRate: [0.05, 8],
  chorusDepth: [0, 1],
  phaserStages: [2, 8],
  delayTimeMs: [1, 1000],
  delayFeedback: [0, 0.92],
  delayDamping: [300, 18000],
  shimmerFeedback: [0, 0.85],
  shimmerShiftSemitones: [0, 24],
} as const;
