import type {
  ProgramProperty,
  ProgramTextureChart,
} from '../../../../project/program/syntax/contract';
import { modelSchemas } from '../../../../project/program/syntax/modelSchema';

import {
  TextureReporter,
  propertyIssue,
  TextureExpressionContext,
  properties,
  readInteger,
  readBoundedRatio,
} from './contract';
import { PaletteRole, readRole, PaintProperty } from './palette';
import {
  PaintTone,
  TextureRegion,
  PaintGrid,
  TextureSceneContext,
  boxSurfacePoint,
  roleId,
  paint,
  fill,
  sampleBudget,
} from './raster';

// ── Procedural patterns: border, stripe, edge, gradient ──────────────────────────────────────

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;
type BorderEdges = 'all' | 'top' | 'bottom' | 'sides';
type StripeAxis = 'u' | 'v' | 'x' | 'y' | 'z';
type EdgeMode = 'highlight' | 'wear' | 'both';
type GradientSpace = 'local' | 'model';

const BORDER_EDGES = new Set<string>(['all', 'top', 'bottom', 'sides']);
const AXES = ['u', 'v', 'x', 'y', 'z'] as const;
const AXIS_SET = new Set<string>(AXES);
const EDGE_MODES = new Set<string>(['highlight', 'wear', 'both']);
const GRADIENT_SPACES = ['local', 'model'] as const;

const readTexelInt = (
  entry: ProgramProperty | undefined,
  fallback: number,
  min: number,
  max: number,
  context: TextureExpressionContext,
  report: TextureReporter,
  label: string,
): number | null => {
  if (entry === undefined) return fallback;
  const val = readInteger(
    entry.value,
    context,
    'texel',
    report.path,
    propertyIssue(report),
    entry.span,
  );
  if (val === null || val < BigInt(min) || val > BigInt(max)) {
    report.report(
      entry.value.span,
      'asset.texture.invalid-pattern',
      `${label} must be between ${min}px and ${max}px.`,
    );
    return null;
  }
  return Number(val);
};

const borderBands = (
  { x, y, width, height }: TextureRegion,
  trim: number,
  edges: BorderEdges,
): Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>[] => {
  const bands: Pick<TextureRegion, 'x' | 'y' | 'width' | 'height'>[] = [];
  const caps = height > (edges === 'all' ? 2 * trim : trim);
  if (caps && (edges === 'all' || edges === 'top')) bands.push({ x, y, width, height: trim });
  if (caps && (edges === 'all' || edges === 'bottom')) {
    bands.push({ x, y: y + height - trim, width, height: trim });
  }
  if (width > 2 * trim && (edges === 'all' || edges === 'sides')) {
    const inset = edges === 'all' && caps ? trim : 0;
    const side = { y: y + inset, width: trim, height: height - 2 * inset };
    bands.push({ x, ...side }, { x: x + width - trim, ...side });
  }
  return bands;
};

const readBorderEdges = (
  edgesProp: ProgramProperty | undefined,
  report: TextureReporter,
): BorderEdges | null => {
  if (edgesProp === undefined) return 'all';
  if (edgesProp.value.kind === 'name' && BORDER_EDGES.has(edgesProp.value.value)) {
    return edgesProp.value.value as BorderEdges;
  }
  report.report(
    edgesProp.value.span,
    'asset.texture.invalid-pattern',
    'Border edges must be all, top, bottom, or sides.',
  );
  return null;
};

export const applyBorderPattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.border!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return false;
  const paintProp = entries.get('paint');
  if (paintProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Border pattern requires a paint role.',
    );
    return false;
  }
  const role = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  const width = readTexelInt(entries.get('width'), 1, 1, 16, context, report, 'Border width');
  const edges = readBorderEdges(entries.get('edges'), report);
  if (id === null || width === null || edges === null) return false;
  const skipCap = regions.length > 1 && edges !== 'all';
  const bands = regions.flatMap((region) =>
    skipCap && (region.direction === 'up' || region.direction === 'down')
      ? []
      : borderBands(region, width, edges),
  );
  if (sampleBudget(bands, 1) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Border pattern exceeds the bounded work budget.',
    );
    return false;
  }
  for (const band of bands) fill(grid, band.x, band.y, band.width, band.height, id, 2);
  return true;
};

