import {
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  rankTopAuditDeductions,
} from '@ashfox/internal-contracts';
import type { SoundProduct, SoundProfile } from './contract';
import { analyzeSingleProduct, analyzeSoundProducts, type SoundMetrics } from './auditMetrics';
import {
  evaluateDynamics,
  evaluatePolish,
  evaluateSpectrum,
  isSpectrallyClean,
  PROFILE_SPECTRAL_BUDGET,
  type SoundAuditDeduction,
  type SoundAuditPillarReport,
} from './auditScoring';

type SoundQualityGrade = 'fail' | 'needs_work' | 'pass' | 'excellent';
type SoundGateId =
  | 'audible_headroom'
  | 'no_dc_offset'
  | 'bounded_silence'
  | 'instant_onset'
  | 'transient_punch'
  | 'spectral_non_trivial'
  | 'spectral_presence'
  | 'spectral_cleanliness'
  | 'loop_continuity'
  | 'stereo_phase'
  | 'variant_distinctness';

interface SoundAuditGateResult {
  readonly id: SoundGateId;
  readonly passed: boolean;
  readonly message: string;
  readonly fix: string;
}

interface SoundAuditOptions {
  readonly profile?: SoundProfile;
  readonly threshold?: number;
}

export interface SoundAuditReport {
  readonly schemaVersion: 1;
  readonly profile: SoundProfile;
  readonly profileSource: 'authored' | 'override';
  readonly threshold: number;
  readonly passed: boolean;
  readonly score: number;
  readonly grade: SoundQualityGrade;
  readonly hardGates: readonly SoundAuditGateResult[];
  readonly pillars: readonly SoundAuditPillarReport[];
  readonly topDeductions: readonly SoundAuditDeduction[];
}

const gate = (
  id: SoundGateId,
  passed: boolean,
  okMessage: string,
  failMessage: string,
  fix: string,
): SoundAuditGateResult => ({ id, passed, message: passed ? okMessage : failMessage, fix });

interface VariantSample {
  readonly product: SoundProduct;
  readonly metrics: SoundMetrics;
}

const variantGate = (
  id: SoundGateId,
  samples: readonly VariantSample[],
  ok: (sample: VariantSample) => boolean,
  okMessage: string,
  failMessage: (sample: VariantSample) => string,
  fix: string,
): SoundAuditGateResult => {
  const bad = samples.find((s) => !ok(s));
  return gate(id, !bad, okMessage, bad ? failMessage(bad) : '', fix);
};

const evaluateSignalGates = (
  samples: readonly VariantSample[],
  profile: SoundProfile,
  m: SoundMetrics,
  isLoop: boolean,
): readonly SoundAuditGateResult[] => {
  const b = PROFILE_SPECTRAL_BUDGET[profile];
  const needsInstantOnset =
    !isLoop && (profile === 'impact' || profile === 'foley' || profile === 'ui');
  const crestFloor = isLoop ? 2.5 : b.crestFloor;
  return [
    variantGate(
      'audible_headroom',
      samples,
      (s) => s.metrics.rmsDb >= -34 && s.metrics.peakDb <= -0.5,
      `RMS ${m.rmsDb.toFixed(1)} dBFS, peak ${m.peakDb.toFixed(1)} dBFS.`,
      (s) =>
        `Variant "${s.product.variant}" weak or over-hot (RMS ${s.metrics.rmsDb.toFixed(1)} dBFS, peak ${s.metrics.peakDb.toFixed(1)} dBFS).`,
      'Adjust master gain/lufs/limit so every variant RMS is >= -34 dBFS with clean headroom.',
    ),
    variantGate(
      'no_dc_offset',
      samples,
      (s) => Math.abs(s.product.dc) <= 0.025,
      `DC offset ${samples[0]!.product.dc.toFixed(4)} <= 0.025.`,
      (s) => `Variant "${s.product.variant}" excessive DC offset ${s.product.dc.toFixed(4)}.`,
      'Add a voice highpass filter (>= 25 Hz) to remove sub-sonic DC drift.',
    ),
    variantGate(
      'bounded_silence',
      samples,
      (s) => isLoop || (s.metrics.leadingSilenceRatio <= 0.35 && s.metrics.activeRatio >= 0.15),
      `Active audio ${(m.activeRatio * 100).toFixed(0)}%, lead ${(m.leadingSilenceRatio * 100).toFixed(0)}%.`,
      (s) =>
        `Variant "${s.product.variant}" excessive dead silence (active ${(s.metrics.activeRatio * 100).toFixed(0)}%).`,
      'Trim excess silent padding or move timeline start closer to 0.',
    ),
    variantGate(
      'instant_onset',
      samples,
      (s) => !needsInstantOnset || s.metrics.onsetSeconds <= 0.002,
      `Onset ${(m.onsetSeconds * 1000).toFixed(2)}ms <= 2.0ms.`,
      (s) =>
        `Variant "${s.product.variant}" onset latency ${(s.metrics.onsetSeconds * 1000).toFixed(2)}ms exceeds 2.0ms.`,
      'Set seq start = 0ms and use 0..1ms attack or shockwave/particles for instant transient onset.',
    ),
    variantGate(
      'transient_punch',
      samples,
      (s) => s.metrics.crestDb >= crestFloor,
      `Crest ${m.crestDb.toFixed(1)}dB >= ${crestFloor.toFixed(1)}dB.`,
      (s) =>
        `Variant "${s.product.variant}" weak transient punch (crest=${s.metrics.crestDb.toFixed(1)}dB < ${crestFloor.toFixed(1)}dB).`,
      'Increase transient snap, punch, or dynamic contrast so crest factor meets profile floor.',
    ),
  ];
};

