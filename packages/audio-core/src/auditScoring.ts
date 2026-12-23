import {
  auditSubmetric,
  ramp,
  round2,
  type AuditDeductionShape,
  type AuditPillarReportShape,
} from '@ashfox/internal-contracts';
import type { BandShare, ScoringData, SoundBand, SoundProduct } from './contract';
import type { SoundMetrics } from './auditMetrics';

type SoundAuditPillarId = 'dynamics' | 'spectrum' | 'polish';

export type SoundAuditPillarReport = AuditPillarReportShape<SoundAuditPillarId>;

export type SoundAuditDeduction = AuditDeductionShape<SoundAuditPillarId>;

interface PillarEvaluation {
  readonly pillar: SoundAuditPillarReport;
  readonly deductions: readonly SoundAuditDeduction[];
}

type SubmetricSpec = readonly [string, string, number, number, number, number, string, string];

const buildPillarResult = (
  id: SoundAuditPillarId,
  label: string,
  maxScore: number,
  specs: readonly SubmetricSpec[],
): PillarEvaluation => {
  const metrics = specs.map(([mId, mLabel, ratio, max, val, target, detail]) =>
    auditSubmetric(mId, mLabel, ratio, max, val, target, detail),
  );
  return {
    pillar: {
      id,
      label,
      score: round2(metrics.reduce((s, x) => s + x.score, 0)),
      maxScore,
      metrics,
    },
    deductions: metrics.flatMap((m, i) => {
      const lost = round2(m.maxScore - m.score);
      return lost < 0.5
        ? []
        : [
            {
              metricId: m.id,
              pillar: id,
              lostPoints: lost,
              summary: `${m.label} (${m.detail})`,
              fix: specs[i]![7],
            },
          ];
    }),
  };
};

/** Score the dynamics & envelope craft pillar against a scoring bank. */
export const evaluateDynamics = (scoring: ScoringData, m: SoundMetrics): PillarEvaluation => {
  const [cLo, cHi] = scoring.crest;
  const { percussive, attack } = scoring;
  const crestRatio =
    m.crestDb < cLo ? ramp(m.crestDb, 1.5, cLo) : 1 - 0.5 * ramp(m.crestDb, cHi, cHi + 10);
  const dynRatio = crestRatio * (0.75 + 0.25 * (percussive ? ramp(m.onsetPunchDb, 3.5, 10) : 1));
  const attackRatio = attack
    ? (1 - ramp(m.attackSeconds, attack[0], attack[1])) *
      (percussive ? 0.65 + 0.35 * (1 - ramp(m.onsetSeconds, 0.001, 0.005)) : 1)
    : 1;
  const shapeRatio =
    ramp(m.activeRatio, 0.14, percussive ? 0.36 : 0.65) *
    (1 - ramp(m.leadingSilenceRatio, 0.12, 0.4));
  return buildPillarResult('dynamics', 'Dynamics & Envelope Craft', 35, [
    [
      'sound.crest',
      'Transient & Dynamic Range',
      dynRatio,
      13,
      m.crestDb,
      (cLo + cHi) * 0.5,
      `crest=${m.crestDb.toFixed(1)}dB punch=${m.onsetPunchDb.toFixed(1)}dB`,
      'Shape punchy transients (or master punch / material splash / duck) to match profile.',
    ],
    [
      'sound.attack',
      'Profile Attack Fit',
      attackRatio,
      11,
      m.attackSeconds,
      0.02,
      `attack=${(m.attackSeconds * 1000).toFixed(0)}ms`,
      'Tighten attack envelope for crisp impact/UI or natural swells.',
    ],
    [
      'sound.envelope',
      'Active Envelope Framing',
      shapeRatio,
      11,
      m.activeRatio,
      0.7,
      `active=${(m.activeRatio * 100).toFixed(0)}%`,
      'Reduce leading/trailing dead silence relative to total duration.',
    ],
  ]);
};

