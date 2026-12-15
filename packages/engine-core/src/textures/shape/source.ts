type ShapeFailure = (expected: string, actual: string) => never;
const readPairPoint = (val: unknown, fail: ShapeFailure): readonly [number, number] => {
  if (
    !Array.isArray(val) ||
    val.length !== 2 ||
    typeof val[0] !== 'number' ||
    typeof val[1] !== 'number'
  ) {
    return fail('(x, y) coordinates', String(val));
  }
  return [val[0], val[1]];
};

export const SHAPE_KEYS_BY_KIND: Readonly<Record<string, readonly string[]>> = {
  dot: ['at'],
  polygon: ['points', 'radius'],
  rect: ['at', 'size', 'radius', 'chamfer', 'rotate'],
  ellipse: ['at', 'rx', 'ry', 'rotate'],
  circle: ['at', 'radius'],
  capsule: ['from', 'to', 'radius', 'r2'],
  line: ['from', 'to', 'thickness'],
  blade: ['from', 'to', 'base_width', 'tip_width', 'belly', 'curve'],
  arc: ['at', 'radius', 'thickness', 'start_deg', 'end_deg', 'cap'],
  ring: ['at', 'radius', 'thickness'],
  star: ['at', 'outer_r', 'inner_r', 'points', 'rotate', 'roundness'],
  bezier: ['points', 'thickness', 'end_thickness'],
  badge: ['variant', 'at', 'rx', 'ry', 'rotate', 'text', 'stroke'],
};

export const normalizeShapeBlock = (
  kind: string,
  body: Record<string, unknown>,
  fail: ShapeFailure,
): Record<string, unknown> => {
  if (kind === 'dot') {
    const [x, y] = readPairPoint(body.at, fail);
    if (!Number.isInteger(x) || !Number.isInteger(y))
      return fail('integral dot coordinates', String(body.at));
    return { kind: 'rect', at: [x, y], size: [1, 1] };
  }
  if (kind === 'circle') {
    const out: Record<string, unknown> = { kind: 'ellipse', at: body.at };
    if (body.radius !== undefined) {
      out.rx = body.radius;
      out.ry = body.radius;
    }
    return out;
  }
  return { kind, ...body };
};

export const SHAPE_KINDS: ReadonlySet<string> = new Set(Object.keys(SHAPE_KEYS_BY_KIND));

// Chart paths use the same quadratic/cubic Bézier evaluator as sprite strokes.
export const MASK_KINDS: ReadonlySet<string> = new Set([
  ...[...SHAPE_KINDS].filter((kind) => !['blade', 'badge', 'bezier'].includes(kind)),
  'path',
]);
