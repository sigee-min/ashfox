import { forEachRect, wrapIndex } from '../../rasterKernel';
import {
  readBoundedRatio,
  readEnumOption,
  readInteger,
  readTexelVector,
  requireBudget,
  type PaintProperty,
} from './textureBinding';
import { coherentValue } from './textureGrain';
import {
  boxSurfacePoint,
  fill,
  forEachMutableRampTexel,
  paint,
  readRampRoleId,
  shiftRampTone,
  type PaintTone,
  type PatternApplyCtx,
  type TextureRegion,
} from './textureRaster';

// ── Procedural patterns: single PATTERN_OPS dispatch ─────────────────────────────────────────

const AXES = ['u', 'v', 'x', 'y', 'z'] as const;

const patInt = (
  { entries, context }: PatternApplyCtx,
  key: string,
  fb: number,
  lo: number,
  hi: number,
  msg: string,
): number | null => {
  const entry = entries.get(key);
  if (entry === undefined) return fb;
  const val = readInteger(entry.value, context, 'texel', entry.span);
  return val === null || val < BigInt(lo) || val > BigInt(hi)
    ? context.report.fail(entry.value.span, 'asset.texture.invalid-pattern', msg)
    : Number(val);
};

const patBudget = (
  p: PatternApplyCtx,
  targets: readonly { readonly width: number; readonly height: number }[],
  cost: number,
  msg: string,
) => requireBudget(targets, cost, p.statement.span, msg, p.context.report);

const collectBorderBands = (
  regions: readonly TextureRegion[],
  trim: number,
  edges: 'all' | 'top' | 'bottom' | 'sides',
) => {
  const skipCap = regions.length > 1 && edges !== 'all';
  const bands: { x: number; y: number; width: number; height: number }[] = [];
  for (const reg of regions) {
    if (skipCap && (reg.direction === 'up' || reg.direction === 'down')) continue;
    const { x, y, width, height } = reg;
    const caps = height > (edges === 'all' ? 2 * trim : trim);
    if (caps && (edges === 'all' || edges === 'top')) bands.push({ x, y, width, height: trim });
    if (caps && (edges === 'all' || edges === 'bottom'))
      bands.push({ x, y: y + height - trim, width, height: trim });
    if (width > 2 * trim && (edges === 'all' || edges === 'sides')) {
      const inset = edges === 'all' && caps ? trim : 0;
      const side = { y: y + inset, width: trim, height: height - 2 * inset };
      bands.push({ x, ...side }, { x: x + width - trim, ...side });
    }
  }
  return bands;
};

const applyBorderPattern = (p: PatternApplyCtx): boolean => {
  const { statement, entries, regions, palette, context, grid } = p;
  const { report } = context;
  const paintProp = entries.get('paint');
  if (!paintProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Border pattern requires a paint role.',
    );
  const id = readRampRoleId(paintProp, palette, grid, report);
  const trim = patInt(p, 'width', 1, 1, 16, 'Border width must be between 1px and 16px.');
  const edges = readEnumOption(
    entries.get('edges'),
    ['all', 'top', 'bottom', 'sides'] as const,
    'all',
    'Border edges must be all, top, bottom, or sides.',
    report,
  );
  if (id === null || trim === null || edges === null) return false;
  const bands = collectBorderBands(regions, trim, edges);
  if (!patBudget(p, bands, 1, 'Border pattern exceeds the bounded work budget.')) return false;
  for (const band of bands) fill(grid, band.x, band.y, band.width, band.height, id, 2);
  return true;
};

const applyStripePattern = (p: PatternApplyCtx): boolean => {
  const { statement, entries, regions, palette, context, grid } = p;
  const { report } = context;
  const paintProp = entries.get('paint');
  const axisProp = entries.get('axis');
  const periodProp = entries.get('period');
  if (!paintProp || !axisProp || !periodProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Stripe pattern requires paint, axis, and period.',
    );
  const axis = readEnumOption(axisProp, AXES, 'u', 'Stripe axis must be u, v, x, y, or z.', report);
  const id = readRampRoleId(paintProp, palette, grid, report);
  const period = patInt(p, 'period', 4, 2, 128, 'Stripe period must be between 2px and 128px.');
  const width = patInt(p, 'width', 1, 1, 64, 'Stripe width must be between 1px and 64px.');
  const phaseProp = entries.get('phase');
  const rawPhase = phaseProp ? readInteger(phaseProp.value, context, 'plain', phaseProp.span) : 0n;
  if (axis === null || id === null || period === null || width === null || rawPhase === null)
    return false;
  if (width >= period)
    return report.reject(
      statement.span,
      'asset.texture.invalid-pattern',
      'Stripe width must be smaller than period.',
    );
  if (!patBudget(p, regions, 2, 'Stripe pattern exceeds the bounded work budget.')) return false;
  const mod = BigInt(period);
  const phase = Number(((rawPhase % mod) + mod) % mod);
  const axisIdx = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  for (const reg of regions)
    forEachRect(reg.x, reg.y, reg.width, reg.height, grid.width, (x, y) => {
      const coord =
        axis === 'u' ? x : axis === 'v' ? y : Math.floor(boxSurfacePoint(reg, x, y)[axisIdx]!);
      if (wrapIndex(coord + phase, period) < width) paint(grid, reg.x + x, reg.y + y, id, 2);
    });
  return true;
};