interface StripeConfig {
  readonly roleId: number;
  readonly axis: StripeAxis;
  readonly period: number;
  readonly width: number;
  readonly phase: number;
}

const readStripeConfig = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): StripeConfig | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.stripe!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const paintProp = entries.get('paint');
  const axisProp = entries.get('axis');
  const periodProp = entries.get('period');
  if (paintProp === undefined || axisProp === undefined || periodProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Stripe pattern requires paint, axis, and period.',
    );
    return null;
  }
  const axis =
    axisProp.value.kind === 'name' && AXIS_SET.has(axisProp.value.value)
      ? (axisProp.value.value as StripeAxis)
      : null;
  if (axis === null) {
    report.report(
      axisProp.value.span,
      'asset.texture.invalid-pattern',
      'Stripe axis must be u, v, x, y, or z.',
    );
  }
  const role = readRole(
    paintProp.value,
    palette,
    true,
    report.path,
    propertyIssue(report),
    paintProp.span,
  );
  const id = role === null ? null : roleId(grid, role.name);
  const period = readTexelInt(periodProp, 4, 2, 128, context, report, 'Stripe period');
  const width = readTexelInt(entries.get('width'), 1, 1, 64, context, report, 'Stripe width');
  const phaseProp = entries.get('phase');
  const phase =
    phaseProp === undefined
      ? 0n
      : readInteger(
          phaseProp.value,
          context,
          'plain',
          report.path,
          propertyIssue(report),
          phaseProp.span,
        );
  if (axis === null || id === null || period === null || width === null || phase === null)
    return null;
  if (width >= period) {
    report.report(
      statement.span,
      'asset.texture.invalid-pattern',
      'Stripe width must be smaller than period.',
    );
    return null;
  }
  const modulus = BigInt(period);
  return {
    roleId: id,
    axis,
    period,
    width,
    phase: Number(((phase % modulus) + modulus) % modulus),
  };
};

const stripeCoord = (region: TextureRegion, axis: StripeAxis, x: number, y: number): number => {
  if (axis === 'u') return x;
  if (axis === 'v') return y;
  return Math.floor(boxSurfacePoint(region, x, y)[axis === 'x' ? 0 : axis === 'y' ? 1 : 2]!);
};

const paintStripeRegion = (grid: PaintGrid, region: TextureRegion, cfg: StripeConfig): void => {
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const coord = stripeCoord(region, cfg.axis, x, y) + cfg.phase;
      const mod = ((coord % cfg.period) + cfg.period) % cfg.period;
      if (mod < cfg.width) paint(grid, region.x + x, region.y + y, cfg.roleId, 2);
    }
  }
};

export const applyStripePattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const cfg = readStripeConfig(statement, palette, context, grid, report);
  if (cfg === null) return false;
  if (sampleBudget(regions, 2) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Stripe pattern exceeds the bounded work budget.',
    );
    return false;
  }
  for (const region of regions) paintStripeRegion(grid, region, cfg);
  return true;
};

const edgeDeltaAt = (
  x: number,
  y: number,
  w: number,
  h: number,
  width: number,
  mode: EdgeMode,
): number => {
  const topOrLeft = y < width || (x < width && y < h - width);
  const bottomOrRight = y >= h - width || (x >= w - width && y >= width);
  if (!topOrLeft && !bottomOrRight) return 0;
  if (topOrLeft && mode !== 'wear') return 1;
  if (bottomOrRight && mode !== 'highlight') return -1;
  return 0;
};

const applyRegionEdge = (
  grid: PaintGrid,
  region: TextureRegion,
  depth: number,
  mode: EdgeMode,
): void => {
  if (region.width < 3 || region.height < 3) return;
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const idx = (region.y + y) * grid.width + region.x + x;
      if (grid.fixed[idx] !== 0) continue;
      const rid = grid.values[idx]!;
      if (grid.roles[rid]?.kind !== 'ramp') continue;
      const delta = edgeDeltaAt(x, y, region.width, region.height, depth, mode);
      if (delta !== 0) {
        paint(
          grid,
          region.x + x,
          region.y + y,
          rid,
          Math.max(0, Math.min(4, grid.tones[idx]! + delta)) as PaintTone,
        );
      }
    }
  }
};

