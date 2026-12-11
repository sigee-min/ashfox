import { auditSubmetric, round2, type AuditSubmetricShape } from '@ashfox/internal-contracts';
import type {
  StructureAuditDeduction,
  StructureAuditPillar,
} from '../../compiler/structure/contract';

interface StructureScoreSpec {
  readonly metric: AuditSubmetricShape;
  readonly fix: string;
}

export const structureScoreSpec = (
  id: string,
  label: string,
  ratio: number,
  maxScore: number,
  value: number,
  target: number,
  detail: string,
  fix: string,
): StructureScoreSpec => ({
  metric: auditSubmetric(id, label, ratio, maxScore, value, target, detail),
  fix,
});

export const scoreStructureSpecs = (
  pillar: StructureAuditPillar['id'],
  specs: readonly StructureScoreSpec[],
): {
  readonly score: number;
  readonly metrics: readonly AuditSubmetricShape[];
  readonly deductions: readonly StructureAuditDeduction[];
} => {
  const metrics: AuditSubmetricShape[] = [];
  const deductions: StructureAuditDeduction[] = [];
  let score = 0;
  for (const { metric, fix } of specs) {
    metrics.push(metric);
    score += metric.score;
    const lostPoints = round2(metric.maxScore - metric.score);
    if (lostPoints > 0.25) {
      deductions.push({
        metricId: metric.id,
        pillar,
        lostPoints,
        summary: `${metric.label}: ${metric.detail}`,
        targets: [],
        fix,
      });
    }
  }
  return { score: round2(score), metrics, deductions };
};