const evaluateSpectralGates = (
  samples: readonly VariantSample[],
  profile: SoundProfile,
  m: SoundMetrics,
): readonly SoundAuditGateResult[] => {
  const b = PROFILE_SPECTRAL_BUDGET[profile];
  return [
    variantGate(
      'spectral_non_trivial',
      samples,
      (s) => s.metrics.spectralEntropy >= 0.14 || s.metrics.spectralFlux >= 0.06,
      `Entropy ${m.spectralEntropy.toFixed(2)}, flux ${m.spectralFlux.toFixed(2)}.`,
      (s) =>
        `Variant "${s.product.variant}" trivial static tone (entropy=${s.metrics.spectralEntropy.toFixed(2)}, flux=${s.metrics.spectralFlux.toFixed(2)}).`,
      'Layer harmonics, SVF filter sweep, drive, or textured noise rather than a bare static sine.',
    ),
    variantGate(
      'spectral_presence',
      samples,
      (s) => s.metrics.presence3kRatio >= b.presence3kFloor,
      `Presence >3kHz ${(m.presence3kRatio * 100).toFixed(1)}% >= ${(b.presence3kFloor * 100).toFixed(1)}%.`,
      (s) =>
        `Variant "${s.product.variant}" muffled >3kHz presence (${(s.metrics.presence3kRatio * 100).toFixed(1)}% < ${(b.presence3kFloor * 100).toFixed(1)}%).`,
      'Add >3kHz presence/transient energy via shockwave, particles, exciter, or bright EQ shaping.',
    ),
    variantGate(
      'spectral_cleanliness',
      samples,
      (s) => isSpectrallyClean(profile, s.metrics),
      `HF clean (high=${(m.highRatio * 100).toFixed(1)}%, ultra=${(m.ultraHighRatio * 100).toFixed(1)}%, screech=${m.tonalScreech.toFixed(2)}).`,
      (s) => {
        const sm = s.metrics;
        return `Variant "${s.product.variant}" exceeds ${profile} HF/screech budget (ultra=${(sm.ultraHighRatio * 100).toFixed(1)}%<=${(b.ultraHighCap * 100).toFixed(1)}%, high=${(sm.highRatio * 100).toFixed(1)}%<=${(b.highCap * 100).toFixed(0)}%, harsh=${(sm.harshnessRatio * 100).toFixed(1)}%<=${(b.harshCap * 100).toFixed(0)}%, screech=${sm.tonalScreech.toFixed(2)}<=${b.screechCap.toFixed(2)}).`;
      },
      'Tame >12kHz ultrasonic energy, balance 6-12kHz air, damp narrowband >3kHz ringing/aliasing, or reduce 2.5-5kHz congestion.',
    ),
  ];
};

