import {
  DEFAULT_AUDIT_THRESHOLD,
  gradeForAudit,
  rankTopAuditDeductions,
  type AuditGateResultShape,
  type AuditReportShape,
} from '@ashfox/internal-contracts';
import type { ScoringData, SoundProduct } from './contract';
import { fail } from './validate';
import { analyzeSoundProducts, type AnalyzedVariant, type SoundAnalysis } from './soundVariants';
import {
  evaluateDynamics,
  evaluatePolish,
  evaluateSpectrum,
  isSpectrallyClean,
  type SoundAuditDeduction,
  type SoundAuditPillarReport,
} from './auditScoring';

type SoundGateId =
  | 'audible_headroom'
  | 'no_dc_offset'
  | 'bounded_silence'
  | 'onset'
  | 'decay'
  | 'spectral_flatness'
  | 'transient_punch'
  | 'spectral_non_trivial'
  | 'spectral_presence'
  | 'spectral_cleanliness'
  | 'loop_continuity'
  | 'stereo_phase'
  | 'variant_distinctness';

type SoundAuditGateResult = AuditGateResultShape<SoundGateId>;

export type SoundAuditReport = AuditReportShape<
  string,
  SoundAuditGateResult,
  SoundAuditPillarReport,
  SoundAuditDeduction
>;

const variantGate = (
  id: SoundGateId,
  samples: readonly AnalyzedVariant[],
  ok: (sample: AnalyzedVariant) => boolean,
  okMessage: string,
  failMessage: (sample: AnalyzedVariant) => string,
  fix: string,
): SoundAuditGateResult => {
  const bad = samples.find((s) => !ok(s));
  return { id, passed: !bad, message: bad ? failMessage(bad) : okMessage, fix };
};

const evaluateGates = (
  m: SoundAnalysis,
  profile: string,
  b: ScoringData,
): readonly SoundAuditGateResult[] => {
  const samples = m.variants;
  const isLoop = samples[0]!.product.playback.kind === 'loop';
  const rangeGate = (
    id: SoundGateId,
    metric: 'onsetSeconds' | 'decaySeconds' | 'presence3kRatio' | 'spectralFlatness',
    [low, high]: readonly [number, number],
    label: string,
    fix: string,
  ) => {
    const time = metric === 'onsetSeconds' || metric === 'decaySeconds';
    const format = (v: number) =>
      time ? `${(v * 1000).toFixed(2)}ms` : `${+(v * 100).toPrecision(3)}%`;
    const detail = (s: AnalyzedVariant) =>
      `${label} ${format(s.metrics[metric])}, ${profile} range ${format(low)}..${format(high)}.`;
    return variantGate(
      id,
      samples,
      ({ metrics }) => metrics[metric] >= low && metrics[metric] <= high,
      detail(samples[0]!),
      (s) => `Variant "${s.product.variant}" ${detail(s)}`,
      fix,
    );
  };
  const crestFloor = isLoop ? 2.5 : b.crestFloor;
  const distinctOk = samples.length < 2 || m.variantDistinctness >= 0.002;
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
    ...(isLoop
      ? []
      : [
          rangeGate(
            'onset',
            'onsetSeconds',
            b.onset,
            'Onset',
            'Check the start time and attack against the intended gesture.',
          ),
          rangeGate(
            'decay',
            'decaySeconds',
            b.decay,
            'Decay',
            'Check damping, envelope release and late reflections.',
          ),
        ]),
    variantGate(
      'transient_punch',
      samples,
      (s) => s.metrics.crestDb >= crestFloor,
      `Crest ${m.crestDb.toFixed(1)}dB >= ${crestFloor.toFixed(1)}dB.`,
      (s) =>
        `Variant "${s.product.variant}" weak transient punch (crest=${s.metrics.crestDb.toFixed(1)}dB < ${crestFloor.toFixed(1)}dB).`,
      'Increase transient snap, punch, or dynamic contrast so crest factor meets profile floor.',
    ),
    variantGate(
      'spectral_non_trivial',
      samples,
      (s) => s.metrics.spectralEntropy >= 0.14 || s.metrics.spectralFlux >= 0.06,
      `Entropy ${m.spectralEntropy.toFixed(2)}, flux ${m.spectralFlux.toFixed(2)}.`,
      (s) =>
        `Variant "${s.product.variant}" trivial static tone (entropy=${s.metrics.spectralEntropy.toFixed(2)}, flux=${s.metrics.spectralFlux.toFixed(2)}).`,
      'Check harmonic content and pitch or filter motion.',
    ),
    rangeGate(
      'spectral_presence',
      'presence3kRatio',
      b.presence,
      'Energy above 3 kHz',
      'Check source bandwidth, filtering and material damping.',
    ),
    rangeGate(
      'spectral_flatness',
      'spectralFlatness',
      b.flatness,
      'Spectral flatness',
      'Check the balance between resonances and broadband texture.',
    ),
    variantGate(
      'spectral_cleanliness',
      samples,
      (s) => isSpectrallyClean(b, { ...s.metrics, variantDistinctness: m.variantDistinctness }),
      `HF clean (high=${(m.highRatio * 100).toFixed(1)}%, ultra=${(m.ultraHighRatio * 100).toFixed(1)}%, screech=${m.tonalScreech.toFixed(2)}).`,
      (s) => {
        const sm = s.metrics;
        return `Variant "${s.product.variant}" exceeds ${profile} HF/screech budget (ultra=${(sm.ultraHighRatio * 100).toFixed(1)}%<=${(b.ultraHighCap * 100).toFixed(1)}%, high=${(sm.highRatio * 100).toFixed(1)}%<=${(b.highCap * 100).toFixed(0)}%, harsh=${(sm.harshnessRatio * 100).toFixed(1)}%<=${(b.harshCap * 100).toFixed(0)}%, screech=${sm.tonalScreech.toFixed(2)}<=${b.screechCap.toFixed(2)}).`;
      },
      'Tame >12kHz ultrasonic energy, balance 6-12kHz air, damp narrowband >3kHz ringing/aliasing, or reduce 2.5-5kHz congestion.',
    ),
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
    {
      id: 'variant_distinctness',
      passed: distinctOk,
      message: distinctOk
        ? `Variant delta ${m.variantDistinctness.toFixed(3)}.`
        : 'Declared variants produce identical waveforms.',
      fix: 'Vary pitch, timing, gain or duration across variants.',
    },
  ];
};