const applyEdgePattern = (p: PatternApplyCtx): boolean => {
  const { entries, regions, context, grid } = p;
  const strength = readBoundedRatio(entries.get('strength'), 0.75, 'Edge strength', context);
  const width = patInt(p, 'width', 1, 1, 4, 'Edge width must be 1px..4px.');
  const mode = readEnumOption(
    entries.get('mode'),
    ['highlight', 'wear', 'both'] as const,
    'both',
    'Edge mode must be highlight, wear, or both.',
    context.report,
  );
  if (strength === null || width === null || mode === null) return false;
  if (!patBudget(p, regions, 2, 'Edge pattern exceeds bounded work budget.')) return false;
  const depth = Math.ceil(width * strength);
  if (depth) {
    const eligible = regions.filter((reg) => reg.width >= 3 && reg.height >= 3);
    forEachMutableRampTexel(grid, eligible, (reg, x, y, idx, rid) => {
      const { width: w, height: h } = reg;
      const delta =
        (y < depth || (x < depth && y < h - depth)) && mode !== 'wear'
          ? 1
          : (y >= h - depth || (x >= w - depth && y >= depth)) && mode !== 'highlight'
            ? -1
            : 0;
      if (delta !== 0) shiftRampTone(grid, reg, x, y, idx, rid, delta);
    });
  }
  return true;
};

const computeGradientRatio = (
  p: PatternApplyCtx,
  region: TextureRegion,
  axis: (typeof AXES)[number],
  space: 'local' | 'model',
  x: number,
  y: number,
): number => {
  if (axis === 'u') return region.width <= 1 ? 0.5 : x / (region.width - 1);
  if (axis === 'v') return region.height <= 1 ? 0.5 : y / (region.height - 1);
  const idx: 0 | 1 | 2 = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  if (space !== 'model' || p.scene === undefined) {
    const point = boxSurfacePoint(region, x, y);
    const span = region.boxSize
      ? region.boxSize[idx]!
      : (idx === 1 ? region.height : region.width) / (region.density ?? 1);
    return span <= 0 ? 0.5 : Math.max(0, Math.min(1, point[idx]! / span));
  }
  const [min, max] = [p.scene.boundsMin[idx]!, p.scene.boundsMax[idx]!];
  return max <= min
    ? 0.5
    : Math.max(
        0,
        Math.min(1, (p.scene.worldPointFor(p.chartKey, region, x, y)[idx]! - min) / (max - min)),
      );
};

interface GradientStop {
  readonly id: number;
  readonly tone: PaintTone;
}

const paintGradientRegion = (
  p: PatternApplyCtx,
  reg: TextureRegion,
  axis: (typeof AXES)[number],
  space: 'local' | 'model',
  from: GradientStop | null,
  to: GradientStop,
  soft: number,
  sides: Uint8Array | null,
): void => {
  const { grid } = p;
  if (sides === null) {
    const startTone = from?.tone ?? 2;
    const invSpan = 1 / (0.5 + soft * 0.5);
    forEachRect(reg.x, reg.y, reg.width, reg.height, grid.width, (x, y) => {
      const t = computeGradientRatio(p, reg, axis, space, x, y);
      const ratio = Math.max(0, Math.min(1, (t - 0.5) * invSpan + 0.5));
      paint(
        grid,
        reg.x + x,
        reg.y + y,
        to.id,
        Math.round(startTone + ratio * (to.tone - startTone)) as PaintTone,
      );
    });
    return;
  }
  const band = Math.max(0.06, soft * 0.35);
  forEachRect(reg.x, reg.y, reg.width, reg.height, grid.width, (x, y, idx) => {
    const t = computeGradientRatio(p, reg, axis, space, x, y);
    const lower = t < 0.5;
    const stop = lower ? from : to;
    if (!stop) {
      sides[idx] = 1;
      return;
    }
    const tone = Math.abs(t - 0.5) < band && stop.tone === 2 ? (lower ? 3 : 1) : stop.tone;
    paint(grid, reg.x + x, reg.y + y, stop.id, tone);
    sides[idx] = lower ? 1 : 2;
  });
};