const evaluateGates = (
  products: readonly SoundProduct[],
  profile: SoundProfile,
  m: SoundMetrics,
): readonly SoundAuditGateResult[] => {
  const samples: readonly VariantSample[] = products.map((product, i) => ({
    product,
    metrics: i === 0 ? m : analyzeSingleProduct(product, m.variantDistinctness),
  }));
  const isLoop = products[0]!.playback.kind === 'loop';
  return [
    ...evaluateSignalGates(samples, profile, m, isLoop),
    ...evaluateSpectralGates(samples, profile, m),
    variantGate(
      'loop_continuity',
      samples,
      (s) => !isLoop || s.metrics.loopSeamJump <= 0.35,
      `Loop seam jump ${m.loopSeamJump.toFixed(3)}.`,
      (s) =>
        `Variant "${s.product.variant}" loop seam discontinuity (${s.metrics.loopSeamJump.toFixed(3)} > 0.35).`,
      'Increase loop xfade or ensure continuous voices span the loop boundaries.',
    ),
    variantGate(
      'stereo_phase',
      samples,
      (s) => s.product.channels === 1 || s.metrics.stereoCorrelation >= -0.25,
      `Stereo correlation ${m.stereoCorrelation.toFixed(2)}, IACC ${m.stereoIacc.toFixed(2)}.`,
      (s) =>
        `Variant "${s.product.variant}" out-of-phase stereo (${s.metrics.stereoCorrelation.toFixed(2)} < -0.25).`,
      'Reduce extreme stereo width or pan inversion so L/R sum cleanly in mono.',
    ),
    gate(
      'variant_distinctness',
      products.length < 2 || m.variantDistinctness >= 0.002,
      `Variant delta ${m.variantDistinctness.toFixed(3)}.`,
      'Declared variants produce identical waveforms.',
      'Add pitch/timing/gain/duration vary or noise/breath/excitation randomness.',
    ),
  ];
};

export const evaluateSoundQuality = (
  products: readonly SoundProduct[],
  options: SoundAuditOptions = {},
): SoundAuditReport => {
  const primary = products[0]!;
  const profile = options.profile ?? primary.profile;
  const profileSource = options.profile !== undefined ? 'override' : 'authored';
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const metrics = analyzeSoundProducts(products);
  const hardGates = evaluateGates(products, profile, metrics);
  const dyn = evaluateDynamics(profile, metrics);
  const spec = evaluateSpectrum(profile, metrics);
  const pol = evaluatePolish(products, profile, metrics);
  const score = Math.max(
    0,
    Math.min(100, Math.round(dyn.pillar.score + spec.pillar.score + pol.pillar.score)),
  );
  const allGates = hardGates.every((g) => g.passed);
  const passed = allGates && score >= threshold;
  const gateDeductions: SoundAuditDeduction[] = hardGates
    .filter((g) => !g.passed)
    .map((g) => ({
      metricId: `gate.${g.id}`,
      pillar: 'gate',
      lostPoints: 100,
      summary: g.message,
      fix: g.fix,
    }));
  return Object.freeze({
    schemaVersion: 1 as const,
    profile,
    profileSource,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGates, score, passed),
    hardGates,
    pillars: [dyn.pillar, spec.pillar, pol.pillar],
    topDeductions: rankTopAuditDeductions(gateDeductions, [
      ...dyn.deductions,
      ...spec.deductions,
      ...pol.deductions,
    ]),
  });
};

export const formatSoundGateFailure = (name: string, report: SoundAuditReport): string => {
  const failedGates = report.hardGates.filter((g) => !g.passed).map((g) => g.id);
  const topFixes = report.topDeductions
    .slice(0, 3)
    .map((d) => `${d.metricId}: ${d.summary} -> ${d.fix}`)
    .join(' | ');
  const gateText = failedGates.length > 0 ? ` failedGates=[${failedGates.join(', ')}]` : '';
  return `Sound "${name}" failed quality gate (${report.score}/${report.threshold}, ${report.grade})${gateText}. ${topFixes}`;
};