export const evaluateSoundQuality = (
  products: readonly SoundProduct[],
  options?: { readonly threshold?: number },
): SoundAuditReport => evaluateSoundAnalysis(analyzeSoundProducts(products), options);

export const evaluateSoundAnalysis = (
  metrics: SoundAnalysis,
  options: { readonly threshold?: number } = {},
): SoundAuditReport => {
  const { profile, scoring, unscored } = metrics.products[0]!;
  if (!scoring) return fail('audit', `not scored: ${unscored}`);
  const threshold = options.threshold ?? DEFAULT_AUDIT_THRESHOLD;
  const hardGates = evaluateGates(metrics, profile, scoring);
  const dyn = evaluateDynamics(scoring, metrics);
  const spec = evaluateSpectrum(scoring, metrics);
  const pol = evaluatePolish(metrics.products, scoring, metrics);
  const score = Math.max(
    0,
    Math.min(100, Math.round(dyn.pillar.score + spec.pillar.score + pol.pillar.score)),
  );
  const allGates = hardGates.every((g) => g.passed);
  const passed = allGates && score >= threshold;
  return Object.freeze({
    schemaVersion: 1 as const,
    profile,
    threshold,
    passed,
    score,
    grade: gradeForAudit(allGates, score, passed, threshold),
    hardGates,
    pillars: [dyn.pillar, spec.pillar, pol.pillar],
    topDeductions: rankTopAuditDeductions(
      hardGates
        .filter((g) => !g.passed)
        .map((g) => ({
          metricId: `gate.${g.id}`,
          pillar: 'gate' as const,
          lostPoints: 100,
          summary: g.message,
          fix: g.fix,
        })),
      [...dyn.deductions, ...spec.deductions, ...pol.deductions],
    ),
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