const applyGradientPattern = (p: PatternApplyCtx): boolean => {
  const { statement, entries, regions, palette, context, grid } = p;
  const { report } = context;
  const toProp = entries.get('to');
  const fromProp = entries.get('from');
  const axisProp = entries.get('axis');
  if (!toProp || !axisProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Gradient pattern requires to and axis properties.',
    );
  const axis = readEnumOption(
    axisProp,
    AXES,
    'u',
    'Gradient axis must be u, v, x, y, or z.',
    report,
  );
  const space = readEnumOption(
    entries.get('space'),
    ['local', 'model'] as const,
    'local',
    'Gradient space must be local or model.',
    report,
  );
  const soft = readBoundedRatio(entries.get('soft'), 0.25, 'Gradient soft', context);
  if (axis === null || space === null || soft === null) return false;
  const toId = readRampRoleId(toProp, palette, grid, report);
  const fromId = fromProp ? readRampRoleId(fromProp, palette, grid, report) : -1;
  if (toId === null || fromId === null) return false;
  const to: GradientStop = { id: toId, tone: (toProp as PaintProperty).fillTone ?? 2 };
  const from: GradientStop | null = fromProp
    ? { id: fromId, tone: (fromProp as PaintProperty).fillTone ?? 2 }
    : null;
  if (!patBudget(p, regions, 4, 'Texture gradient exceeds the bounded work budget.')) return false;
  const sides =
    to.tone !== 2 && (!from || from.id === to.id)
      ? null
      : (grid.gradientSide ??= new Uint8Array(grid.values.length));
  for (const reg of regions) paintGradientRegion(p, reg, axis, space, from, to, soft, sides);
  return true;
};

const applyBlotchPattern = (p: PatternApplyCtx): boolean => {
  const { statement, entries, regions, palette, context, grid } = p;
  const { report } = context;
  const paintProp = entries.get('paint');
  const densityProp = entries.get('density');
  if (!paintProp || !densityProp)
    return report.reject(
      statement.span,
      'asset.texture.missing-property',
      'Blotch pattern is incomplete.',
    );
  const id = readRampRoleId(paintProp, palette, grid, report);
  const scaleProp = entries.get('scale');
  const scaleVec = scaleProp
    ? readTexelVector(scaleProp.value, context, 3, scaleProp.span)
    : [1, 1, 1];
  const densityEval = context.evaluate(densityProp.value, 'ratio');
  const densityValue =
    densityEval?.kind === 'number' &&
    densityEval.value.unit === 'ratio' &&
    densityEval.value.denominator > 0n
      ? densityEval.value
      : report.fail(
          densityProp.value.span ?? densityProp.span,
          'asset.texture.invalid-ratio',
          'Pattern density requires a ratio.',
        );
  const phaseProp = entries.get('phase');
  const phaseValue = phaseProp
    ? readInteger(phaseProp.value, context, 'plain', phaseProp.span)
    : 0n;
  if (id === null || !scaleVec || !densityValue || phaseValue === null) return false;
  const scale: readonly [number, number, number] = [scaleVec[0]!, scaleVec[1]!, scaleVec[2]!];
  if (
    !scale.every((v) => v >= 1 && v <= 128) ||
    phaseValue < 0n ||
    phaseValue > 0xffffffffn ||
    densityValue.numerator < 0n ||
    densityValue.numerator > densityValue.denominator
  )
    return report.reject(
      statement.span,
      'asset.texture.invalid-pattern',
      'Blotch settings are outside their closed bounds.',
    );
  if (!patBudget(p, regions, 8, 'Texture pattern samples exceed the bounded work budget.'))
    return false;
  const phase = Number(phaseValue);
  const threshold = Number((densityValue.numerator * 0x100000000n) / densityValue.denominator);
  if (densityValue.numerator > 0n && threshold > 0)
    for (const r of regions)
      forEachRect(r.x, r.y, r.width, r.height, grid.width, (x, y) => {
        if (coherentValue(r.pointAt(x, y), scale, phase, 0) < threshold)
          paint(grid, r.x + x, r.y + y, id, 2);
      });
  return true;
};

const PATTERN_OPS: Readonly<
  Record<Exclude<PatternApplyCtx['statement']['algorithm'], 'ao'>, (p: PatternApplyCtx) => boolean>
> = {
  gradient: applyGradientPattern,
  border: applyBorderPattern,
  stripe: applyStripePattern,
  edge: applyEdgePattern,
  blotch: applyBlotchPattern,
};

export const dispatchPattern = (
  algorithm: Exclude<PatternApplyCtx['statement']['algorithm'], 'ao'>,
  p: PatternApplyCtx,
): boolean =>
  (Object.hasOwn(PATTERN_OPS, algorithm) ? PATTERN_OPS[algorithm] : PATTERN_OPS.blotch)(p);
