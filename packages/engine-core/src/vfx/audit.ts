import { clamp01, round2 } from '@ashfox/internal-contracts';
import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../../library/sdk/spec/look';
import { effectAtlasBytes } from '../../../library/sdk/spec/vfx';
import { length3, sub3 } from '../math/vec3';
import { hexToOklch } from '../textures/oklch';
import type { CompiledVfx, CompiledVfxElement } from './contract';
import { evalScalarLifeCurve } from './particleCurves';
import { vfxParticleLifeAt } from './particleLife';

type VfxAuditMetricId =
  | 'vfx.timingReadability'
  | 'vfx.valueContrast'
  | 'vfx.cleanEnvelope'
  | 'vfx.silhouetteClarity'
  | 'vfx.runtimeBudget';

interface VfxAuditMetric {
  readonly id: VfxAuditMetricId;
  readonly score: number;
  readonly maxScore: number;
  readonly passed: boolean;
  readonly detail: string;
}

interface VfxAuditReport {
  readonly passed: boolean;
  readonly score: number;
  readonly maxScore: number;
  readonly metrics: readonly VfxAuditMetric[];
  readonly hardGateFailures: readonly string[];
}

const sampleElementEnergy = (el: CompiledVfxElement, t: number): number => {
  if (t < el.startTime - 1e-6 || t > el.endTime + 1e-6) return 0;
  const span = Math.max(1e-6, el.endTime - el.startTime);
  const u = clamp01((t - el.startTime) / span);
  const scl = evalScalarLifeCurve(el.scaleCurve, u);
  const alpha = evalScalarLifeCurve(el.alphaCurve, u);
  return Math.max(0, scl * alpha);
};

const evaluateTimingReadability = (compiled: CompiledVfx): VfxAuditMetric => {
  const samples = 24;
  const energies: number[] = [];
  for (let i = 0; i <= samples; i += 1) {
    const t = (compiled.durationSeconds * i) / samples;
    let total = 0;
    for (const el of compiled.elements) total += sampleElementEnergy(el, t);
    for (const burst of compiled.particleBursts) {
      const active = burst.tracks.filter(
        (tr) => vfxParticleLifeAt(tr, t, compiled) !== undefined,
      ).length;
      total += active / Math.max(1, burst.particleCount);
    }
    energies.push(total);
  }
  const peak = Math.max(...energies, 0);
  const mean = energies.reduce((s, v) => s + v, 0) / energies.length;
  const contrastRatio = peak > 1e-4 ? (peak - mean) / peak : 0;
  const scoreRatio =
    compiled.loop === 'loop' ? clamp01(0.7 + contrastRatio) : clamp01(contrastRatio * 2.2);
  const score = round2(20 * scoreRatio);
  const passed = peak > 0.25 && (compiled.loop === 'loop' || contrastRatio >= 0.22);
  return {
    id: 'vfx.timingReadability',
    score,
    maxScore: 20,
    passed,
    detail: `peak=${round2(peak)}, mean=${round2(mean)}, contrast=${round2(contrastRatio)}`,
  };
};

const evaluateValueContrast = (compiled: CompiledVfx): VfxAuditMetric => {
  const core = hexToOklch(compiled.palette.core);
  const mid = hexToOklch(compiled.palette.mid);
  const edge = hexToOklch(compiled.palette.edge);
  const coreOk = core.l >= 0.9;
  const hierarchyOk = core.l - mid.l >= 0.12 && mid.l - edge.l >= 0.12;
  const chromaOk = mid.c >= 0.08;
  const ratio =
    (coreOk ? 0.45 : clamp01(core.l / 0.9) * 0.35) +
    (hierarchyOk ? 0.35 : 0.15) +
    (chromaOk ? 0.2 : 0.05);
  return {
    id: 'vfx.valueContrast',
    score: round2(20 * ratio),
    maxScore: 20,
    passed: coreOk && hierarchyOk && chromaOk,
    detail: `L_core=${round2(core.l)}, L_mid=${round2(mid.l)}, L_edge=${round2(edge.l)}, C_mid=${round2(mid.c)}`,
  };
};

const elementEndValue = (el: CompiledVfxElement, duration: number): number => {
  if (el.endTime < duration - 1e-4) return 0;
  const sclEnd = el.scaleCurve[el.scaleCurve.length - 1]?.value ?? 1;
  const alphaEnd = el.alphaCurve[el.alphaCurve.length - 1]?.value ?? 1;
  return Math.min(sclEnd, alphaEnd);
};