/** Return true when HF ratios and narrowband >3kHz tonal screech stay within the limits. */
export const isSpectrallyClean = (b: ScoringData, m: SoundMetrics): boolean => {
  return (
    m.harshnessRatio <= b.harshCap &&
    m.highRatio <= b.highCap &&
    m.ultraHighRatio <= b.ultraHighCap &&
    m.tonalScreech <= b.screechCap
  );
};

const BANDS: Readonly<Record<SoundBand, keyof SoundMetrics['bands']>> = {
  sub: 'sub',
  low: 'low',
  low_mid: 'lowMid',
  high_mid: 'highMid',
  presence: 'presence',
  air: 'air',
};

const shareRatio = (share: BandShare, m: SoundMetrics): number => {
  const energy = share.bands.reduce((sum, band) => sum + m.bands[BANDS[band]], 0);
  return ramp(energy, share.range[0], share.range[1]);
};

const shapeFit = (scoring: ScoringData, m: SoundMetrics): number => {
  const filled = scoring.fill.reduce((sum, share) => sum + shareRatio(share, m), 0);
  const crowded = scoring.limit ? shareRatio(scoring.limit, m) : 0;
  return (filled / scoring.fill.length) * (1 - 0.6 * crowded);
};

const profileSpectralFit = (scoring: ScoringData, m: SoundMetrics): number => {
  const [cMin, cMax] = scoring.centroid;
  let centroidFit = 1;
  if (m.spectralCentroidHz < cMin) centroidFit = ramp(m.spectralCentroidHz, cMin * 0.4, cMin);
  else if (m.spectralCentroidHz > cMax)
    centroidFit = 1 - 0.6 * ramp(m.spectralCentroidHz, cMax, cMax * 1.8);
  return 0.5 * centroidFit + 0.5 * shapeFit(scoring, m);
};

const evaluateHfClarity = (b: ScoringData, m: SoundMetrics): number => {
  const harshOk = 1 - ramp(m.harshnessRatio, b.harshCap * 0.55, b.harshCap);
  const highOk = 1 - ramp(m.highRatio, b.highCap * 0.6, b.highCap);
  const ultraOk = 1 - ramp(m.ultraHighRatio, b.ultraHighCap * 0.45, b.ultraHighCap);
  const screechOk = 1 - ramp(m.tonalScreech, 0.05, b.screechCap);
  const worst = Math.min(harshOk, highOk, ultraOk, screechOk);
  const mean = (harshOk + highOk + ultraOk + screechOk) * 0.25;
  return worst * (0.5 + 0.5 * mean);
};

/** Score the spectral balance & harmonic richness pillar against a scoring bank. */
export const evaluateSpectrum = (scoring: ScoringData, m: SoundMetrics): PillarEvaluation => {
  const b = m.bands;
  const activeBands = Object.values(b).filter((v) => v >= 0.015).length;
  const envFit = profileSpectralFit(scoring, m);
  const balanceRatio =
    ramp(activeBands, 2, 4.5) *
    (1 - 0.7 * ramp(b.lowMid + b.highMid, 0.85, 0.99)) *
    (0.7 + 0.3 * envFit);
  const clarityRatio = evaluateHfClarity(scoring, m);
  return buildPillarResult('spectrum', 'Spectral Balance & Richness', 40, [
    [
      'sound.balance',
      'Profile Spectral Balance',
      balanceRatio,
      12,
      activeBands,
      5,
      `${activeBands}/6 bands fit=${Math.round(envFit * 100)}%`,
      'Shape EQ/filters to spread energy across profile bands without mid congestion.',
    ],
    [
      'sound.clarity',
      'HF Balance & Tonal Clarity',
      clarityRatio,
      10,
      clarityRatio,
      1,
      `harsh=${(m.harshnessRatio * 100).toFixed(0)}% high=${(m.highRatio * 100).toFixed(0)}% ultra=${(m.ultraHighRatio * 100).toFixed(1)}% screech=${m.tonalScreech.toFixed(2)}`,
      'Tame >12kHz energy, keep 6-12kHz within profile budget, and damp >3kHz tonal spikes or 2.5-5kHz congestion.',
    ],
    [
      'sound.richness',
      'Harmonic & Texture Density',
      ramp(m.spectralEntropy, 0.16, 0.5),
      10,
      m.spectralEntropy,
      0.5,
      `entropy=${m.spectralEntropy.toFixed(2)}`,
      'Layer material, granular, waveguide, whoosh, or osc/fm/vocal with drive and fx.',
    ],
    [
      'sound.flux',
      'Temporal Spectral Motion',
      ramp(m.spectralFlux, 0.04, 0.24),
      8,
      m.spectralFlux,
      0.35,
      `flux=${m.spectralFlux.toFixed(2)}`,
      'Modulate filter cutoff, pitch curves, or brightness over time for living motion.',
    ],
  ]);
};

