import { modelSchemas } from '../../../../project/program/syntax/modelSchema';
import type {
  ProgramProperty,
  ProgramTextureChart,
} from '../../../../project/program/syntax/contract';
import { properties, type TextureExpressionContext } from './expressions';
import type { PaintProperty } from './inline';
import type { PreparedTexture } from './prepare';
import { readRole } from './palette';
import {
  boxSurfacePoint,
  paint,
  roleId,
  sampleBudget,
  type PaintGrid,
  type PaintTone,
  type TextureRegion,
  type TextureSceneContext,
} from './raster';
import { readBoundedRatio } from './ratio';
import { propertyIssue, type TextureReporter } from './report';

type PatternStatement = Extract<ProgramTextureChart['statements'][number], { kind: 'pattern' }>;
const AXES = ['u', 'v', 'x', 'y', 'z'] as const;
const SPACES = ['local', 'model'] as const;
type GradientAxis = (typeof AXES)[number];
type GradientSpace = (typeof SPACES)[number];

const readNameOption = <T extends string>(
  entry: ProgramProperty,
  allowed: readonly T[],
  report: TextureReporter,
  message: string,
): T | null => {
  const value = entry.value;
  if (value.kind === 'name') {
    const option = allowed.find((name) => name === value.value);
    if (option !== undefined) return option;
  }
  report.report(entry.value.span, 'asset.texture.invalid-pattern', message);
  return null;
};

const axisIndex = (axis: 'x' | 'y' | 'z'): 0 | 1 | 2 => (axis === 'x' ? 0 : axis === 'y' ? 1 : 2);

const computeLocalRatio = (
  region: TextureRegion,
  axis: GradientAxis,
  x: number,
  y: number,
): number => {
  if (axis === 'u') return region.width <= 1 ? 0.5 : x / (region.width - 1);
  if (axis === 'v') return region.height <= 1 ? 0.5 : y / (region.height - 1);
  const idx = axisIndex(axis);
  const point = boxSurfacePoint(region, x, y);
  const d = region.density ?? 1;
  const span = region.boxSize
    ? region.boxSize[idx]!
    : (idx === 1 ? region.height : region.width) / d;
  return span <= 0 ? 0.5 : Math.max(0, Math.min(1, point[idx]! / span));
};

const computeModelRatio = (
  chartId: string,
  region: TextureRegion,
  axis: 'x' | 'y' | 'z',
  x: number,
  y: number,
  scene: TextureSceneContext | undefined,
): number => {
  if (scene === undefined) return computeLocalRatio(region, axis, x, y);
  const worldPoint = scene.worldPointFor(chartId, region, x, y);
  const idx = axisIndex(axis);
  const min = scene.boundsMin[idx]!;
  const max = scene.boundsMax[idx]!;
  if (max <= min) return 0.5;
  return Math.max(0, Math.min(1, (worldPoint[idx]! - min) / (max - min)));
};

interface GradientSpec {
  readonly from: GradientStop | null;
  readonly to: GradientStop;
  readonly axis: GradientAxis;
  readonly space: GradientSpace;
  readonly soft: number;
}
interface GradientStop {
  readonly id: number;
  readonly tone: PaintTone;
}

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
  const t =
    spec.space === 'model' && spec.axis !== 'u' && spec.axis !== 'v'
      ? computeModelRatio(chartId, region, spec.axis, x, y, scene)
      : computeLocalRatio(region, spec.axis, x, y);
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
  // An implicit start retains the underlying fill. Later paint clears the evidence.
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

const paintGradientRegion = (
  grid: PaintGrid,
  chartId: string,
  region: TextureRegion,
  spec: GradientSpec,
  scene: TextureSceneContext | undefined,
): void => {
  const band = Math.max(0.06, spec.soft * 0.35);
  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      paintGradientTexel(grid, chartId, region, x, y, spec, band, scene);
    }
  }
};

const readStop = (
  grid: PaintGrid,
  prop: PaintProperty,
  prepared: PreparedTexture,
  report: TextureReporter,
): GradientStop | null => {
  const role = readRole(
    prop.value,
    prepared.palette,
    true,
    report.path,
    propertyIssue(report),
    prop.span,
  );
  if (!role) return null;
  const id = roleId(grid, role.name);
  return id === null ? null : { id, tone: prop.fillTone ?? 2 };
};

const readGradientSpec = (
  statement: PatternStatement,
  prepared: PreparedTexture,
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
      : readNameOption(spaceProp, SPACES, report, 'Gradient space must be local or model.');
  const soft = readBoundedRatio(entries.get('soft'), 0.25, 'Gradient soft', context, report);
  if (axis === null || space === null || soft === null) return null;
  const to = readStop(grid, toProp, prepared, report);
  if (!to) return null;
  const from = fromProp ? readStop(grid, fromProp, prepared, report) : null;
  if (fromProp && !from) return null;
  return { from, to, axis, space, soft };
};

/** Apply palette gradient transitions along face or 3D axes. */
export const applyGradientPattern = (
  statement: PatternStatement,
  chartId: string,
  regions: readonly TextureRegion[],
  prepared: PreparedTexture,
  context: TextureExpressionContext,
  grid: PaintGrid,
  scene: TextureSceneContext | undefined,
  report: TextureReporter,
): boolean => {
  const spec = readGradientSpec(statement, prepared, context, grid, report);
  if (spec === null) return false;
  if (sampleBudget(regions, 4) === null) {
    report.report(
      statement.span,
      'asset.texture-budget',
      'Texture gradient exceeds the bounded work budget.',
    );
    return false;
  }
  for (const region of regions) paintGradientRegion(grid, chartId, region, spec, scene);
  return true;
};