const evaluateCleanEnvelope = (compiled: CompiledVfx): VfxAuditMetric => {
  if (compiled.loop === 'once') {
    const leakyElements = compiled.elements.filter(
      (el) => elementEndValue(el, compiled.durationSeconds) > 0.05,
    );
    const leakyParticles = compiled.particleBursts.some((b) =>
      b.tracks.some((tr) => {
        const last = tr.scale.values[tr.scale.values.length - 1];
        return last !== undefined && Math.max(last[0], last[1], last[2]) > 0.01;
      }),
    );
    const ok = leakyElements.length === 0 && !leakyParticles;
    return {
      id: 'vfx.cleanEnvelope',
      score: ok ? 20 : 6,
      maxScore: 20,
      passed: ok,
      detail: ok ? 'once clip cleanly decays to 0 at end' : 'non-zero element/particle at clip end',
    };
  }
  const ok = compiled.elements.every(
    (el) =>
      Math.abs(sampleElementEnergy(el, 0) - sampleElementEnergy(el, compiled.durationSeconds)) <=
      0.08,
  );
  return {
    id: 'vfx.cleanEnvelope',
    score: ok ? 20 : 8,
    maxScore: 20,
    passed: ok,
    detail: ok ? 'loop element envelopes match at clip boundaries' : 'loop start/end mismatch',
  };
};

const evaluateSilhouetteClarity = (compiled: CompiledVfx): VfxAuditMetric => {
  const kinds = new Set<string>(compiled.elements.map((el) => el.mesh.kind));
  for (const b of compiled.particleBursts) kinds.add(b.particleShape);
  let maxExtent = 0;
  for (const box of [...compiled.elements.map((el) => el.mesh), ...compiled.particleBursts]) {
    maxExtent = Math.max(maxExtent, length3(sub3(box.boundsMax, box.boundsMin)));
  }
  const hasContrastShapes = kinds.size >= 2;
  const hasReadableExtent = maxExtent >= 1.5;
  const score = round2(20 * ((hasContrastShapes ? 0.5 : 0.25) + (hasReadableExtent ? 0.5 : 0.2)));
  return {
    id: 'vfx.silhouetteClarity',
    score,
    maxScore: 20,
    passed: hasContrastShapes && hasReadableExtent,
    detail: `distinctShapes=${kinds.size}, maxExtent=${round2(maxExtent)}`,
  };
};

const evaluateRuntimeBudget = (
  compiled: CompiledVfx,
  budget: LookQualitySpec,
): { readonly metric: VfxAuditMetric; readonly failures: readonly string[] } => {
  const s = compiled.stats;
  const failures: string[] = [];
  if (s.drawCalls > budget.ambientDrawCallsMax) {
    failures.push(`drawCalls ${s.drawCalls} exceeds max ${budget.ambientDrawCallsMax}`);
  }
  const max = effectAtlasBytes(budget);
  if (s.textureBytes > max) failures.push(`textureBytes ${s.textureBytes} exceeds max ${max}`);
  if (s.particleCount > budget.ambientParticlesMax) {
    failures.push(`particleCount ${s.particleCount} exceeds max ${budget.ambientParticlesMax}`);
  }
  const ok = failures.length === 0;
  return {
    metric: {
      id: 'vfx.runtimeBudget',
      score: ok ? 20 : 0,
      maxScore: 20,
      passed: ok,
      detail: `draws=${s.drawCalls}/${budget.ambientDrawCallsMax}, tris=${s.triangles}, atlas=${s.textureBytes}/${max}, particles=${s.particleCount}/${budget.ambientParticlesMax}`,
    },
    failures,
  };
};

export const auditVfx = (
  compiled: CompiledVfx,
  tier: LookQualitySpec = LOOK_QUALITY_TIERS.mobile,
): VfxAuditReport => {
  const m1 = evaluateTimingReadability(compiled);
  const m2 = evaluateValueContrast(compiled);
  const m3 = evaluateCleanEnvelope(compiled);
  const m4 = evaluateSilhouetteClarity(compiled);
  const budgetResult = evaluateRuntimeBudget(compiled, tier);
  const metrics = Object.freeze([m1, m2, m3, m4, budgetResult.metric]);
  const score = round2(metrics.reduce((sum, m) => sum + m.score, 0));
  const passed = budgetResult.failures.length === 0 && metrics.every((m) => m.passed);
  return Object.freeze({
    passed,
    score,
    maxScore: 100,
    metrics,
    hardGateFailures: Object.freeze(budgetResult.failures),
  });
};
