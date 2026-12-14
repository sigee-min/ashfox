import type { AssetExactNumber } from './value/contract';

/** Compiler-private limits for an asset bundle.  They bound work before any
 * target materialization is attempted. */
export const ASSET_BUDGET = Object.freeze({
  files: 128,
  declarations: 4096,
  diagnostics: 256,
  footprintWork: 4_194_304,
  treeNodes: 16384,
  motionFps: 240,
  motionFrames: 300,
  motionJointSamples: 65_536,
});

export const withinFrameBudget = (duration: AssetExactNumber, fps: AssetExactNumber): boolean =>
  duration.unit === 'second' &&
  fps.unit === 'plain' &&
  duration.denominator > 0n &&
  fps.denominator > 0n &&
  duration.numerator * fps.numerator <=
    BigInt(ASSET_BUDGET.motionFrames) * duration.denominator * fps.denominator;

export class AssetBudgetAbort extends Error {
  constructor() {
    super('asset budget exceeded');
    this.name = 'AssetBudgetAbort';
  }
}
