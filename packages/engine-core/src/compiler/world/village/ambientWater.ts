import { round2 } from '@ashfox/internal-contracts';
import type {
  WorldAmbienceEmitter,
  WorldAmbienceEnclosure,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { AmbienceWaterRule, ResolvedWorldAmbience } from '../ambienceDesign';
import type { WorldHeightfield, WorldRiver, WorldWaterfall } from '../contract';
import { enclosureIndexAt } from './ambientEnclosures';
import { roundPoint } from './ambientShared';
import { collectShorePaths, type ShoreMasks } from './shorePaths';

const RIVER_SAMPLE_STEP_M = 16;
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const simplifyRiver = (points: readonly Vec3[]): readonly Vec3[] => {
  const out = [roundPoint(points[0]!)];
  let last = points[0]!;
  for (const point of points.slice(1, -1)) {
    if (Math.hypot(point[0] - last[0], point[2] - last[2]) < RIVER_SAMPLE_STEP_M) continue;
    out.push(roundPoint(point));
    last = point;
  }
  out.push(roundPoint(points[points.length - 1]!));
  return out;
};

const pathBounds = (points: readonly Vec3[]): { min: Vec3; max: Vec3 } => {
  const min: [number, number, number] = [...points[0]!];
  const max: [number, number, number] = [...min];
  for (const p of points) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], p[axis]);
      max[axis] = Math.max(max[axis], p[axis]);
    }
  }
  return { min, max };
};

const emitPath = (
  rule: AmbienceWaterRule,
  ambience: ResolvedWorldAmbience,
  points: readonly Vec3[],
  seed: string,
  gainScale: number,
): WorldAmbienceEmitter => {
  const fields = {
    preset: rule.preset,
    gainScale,
    seed,
    stageMask: ambience.presets[rule.preset].stageMask,
    enclosure: -1,
  };
  if (rule.shape === 'polyline') return { ...fields, shape: 'polyline', points };
  if (rule.shape === 'box') return { ...fields, shape: 'box', ...pathBounds(points) };
  return { ...fields, shape: 'point', position: points[Math.floor(points.length / 2)]! };
};

const waterfallEmitter = (
  wf: WorldWaterfall,
  ambience: ResolvedWorldAmbience,
  enclosures: readonly WorldAmbienceEnclosure[],
): WorldAmbienceEmitter => {
  const rule = ambience.waterRules.waterfall;
  const seed = `water_waterfall_${wf.id}`;
  const gainScale = round2(clamp(0.85 + wf.drop * 0.05, 0.85, 1.75));
  if (rule.shape !== 'point') {
    return emitPath(rule, ambience, [roundPoint(wf.top), roundPoint(wf.bottom)], seed, gainScale);
  }
  const position = roundPoint([
    (wf.top[0] + wf.bottom[0]) * 0.5,
    wf.bottom[1] + Math.min(2, wf.drop * 0.35),
    (wf.top[2] + wf.bottom[2]) * 0.5,
  ]);
  return {
    preset: rule.preset,
    shape: 'point',
    position,
    gainScale,
    seed,
    stageMask: ambience.presets[rule.preset].stageMask,
    enclosure: enclosureIndexAt(enclosures, position),
  };
};

/** Resolves water ambience geometry from river paths, falls, and the hydrology shoreline masks. */
export const collectWaterAmbienceEmitters = (
  hf: WorldHeightfield,
  rivers: readonly WorldRiver[],
  waterfalls: readonly WorldWaterfall[],
  shoreMasks: ShoreMasks,
  enclosures: readonly WorldAmbienceEnclosure[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const { riverHighFlow, riverLowFlow } = ambience.waterRules;
  for (const river of rivers) {
    if (river.points.length < 2) continue;
    const rule = river.maxFlow >= riverHighFlow.minFlow ? riverHighFlow : riverLowFlow;
    const points = rule.shape === 'polyline' ? simplifyRiver(river.points) : river.points;
    out.push(
      emitPath(
        rule,
        ambience,
        points,
        `water_river_${river.id}`,
        round2(clamp(0.75 + river.width * 0.05, 0.75, 1.45)),
      ),
    );
  }
  for (const wf of waterfalls) out.push(waterfallEmitter(wf, ambience, enclosures));
  for (const { kind, points, seed } of collectShorePaths(hf, shoreMasks)) {
    out.push(emitPath(ambience.waterRules[kind], ambience, points, seed, 1));
  }
};