const readEdgeWidthAndMode = (
  entries: ReadonlyMap<string, ProgramProperty>,
  context: TextureExpressionContext,
  report: TextureReporter,
): Readonly<{ readonly width: number; readonly mode: EdgeMode }> | null => {
  const widthProp = entries.get('width');
  let width: number | null = 1;
  if (widthProp !== undefined) {
    const val = readInteger(
      widthProp.value,
      context,
      'texel',
      report.path,
      propertyIssue(report),
      widthProp.span,
    );
    if (val === null || val < 1n || val > 4n) {
      report.report(
        widthProp.value.span,
        'asset.texture.invalid-pattern',
        'Edge width must be 1px..4px.',
      );
      width = null;
    } else width = Number(val);
  }
  const modeProp = entries.get('mode');
  let mode: EdgeMode | null = 'both';
  if (modeProp !== undefined) {
    if (modeProp.value.kind === 'name' && EDGE_MODES.has(modeProp.value.value)) {
      mode = modeProp.value.value as EdgeMode;
    } else {
      report.report(
        modeProp.value.span,
        'asset.texture.invalid-pattern',
        'Edge mode must be highlight, wear, or both.',
      );
      mode = null;
    }
  }
  return width === null || mode === null ? null : { width, mode };
};

export const applyEdgePattern = (
  statement: PatternStatement,
  regions: readonly TextureRegion[],
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): boolean => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.edge!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return false;
  const strength = readBoundedRatio(
    entries.get('strength'),
    0.75,
    'Edge strength',
    context,
    report,
  );
  const wm = readEdgeWidthAndMode(entries, context, report);
  if (wm === null || strength === null) return false;
  if (sampleBudget(regions, 2) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Edge pattern exceeds bounded work budget.',
    );
    return false;
  }
  const depth = Math.ceil(wm.width * strength);
  if (depth) for (const region of regions) applyRegionEdge(grid, region, depth, wm.mode);
  return true;
};

interface GradientStop {
  readonly id: number;
  readonly tone: PaintTone;
}

interface GradientSpec {
  readonly from: GradientStop | null;
  readonly to: GradientStop;
  readonly axis: StripeAxis;
  readonly space: GradientSpace;
  readonly soft: number;
}

const computeLocalAxisRatio = (
  region: TextureRegion,
  idx: 0 | 1 | 2,
  x: number,
  y: number,
): number => {
  const point = boxSurfacePoint(region, x, y);
  const d = region.density ?? 1;
  const span = region.boxSize
    ? region.boxSize[idx]!
    : (idx === 1 ? region.height : region.width) / d;
  return span <= 0 ? 0.5 : Math.max(0, Math.min(1, point[idx]! / span));
};

const computeGradientRatio = (
  chartId: string,
  region: TextureRegion,
  axis: StripeAxis,
  space: GradientSpace,
  x: number,
  y: number,
  scene: TextureSceneContext | undefined,
): number => {
  if (axis === 'u') return region.width <= 1 ? 0.5 : x / (region.width - 1);
  if (axis === 'v') return region.height <= 1 ? 0.5 : y / (region.height - 1);
  const idx: 0 | 1 | 2 = axis === 'x' ? 0 : axis === 'y' ? 1 : 2;
  if (space === 'model' && scene !== undefined) {
    const min = scene.boundsMin[idx]!;
    const max = scene.boundsMax[idx]!;
    if (max <= min) return 0.5;
    const worldPoint = scene.worldPointFor(chartId, region, x, y);
    return Math.max(0, Math.min(1, (worldPoint[idx]! - min) / (max - min)));
  }
  return computeLocalAxisRatio(region, idx, x, y);
};