const computePolishSeamRatio = (
  primary: SoundProduct,
  scoring: ScoringData,
  m: SoundMetrics,
): number => {
  const isLoop = primary.playback.kind === 'loop';
  const phaseScale =
    primary.channels === 2 && m.stereoCorrelation < 0 ? ramp(m.stereoCorrelation, -0.25, 0) : 1;
  const stereoWidthScale =
    primary.channels === 2 && m.stereoSideRatio < 0.004 && m.stereoIacc > 0.99
      ? 0.85 + 0.15 * ramp(1 - m.stereoIacc, 0.005, 0.08)
      : 1;
  const [periodLo, periodHi] = scoring.periodicity;
  const periodScale = isLoop ? 1 - 0.55 * ramp(m.loopPeriodicity, periodLo, periodHi) : 1;
  const baseSeam = isLoop
    ? 1 - ramp(m.loopSeamJump, 0.02, 0.25)
    : 1 - ramp(m.trailingSilenceRatio, 0.58, 0.85);
  return baseSeam * phaseScale * stereoWidthScale * periodScale;
};

/** Score the delivery & variation polish pillar across rendered sound variants. */
export const evaluatePolish = (
  products: readonly SoundProduct[],
  scoring: ScoringData,
  m: SoundMetrics,
): PillarEvaluation => {
  const primary = products[0]!;
  const isLoop = primary.playback.kind === 'loop';
  const loudnessRatio = 0.5 * ramp(m.rmsDb, -30, -14) + 0.5 * ramp(m.lufs, -28, -12);
  const seamRatio = computePolishSeamRatio(primary, scoring, m);
  const varRatio = products.length < 2 ? 0.7 : ramp(m.variantDistinctness, 0.01, 0.15);
  return buildPillarResult('polish', 'Delivery & Variation Polish', 25, [
    [
      'sound.loudness',
      'Perceptual Loudness',
      loudnessRatio,
      9,
      m.lufs,
      -14,
      `lufs=${m.lufs.toFixed(1)} rms=${m.rmsDb.toFixed(1)}dBFS`,
      'Adjust master gain/lufs and limit toward -18..-12 LUFS.',
    ],
    [
      'sound.tail',
      isLoop ? 'Loop Continuity & Spatial Depth' : 'Tail & Stereo Image',
      seamRatio,
      8,
      m.loopSeamJump,
      0,
      `seam=${m.loopSeamJump.toFixed(3)} iacc=${m.stereoIacc.toFixed(2)} rep=${m.loopPeriodicity.toFixed(2)}`,
      'Add Perlin drift / organic variation to avoid periodic loop swells, refine xfade, or widen stereo fx/pan.',
    ],
    [
      'sound.variants',
      'Variant Cohesion',
      varRatio,
      8,
      m.variantDistinctness,
      0.12,
      `varDiff=${m.variantDistinctness.toFixed(3)}`,
      'Use 2+ variants with subtle pitch/timing/gain vary.',
    ],
  ]);
};
