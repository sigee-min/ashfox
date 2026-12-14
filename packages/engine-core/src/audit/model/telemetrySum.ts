import { jointBinding } from '../../model/joint';
import type { AuditModelInput } from '../contract';
import { compareText } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../model/compiled';
import type { AssetAuthoringTelemetry, ChartAuthoringTelemetry } from '../../model/telemetry';

export interface TelemetrySummary {
  readonly chartCount: number;
  readonly totalVisibleTexels: number;
  readonly globalDeltaRatio: number;
  readonly craftedChartRatio: number;
  readonly tonalCoverage: number;
  readonly weightedDistinctRoles: number;
  readonly maxDistinctRoles: number;
  readonly aoTexelRatio: number;
  readonly aoChartRatio: number;
  readonly bareChartIds: readonly string[];
  readonly grainModes: readonly string[];
  readonly tones: readonly string[];
  readonly hasProtectedFocalTexels: boolean;
  readonly avgForwardSymmetry: number;
}

const EMPTY_SUMMARY: TelemetrySummary = {
  chartCount: 0,
  totalVisibleTexels: 0,
  globalDeltaRatio: 0,
  craftedChartRatio: 0,
  tonalCoverage: 0,
  weightedDistinctRoles: 0,
  maxDistinctRoles: 0,
  aoTexelRatio: 0,
  aoChartRatio: 0,
  bareChartIds: [],
  grainModes: [],
  tones: [],
  hasProtectedFocalTexels: false,
  avgForwardSymmetry: 0,
};

interface TelemetryAcc {
  visible: number;
  delta: number;
  ao: number;
  crafted: number;
  aoCharts: number;
  tonalArea: number;
  weightedRoles: number;
  maxDistinctRoles: number;
  hasProtected: boolean;
  symSum: number;
  symCount: number;
  readonly bareChartIds: string[];
  readonly grainSet: Set<string>;
}

const isChartCrafted = (c: ChartAuthoringTelemetry): boolean =>
  c.distinctRoles >= 2 || (c.visibleTexels > 0 && c.authoredDeltaTexels / c.visibleTexels >= 0.12);

const recordChartTelemetry = (
  acc: TelemetryAcc,
  c: ChartAuthoringTelemetry,
  forward: CompiledModel['forward'],
): void => {
  acc.tonalArea += c.tonalArea;
  acc.visible += c.visibleTexels;
  acc.delta += c.authoredDeltaTexels;
  acc.ao += c.aoTexels;
  acc.weightedRoles += c.distinctRoles * c.visibleTexels;
  acc.maxDistinctRoles = Math.max(acc.maxDistinctRoles, c.distinctRoles);
  if (c.aoTexels > 0) acc.aoCharts += 1;
  if (c.protectedTexels > 0) acc.hasProtected = true;
  if (isChartCrafted(c)) acc.crafted += 1;
  else acc.bareChartIds.push(c.id);
  for (const mode of Object.values(c.regionGrainModes)) acc.grainSet.add(mode);
  const sym = c.faceSymmetry[forward] ?? c.faceSymmetry.flat;
  if (sym !== undefined && c.authoredDeltaTexels > 0) {
    acc.symSum += sym;
    acc.symCount += 1;
  }
};

/** Summarize per-chart authoring telemetry across all model textures. */
export const summarizeTelemetry = (
  telemetry: AssetAuthoringTelemetry | undefined,
  forward: CompiledModel['forward'],
): TelemetrySummary => {
  if (telemetry === undefined) return EMPTY_SUMMARY;
  const textures = Object.values(telemetry.textures);
  const charts = textures.flatMap((t) => t.charts);
  const acc: TelemetryAcc = {
    visible: 0,
    delta: 0,
    ao: 0,
    crafted: 0,
    aoCharts: 0,
    tonalArea: 0,
    weightedRoles: 0,
    maxDistinctRoles: 0,
    hasProtected: false,
    symSum: 0,
    symCount: 0,
    bareChartIds: [],
    grainSet: new Set<string>(),
  };
  for (const chart of charts) recordChartTelemetry(acc, chart, forward);
  const n = charts.length;
  return {
    chartCount: n,
    totalVisibleTexels: acc.visible,
    globalDeltaRatio: acc.visible > 0 ? acc.delta / acc.visible : 0,
    craftedChartRatio: n > 0 ? acc.crafted / n : 0,
    tonalCoverage: acc.tonalArea / Math.max(1, acc.visible),
    weightedDistinctRoles: acc.visible > 0 ? acc.weightedRoles / acc.visible : 0,
    maxDistinctRoles: acc.maxDistinctRoles,
    aoTexelRatio: acc.visible > 0 ? acc.ao / acc.visible : 0,
    aoChartRatio: n > 0 ? acc.aoCharts / n : 0,
    bareChartIds: acc.bareChartIds.sort(compareText).slice(0, 6),
    grainModes: [...acc.grainSet].sort(compareText),
    tones: [...new Set(textures.map((t) => t.tone))].sort(compareText),
    hasProtectedFocalTexels: acc.hasProtected,
    avgForwardSymmetry: acc.symCount > 0 ? acc.symSum / acc.symCount : 0,
  };
};

// Solver declarations belong to the audit input, not the exported scene.
export const auditModel = ({ model, telemetry }: AuditModelInput): CompiledModel => {
  if (!telemetry) return model;
  const animations = { ...model.animations };
  for (const [id, purpose] of Object.entries(telemetry.motionPurposes ?? {})) {
    const clip = animations[id];
    if (clip) animations[id] = { ...clip, purpose };
  }
  const nodes = { ...model.scene.nodes };
  for (const binding of telemetry.boneRoles ?? []) {
    const node = nodes[binding.boneId];
    if (node?.kind === 'bone') nodes[node.id] = { ...node, ...jointBinding(binding) };
  }
  return { ...model, animations, scene: { ...model.scene, nodes } };
};