const paintGradientTexel = (
  grid: PaintGrid,
  chartId: string,
  region: TextureRegion,
  x: number,
  y: number,
  spec: GradientSpec,
  band: number,
  scene: TextureSceneContext | undefined,
): void => {
  const t = computeGradientRatio(chartId, region, spec.axis, spec.space, x, y, scene);
  const { from, to } = spec;
  if (to.tone !== 2 && (!from || from.id === to.id)) {
    const start = from?.tone ?? 2;
    const ratio = Math.max(0, Math.min(1, (t - 0.5) / (0.5 + spec.soft * 0.5) + 0.5));
    paint(
      grid,
      region.x + x,
      region.y + y,
      to.id,
      Math.round(start + ratio * (to.tone - start)) as PaintTone,
    );
    return;
  }
  const stop = t < 0.5 ? from : to;
  const sides = (grid.gradientSide ??= new Uint8Array(grid.values.length));
  const index = (region.y + y) * grid.width + region.x + x;
  if (!stop) {
    sides[index] = 1;
    return;
  }
  const middle = Math.abs(t - 0.5) < band && stop.tone === 2;
  paint(grid, region.x + x, region.y + y, stop.id, middle ? (t < 0.5 ? 3 : 1) : stop.tone);
  sides[index] = t < 0.5 ? 1 : 2;
};

const readGradientStop = (
  grid: PaintGrid,
  prop: PaintProperty,
  palette: ReadonlyMap<string, PaletteRole>,
  report: TextureReporter,
): GradientStop | null => {
  const role = readRole(prop.value, palette, true, report.path, propertyIssue(report), prop.span);
  if (!role) return null;
  const id = roleId(grid, role.name);
  return id === null ? null : { id, tone: prop.fillTone ?? 2 };
};

const readNameOption = <T extends string>(
  entry: ProgramProperty,
  allowed: readonly T[],
  report: TextureReporter,
  message: string,
): T | null => {
  if (entry.value.kind === 'name') {
    const val = entry.value.value;
    const option = allowed.find((name) => name === val);
    if (option !== undefined) return option;
  }
  report.report(entry.value.span, 'asset.texture.invalid-pattern', message);
  return null;
};

const readGradientSpec = (
  statement: PatternStatement,
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  report: TextureReporter,
): GradientSpec | null => {
  const entries = properties(
    statement.properties,
    Object.keys(modelSchemas.patterns.gradient!.fields),
    statement.span,
    report.path,
    propertyIssue(report),
  );
  if (entries === null) return null;
  const toProp = entries.get('to');
  const fromProp = entries.get('from');
  const axisProp = entries.get('axis');
  if (toProp === undefined || axisProp === undefined) {
    report.report(
      statement.span,
      'asset.texture.missing-property',
      'Gradient pattern requires to and axis properties.',
    );
    return null;
  }
  const axis = readNameOption(axisProp, AXES, report, 'Gradient axis must be u, v, x, y, or z.');
  const spaceProp = entries.get('space');
  const space =
    spaceProp === undefined
      ? 'local'
      : readNameOption(
          spaceProp,
          GRADIENT_SPACES,
          report,
          'Gradient space must be local or model.',
        );
  const soft = readBoundedRatio(entries.get('soft'), 0.25, 'Gradient soft', context, report);
  if (axis === null || space === null || soft === null) return null;
  const to = readGradientStop(grid, toProp, palette, report);
  if (!to) return null;
  const from = fromProp ? readGradientStop(grid, fromProp, palette, report) : null;
  if (fromProp && !from) return null;
  return { from, to, axis, space, soft };
};

export const applyGradientPattern = (
  statement: PatternStatement,
  chartId: string,
  regions: readonly TextureRegion[],
  palette: ReadonlyMap<string, PaletteRole>,
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const spec = readGradientSpec(statement, palette, context, grid, report);
  if (spec === null) return false;
  if (sampleBudget(regions, 4) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Texture gradient exceeds the bounded work budget.',
    );
    return false;
  }
  const band = Math.max(0.06, spec.soft * 0.35);
  for (const region of regions) {
    for (let y = 0; y < region.height; y += 1) {
      for (let x = 0; x < region.width; x += 1) {
        paintGradientTexel(grid, chartId, region, x, y, spec, band, scene);
      }
    }
  }
  return true;
};
