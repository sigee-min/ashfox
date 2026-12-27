import { hasRectMargin } from '../../rasterKernel';
import { readTexelVector, type TextureExpressionContext } from './textureBinding';
import type { PreparedChart } from './textureCompose';
import type { CollectedUsage } from './textureUsage';
import type { FacePaint, TextureStamp } from './textureRaster';

const overlaps = (a: FacePaint, b: FacePaint) =>
  a.x < b.x + b.stamp.width &&
  b.x < a.x + a.stamp.width &&
  a.y < b.y + b.stamp.height &&
  b.y < a.y + a.stamp.height;

const matchingPair = (paints: FacePaint[], paint: FacePaint) => {
  const first = paints.find((p) => !p.second && p.stamp.id === paint.stamp.id);
  return (
    first &&
    paint.initial &&
    first.initial === paint.initial &&
    first.alternatives.length === paint.alternatives.length &&
    first.alternatives.every((a) => paint.alternatives.some((b) => a.key === b.key))
  );
};

const preparePaint = (
  chart: PreparedChart,
  usage: CollectedUsage,
  palette: ReadonlyMap<string, unknown>,
  context: TextureExpressionContext,
) => {
  const paints: FacePaint[] = [];
  for (const patch of usage.paint!.patches!) {
    const fail = (message: string) => {
      context.report.issue(usage.path, patch.span, 'asset.texture.invalid-patch', message);
      return null;
    };
    const region = chart.regions.find((r) => r.direction === patch.face);
    if (!region) return fail('Expected a box face direction.');
    const at = readTexelVector(patch.at, context, 2, patch.span);
    if (!at) return null;
    const rows = patch.frames.find((f) => f.key === patch.initial)!.rows;
    const width = rows[0]!.length,
      height = rows.length;
    if (!hasRectMargin(at[0]!, at[1]!, width, height, region.width, region.height, 0))
      return fail('Patch must fit within the native face grid.');
    const unknown = patch.frames
      .flatMap((f) => f.rows)
      .join('')
      .split('')
      .find((key) => key !== '.' && !palette.has(key));
    if (unknown) return fail(`Unknown patch palette key "${unknown}".`);
    const stamp = (art: readonly string[]): TextureStamp => ({
      id: patch.id,
      width,
      height,
      cells: Array.from(art.join(''), (role) => (role === '.' ? null : { role })),
    });
    const paint: FacePaint = {
      x: region.x + at[0]!,
      y: region.y + at[1]!,
      stamp: stamp(rows),
      initial: patch.initial,
      second: patch.second ?? false,
      alternatives: patch.frames
        .filter((f) => f.key !== patch.initial)
        .map((f) => ({ key: f.key, stamp: stamp(f.rows), origin: [0, 0] })),
    };
    if (
      paints.some(
        (p) => overlaps(p, paint) || (p.stamp.id === patch.id && p.second === paint.second),
      )
    )
      return fail('Patches need distinct names and disjoint rectangles.');
    paints.push(paint);
  }
  const mismatch = paints.find((paint) => paint.second && !matchingPair(paints, paint));
  if (mismatch) {
    context.report.issue(
      usage.path,
      usage.span,
      'asset.texture.invalid-patch',
      'A paired patch requires matching initial and variant keys.',
    );
    return null;
  }
  return paints;
};

export const chartPaints = (
  chart: PreparedChart,
  usages: readonly CollectedUsage[],
  palette: ReadonlyMap<string, unknown>,
  context: TextureExpressionContext,
): PreparedChart[] => {
  const result = usages.some((u) => !u.paint) ? [chart] : [];
  for (const usage of usages) {
    if (!usage.paint) continue;
    const paints = preparePaint(chart, usage, palette, context);
    if (!paints) return [];
    result.push({
      ...chart,
      paints,
      usageId: usage.paint.id,
      seedKey: chart.paintKey,
      copy: result.length > 0,
      paintKey: result.length ? chart.paintKey + '/' + usage.paint.id : chart.paintKey,
    });
  }
  return result;
};
